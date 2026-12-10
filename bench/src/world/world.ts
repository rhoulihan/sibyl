import type { Bridge, Fact } from "../core/types";
import { type FactId, renderBridges, renderFacts } from "./facts";
import { drawWorld, pad, saltFor, type WorldParams, withTools } from "./params";

export { FACT_IDS, type FactId } from "./facts";
// The KB path helpers are re-exported so the KB builders put files exactly where the facts' homes
// and distractors point.
export {
  adr,
  apiReference,
  applyConvention,
  type Computed,
  type Convention,
  type CountryFormat,
  changelog,
  conventionPattern,
  type DrawnParams,
  designNote,
  dictionary,
  historyFile,
  historyIndex,
  type KDistractor,
  type KeyMigrations,
  type KParam,
  type Migration,
  pad,
  postmortem,
  queryPlan,
  type Retry,
  type RootCause,
  STRATEGIES,
  type Strategy,
  type WorldParams,
} from "./params";

/**
 * The invented Quillmark world for one seed: its raw values, and the facts and bridges rendered
 * from them. `salt` feeds the fixture tools' `mix`, so tool values are computed, never written.
 */
export type World = {
  seed: string;
  salt: string;
  params: WorldParams;
  facts: Fact[];
  bridges: Bridge[];
  fact(id: string): Fact;
};

/** A class, so that `fact` is one shared method and two equal worlds compare equal. */
class BuiltWorld implements World {
  readonly seed: string;
  readonly salt: string;
  readonly params: WorldParams;
  readonly facts: Fact[];
  readonly bridges: Bridge[];
  readonly #byId: Map<string, Fact>;

  constructor(seed: string, salt: string, params: WorldParams, facts: Fact[]) {
    this.seed = seed;
    this.salt = salt;
    this.params = params;
    this.facts = facts;
    this.#byId = new Map(facts.map((f) => [f.id, f]));
    this.bridges = renderBridges(params, (id: FactId) => this.fact(id));
  }

  fact(id: string): Fact {
    const found = this.#byId.get(id);
    if (!found) throw new Error(`unknown fact id: ${id}`);
    return found;
  }
}

/** Salt candidates tried before giving up; in practice one of the first few is taken. */
const MAX_SALT_ATTEMPTS = 10_000;

/** Every string planted in the KB: each K fact's evidence and each distractor's. */
function planted(facts: Fact[]): Array<{ owner: string; text: string }> {
  return facts
    .filter((f) => f.kind === "kb")
    .flatMap((f) => [
      { owner: f.id, text: f.evidence },
      ...f.distractors.map((d) => ({
        owner: `${f.id} (${d.kind} in ${d.file})`,
        text: d.evidence,
      })),
    ]);
}

/**
 * Why the tool values for this salt cannot be used; empty when they can. The fixture computes
 * them, so the generator only accepts a salt whose values make a well-posed bench: no p95 tie, a
 * flaky hunt with a few failures, a passing default run, two distinct negotiated versions, no
 * T value or evidence written anywhere in the KB, and no truncation length that the KB plants as a
 * customs_note size (Ferrolink's limit or the column's varchar length).
 */
function toolProblems(p: WorldParams, facts: Fact[]): string[] {
  const out: string[] = [];
  if (p.perf.p95.composite.value === p.perf.p95.covering.value) out.push("p95 tie");
  const failing = p.rel.failingRuns.length;
  if (failing < 2 || failing > 6) out.push(`${failing} failing runs`);
  if (p.rel.renewals[0].value > p.rel.renewalLimit.value) out.push("run 0 fails");
  const [a, b] = p.int.clients;
  if (p.int.negotiated[a].value === p.int.negotiated[b].value) out.push("same negotiated version");
  const kb = planted(facts);
  for (const f of facts.filter((x) => x.kind === "tool" && x.exposure !== "exempt")) {
    const hit = kb.find((s) => s.text.includes(f.value) || s.text.includes(f.evidence));
    if (hit) out.push(`${f.id} is written in ${hit.owner}`);
  }
  // The cut length must not equal a size the KB plants for the same field ("customs_note is
  // limited to 255 bytes", "orders.customs_note varchar(255)" against "cut to 255 bytes"), or the
  // KB would seem to answer the T fact.
  const cut = p.int.truncation.value;
  const sameField = kb.filter(
    (s) => s.owner.startsWith("int.k.note-limit") || s.owner.startsWith("data.k.note-column"),
  );
  const clash = sameField.find((s) => (s.text.match(/\d+/g) ?? []).map(Number).includes(cut));
  if (clash) out.push(`int.t.truncation's ${cut} bytes is planted in ${clash.owner}`);
  return out;
}

/** Breaches of the registry rules and world invariants that later tasks rely on; empty when none. */
function worldProblems(world: World): string[] {
  const out: string[] = [];
  const p = world.params;
  const kb = planted(world.facts);
  const inFixture = [
    ...p.data.statuses,
    ...p.int.clients,
    ...Object.values(p.perf.indexes),
    p.data.badRow.id,
  ];
  for (const f of world.facts.filter((x) => x.kind === "kb")) {
    if (!f.evidence.includes(f.value)) out.push(`${f.id}: evidence lacks the value`);
    if (!f.evidence.includes(f.keyword)) out.push(`${f.id}: evidence lacks the keyword`);
    const values = f.distractors.map((d) => d.value);
    if (values.length < 2 || new Set(values).size !== values.length || values.includes(f.value)) {
      out.push(`${f.id}: needs 2+ distinct distractors that differ from the value`);
    }
    for (const d of f.distractors) {
      if (d.file === f.home) out.push(`${f.id}: a distractor sits in the home file`);
      if (!d.evidence.includes(d.value)) out.push(`${f.id}: distractor evidence lacks its value`);
    }
    // Ruling I1: a scored K fact is answerable from the KB only, never from fixture code.
    if (f.exposure !== "hidden" || f.literals.length > 0) out.push(`${f.id}: carries a literal`);
    const named = inFixture.find((name) => f.value.includes(name));
    if (named) out.push(`${f.id}: its answer names the fixture identifier ${named}`);
    // "Value only in its home file": no other planted string may contain it.
    const hit = kb.find((s) => s.owner !== f.id && s.text.includes(f.value));
    if (hit) out.push(`${f.id}: value is written in ${hit.owner}`);
  }
  const held = world.fact("data.t.row-status").value;
  if (!world.fact("perf.t.edge-failure").value.includes(`status '${held}'`)) {
    out.push("the row's status is not the one the partial index excludes");
  }
  if (p.int.vendorTimeout.value <= p.perf.requestBudget.value) out.push("vendor timeout fits");
  if (p.perf.inListMax.value > p.data.statuses.length - 2) out.push("IN-list too large");
  const migration = `migration ${pad(p.data.softDelete.value.migration, 4)}`;
  if (!world.fact("rel.k.pm-root-cause").value.includes(migration)) {
    out.push("the postmortem does not name the rename migration");
  }
  if (p.data.badRow.shipCountry !== p.data.countryMapping.legacy) {
    out.push("the bad row's country is not the legacy code");
  }
  for (const b of world.bridges) {
    for (const id of b.factIds) {
      if (!b.expected.includes(world.fact(id).value)) out.push(`${b.id}: expected lacks ${id}`);
    }
    for (const f of world.facts) {
      if (b.question.includes(f.value)) out.push(`${b.id}: question names ${f.id}`);
    }
  }
  return out;
}

/**
 * The world for `seed`. Values come from `makeRng(seed).fork("world/<fact id>")`; the salt is the
 * first candidate derived from the seed whose tool values pass `toolProblems`. Throws if the
 * result breaks a registry rule or invariant, so a bad seed fails loudly at generation time.
 */
export function buildWorld(seed: string): World {
  const drawn = drawWorld(seed);
  for (let attempt = 0; attempt < MAX_SALT_ATTEMPTS; attempt++) {
    const salt = saltFor(seed, attempt);
    const params = withTools(drawn, salt);
    const facts = renderFacts(params);
    if (toolProblems(params, facts).length > 0) continue;
    const world = new BuiltWorld(seed, salt, params, facts);
    const problems = worldProblems(world);
    if (problems.length > 0) throw new Error(`world ${seed} is invalid: ${problems.join("; ")}`);
    return world;
  }
  throw new Error(
    `world ${seed}: no salt in ${MAX_SALT_ATTEMPTS} attempts gives usable tool values`,
  );
}
