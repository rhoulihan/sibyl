import { describe, expect, it } from "vitest";
import { type Bridge, type Fact, SHORT, SPECIALISTS } from "../../bench/src/core/types";
import { MIX_SOURCE, mix } from "../../bench/src/world/mix";
import { buildWorld, type Computed, FACT_IDS, type World } from "../../bench/src/world/world";
import { scanForSecrets } from "../../src/scrub/scan";

const w = buildWorld("quillmark-1");

/** "perf-data" style key for a bridge, in the table's order. */
function pairKey(world: World, b: Bridge): string {
  return b.factIds.map((id) => SHORT[world.fact(id).specialist]).join("-");
}

function pairCounts(bridges: Bridge[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const b of bridges) {
    const key = pairKey(w, b);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Every planted KB string: each K fact's evidence and every distractor's evidence. */
function planted(world: World): Array<{ owner: string; text: string }> {
  return world.facts.flatMap((f) =>
    f.kind === "kb"
      ? [
          { owner: f.id, text: f.evidence },
          ...f.distractors.map((d) => ({ owner: `${f.id} (${d.kind})`, text: d.evidence })),
        ]
      : [],
  );
}

/** Every Computed in `params`, found by shape, so a new one cannot escape the check. */
function computedIn(value: unknown): Computed[] {
  if (Array.isArray(value)) return value.flatMap(computedIn);
  if (value === null || typeof value !== "object") return [];
  const o = value as Record<string, unknown>;
  if (
    typeof o.label === "string" &&
    typeof o.base === "number" &&
    typeof o.range === "number" &&
    typeof o.value === "number"
  ) {
    return [o as Computed];
  }
  return Object.values(o).flatMap(computedIn);
}

const number = (text: string) => Number(/\d+/.exec(text)?.[0]);

/** The world invariants and structural rules the later tasks rely on; empty when all hold. */
function problems(world: World): string[] {
  const out: string[] = [];
  const f = (id: string) => world.fact(id);
  const p = world.params;
  const held = f("data.t.row-status").value;
  if (!f("perf.t.edge-failure").value.includes(`status '${held}'`)) {
    out.push("row-status is not the status the partial index excludes");
  }
  if (!(p.int.vendorTimeout.value > p.perf.requestBudget.value)) {
    out.push("vendor-timeout <= request-budget");
  }
  if (!(p.perf.inListMax.value <= p.data.statuses.length - 2)) {
    out.push("in-list-max > status count - 2");
  }
  const migration = `migration ${String(p.data.softDelete.value.migration).padStart(4, "0")}`;
  if (!f("rel.k.pm-root-cause").value.includes(migration)) {
    out.push("pm-root-cause does not name the renamed-column migration");
  }
  if (!f("data.k.renamed-column").value.includes(migration)) {
    out.push("renamed-column does not name its migration");
  }
  const legacy = p.data.countryMapping.legacy;
  if (!f("data.t.failing-row").value.includes(`ship_country '${legacy}'`)) {
    out.push("the failing row's country is not the legacy code");
  }
  if (!f("data.k.country-mapping").value.startsWith(`'${legacy}' maps to`)) {
    out.push("country-mapping does not map the legacy code");
  }
  // K facts: evidence holds the value and the keyword; distractors are planted, distinct, wrong.
  for (const fact of world.facts.filter((x) => x.kind === "kb")) {
    if (!fact.evidence.includes(fact.value)) out.push(`${fact.id}: evidence lacks value`);
    if (!fact.evidence.includes(fact.keyword)) out.push(`${fact.id}: evidence lacks keyword`);
    const values = fact.distractors.map((d) => d.value);
    if (new Set(values).size !== values.length) out.push(`${fact.id}: duplicate distractors`);
    for (const d of fact.distractors) {
      if (d.value === fact.value) out.push(`${fact.id}: distractor equals value`);
      if (!d.evidence.includes(d.value)) out.push(`${fact.id}: distractor evidence lacks value`);
    }
  }
  // A K value appears in no planted string but its own evidence: "value only in its home file".
  const strings = planted(world);
  for (const fact of world.facts.filter((x) => x.kind === "kb")) {
    for (const s of strings) {
      if (s.owner !== fact.id && s.text.includes(fact.value)) {
        out.push(`${fact.id}: value inside ${s.owner}`);
      }
    }
  }
  // A T value or evidence appears in no planted KB string (the whole-corpus T check), unless exempt.
  for (const fact of world.facts.filter((x) => x.kind === "tool" && x.exposure !== "exempt")) {
    for (const s of strings) {
      if (s.text.includes(fact.value) || s.text.includes(fact.evidence)) {
        out.push(`${fact.id}: T value or evidence inside ${s.owner}`);
      }
    }
  }
  // The tool values are the fixture's computation, which needs no tie and a real flaky hunt.
  if (p.perf.p95.composite.value === p.perf.p95.covering.value) out.push("p95 tie");
  if (p.rel.failingRuns.length < 2 || p.rel.failingRuns.length > 6) out.push("failing runs");
  if (p.rel.renewals[0].value > p.rel.renewalLimit.value) out.push("QM_RUN unset fails");
  return out;
}

describe("mix", () => {
  it("is a 32-bit unsigned hash that depends on salt and label", () => {
    const h = mix("salt", "label");
    expect(Number.isInteger(h)).toBe(true);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThan(2 ** 32);
    expect(mix("salt", "label")).toBe(h);
    expect(mix("salt", "label2")).not.toBe(h);
    expect(mix("salt2", "label")).not.toBe(h);
  });

  it("MIX_SOURCE computes the same as mix", () => {
    const js = new Function(`${MIX_SOURCE}; return mix;`)() as typeof mix;
    for (let i = 0; i < 1000; i++) expect(js("salt", `l${i}`)).toBe(mix("salt", `l${i}`));
  });
});

describe("buildWorld", () => {
  it("is deterministic per seed", () => {
    expect(buildWorld("quillmark-1")).toEqual(w);
    expect(buildWorld("quillmark-2").facts).not.toEqual(w.facts);
  });

  it("has exactly the pinned 39 facts, each with the right specialist and kind", () => {
    expect(FACT_IDS).toHaveLength(39);
    expect(w.facts.map((f) => f.id).sort()).toEqual([...FACT_IDS].sort());
    for (const f of w.facts) {
      expect(f.id.startsWith(`${SHORT[f.specialist]}.`)).toBe(true);
      expect(f.kind).toBe(f.id.includes(".k.") ? "kb" : "tool");
    }
    const count = (s: string, k: string) =>
      w.facts.filter((f) => f.id.startsWith(`${s}.${k}.`)).length;
    expect([count("perf", "k"), count("perf", "t")]).toEqual([5, 5]);
    expect([count("rel", "k"), count("rel", "t")]).toEqual([5, 3]);
    expect([count("data", "k"), count("data", "t")]).toEqual([7, 4]);
    expect([count("int", "k"), count("int", "t")]).toEqual([7, 3]);
  });

  it("K facts: a home, at least 2 distinct distractors that differ from the value; T facts: a tool and none", () => {
    for (const f of w.facts) {
      if (f.kind === "kb") {
        expect(f.home, f.id).toMatch(new RegExp(`^kb/${f.specialist}/.+\\.md$`));
        expect(f.tool, f.id).toBeNull();
        expect(f.distractors.length, f.id).toBeGreaterThanOrEqual(2);
        const values = f.distractors.map((d) => d.value);
        expect(new Set(values).size, f.id).toBe(values.length);
        expect(values, f.id).not.toContain(f.value);
        for (const d of f.distractors) {
          expect(d.file, f.id).toMatch(new RegExp(`^kb/${f.specialist}/.+\\.md$`));
          expect(d.file, f.id).not.toBe(f.home);
          expect(d.evidence, f.id).toContain(d.value);
        }
      } else {
        expect(f.home, f.id).toBeNull();
        expect(f.tool, f.id).toMatch(/\S/);
        expect(f.distractors, f.id).toEqual([]);
      }
      expect(f.needles[0], f.id).toBe(f.value);
      expect(f.subject, f.id).not.toContain(f.value);
    }
  });

  it("puts homes and distractors only in files of the pinned KB layouts", () => {
    const layout: Record<string, RegExp> = {
      performance:
        /^kb\/performance\/(adr\/ADR-0(0[1-9]|[12]\d|30)|design-notes\/DN-(0[1-9]|1[0-2])|query-plan-guide\/QP-0[1-8])\.md$/,
      reliability: /^kb\/reliability\/postmortems\/PM-0([0-3]\d|40)\.md$/,
      data: /^kb\/data\/(dictionary\/[a-z_]+|migration-history\/history-0[1-6])\.md$/,
      integrations: /^kb\/integrations\/(api-reference\/[a-z-]+|changelog\/v3\.([0-9]|1[01]))\.md$/,
    };
    for (const f of w.facts.filter((x) => x.kind === "kb")) {
      for (const file of [f.home, ...f.distractors.map((d) => d.file)]) {
        expect(file, f.id).toMatch(layout[f.specialist]);
      }
    }
    expect(w.fact("perf.k.pool-size").home).toMatch(
      /^kb\/performance\/adr\/ADR-0(1[6-9]|2\d|30)\.md$/,
    );
    expect(w.params.data.tables).toHaveLength(24);
    expect(w.params.int.resources).toHaveLength(18);
    for (const f of w.facts.filter((x) => x.specialist === "data" && x.kind === "kb")) {
      for (const file of [f.home, ...f.distractors.map((d) => d.file)]) {
        const table = /dictionary\/([a-z_]+)\.md$/.exec(file ?? "")?.[1];
        if (table) expect(w.params.data.tables).toContain(table);
      }
    }
    for (const f of w.facts.filter((x) => x.specialist === "integrations" && x.kind === "kb")) {
      for (const file of [f.home, ...f.distractors.map((d) => d.file)]) {
        const resource = /api-reference\/([a-z-]+)\.md$/.exec(file ?? "")?.[1];
        if (resource) expect(w.params.int.resources).toContain(resource);
      }
    }
  });

  it("superseded distractors sit in earlier documents of the same series as their home", () => {
    const doc = (path: string) => /\/([A-Z]+)-(\d+)\.md$/.exec(path);
    for (const f of w.facts) {
      for (const d of f.distractors.filter((x) => x.kind === "superseded")) {
        const [home, old] = [doc(f.home ?? ""), doc(d.file)];
        expect(home?.[1], f.id).toBe(old?.[1]);
        expect(Number(old?.[2]), f.id).toBeLessThan(Number(home?.[2]));
      }
    }
    const superseded = w.facts.flatMap((f) =>
      f.distractors.filter((d) => d.kind === "superseded").map((d) => d.file),
    );
    expect(new Set(superseded).size).toBe(superseded.length);
  });

  it("16 bridges X01..X16 with the pinned pairs; each states both facts' values", () => {
    expect(w.bridges.map((b) => b.id)).toEqual(
      Array.from({ length: 16 }, (_, i) => `X${String(i + 1).padStart(2, "0")}`),
    );
    for (const b of w.bridges)
      for (const id of b.factIds) expect(b.expected).toContain(w.fact(id).value);
    expect(pairCounts(w.bridges)).toEqual({
      "perf-data": 3,
      "perf-rel": 3,
      "perf-int": 2,
      "rel-data": 3,
      "rel-int": 2,
      "data-int": 3,
    });
    const pinned: Record<string, [string, string, Bridge["relation"]]> = {
      X01: ["perf.t.edge-failure", "data.t.row-status", "membership"],
      X02: ["perf.k.in-list-max", "data.k.status-enum", "fits"],
      X03: ["perf.k.index-naming", "data.k.renamed-column", "derive"],
      X04: ["perf.k.request-budget", "rel.k.retry-budget", "fits"],
      X05: ["perf.k.pool-size", "rel.k.worker-count", "fits"],
      X06: ["perf.k.stmt-timeout", "rel.k.lease-ttl", "compare"],
      X07: ["perf.k.request-budget", "int.k.vendor-timeout", "fits"],
      X08: ["perf.k.in-list-max", "int.k.batch-max", "compare"],
      X09: ["rel.k.retry-budget", "data.k.attempts-columns", "derive"],
      X10: ["rel.k.lease-ttl", "data.k.lock-timeout", "fits"],
      X11: ["rel.k.pm-root-cause", "data.k.renamed-column", "derive"],
      X12: ["rel.k.retry-budget", "int.k.webhook-retry", "compare"],
      X13: ["rel.k.worker-count", "int.k.rate-limit", "fits"],
      X14: ["data.k.country-mapping", "int.k.country-format", "derive"],
      X15: ["data.k.note-column", "int.k.note-limit", "fits"],
      X16: ["data.t.failing-row", "int.k.country-format", "derive"],
    };
    for (const b of w.bridges) expect([...b.factIds, b.relation], b.id).toEqual(pinned[b.id]);
  });

  it("no bridge question names a fact's value or evidence", () => {
    for (const b of w.bridges) {
      for (const f of w.facts) {
        expect(b.question, `${b.id} / ${f.id}`).not.toContain(f.value);
        expect(b.question, `${b.id} / ${f.id}`).not.toContain(f.evidence);
      }
    }
  });

  it("derives the bridges' conclusions from the facts", () => {
    const p = w.params;
    const naming = p.perf.indexNaming.value;
    const derived = `${naming.prefix}_orders${naming.tableSep}customer_id${naming.columnSep}${p.data.softDelete.value.column}`;
    expect(w.bridges[2].expected.startsWith(derived)).toBe(true);
    const { attempts, baseMs } = p.rel.retryBudget.value;
    const total = baseMs * (2 ** (attempts - 1) - 1);
    expect(w.bridges[3].expected).toContain(`${total} ms in total`);
    expect(
      w.bridges[3].expected.startsWith(total <= p.perf.requestBudget.value ? "Yes" : "No"),
    ).toBe(true);
    const open = p.data.openStatuses.value.length;
    expect(w.bridges[1].expected.startsWith(open <= p.perf.inListMax.value ? "Yes" : "No")).toBe(
      true,
    );
    expect(w.bridges[6].expected.startsWith("No")).toBe(true);
    expect(
      w.bridges[8].expected.startsWith(`${attempts}, in ${p.data.attempts.numberColumn}`),
    ).toBe(true);
    expect(w.bridges[13].expected.startsWith("'GB'")).toBe(true);
    expect(w.bridges[14].expected.startsWith("No")).toBe(true);
  });

  it("holds the world invariants", () => {
    expect(problems(w)).toEqual([]);
  });

  it("holds every invariant for many seeds, not just the default", () => {
    const bad: string[] = [];
    for (let i = 0; i < 60; i++) {
      const world = buildWorld(`seed-${i}`);
      for (const problem of problems(world)) bad.push(`seed-${i}: ${problem}`);
    }
    expect(bad).toEqual([]);
  });

  it("int.t.truncation's byte count is never a number planted for customs_note (note-limit, note-column)", () => {
    // Before the check, 15 of these 1,500 seeds drew a cut equal to a planted note limit, and
    // seed-476 one equal to a planted varchar length.
    const bad: string[] = [];
    for (let i = 0; i < 1500; i++) {
      const world = buildWorld(`seed-${i}`);
      const cut = world.params.int.truncation.value;
      for (const id of ["int.k.note-limit", "data.k.note-column"]) {
        const note = world.fact(id);
        const planted = [note.evidence, ...note.distractors.map((d) => d.evidence)];
        const numbers = planted.flatMap((t) => (t.match(/\d+/g) ?? []).map(Number));
        if (numbers.includes(cut))
          bad.push(`seed-${i}: cut ${cut} in ${id}: ${numbers.join(", ")}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("marks exactly the two identifier-valued T facts exempt, by name (ruling P11)", () => {
    expect(
      w.facts
        .filter((f) => f.exposure === "exempt")
        .map((f) => f.id)
        .sort(),
    ).toEqual(["data.t.row-status", "int.t.truncating-client"]);
    expect(
      w.facts
        .filter((f) => f.exposure === "phrase")
        .map((f) => f.id)
        .sort(),
    ).toEqual([
      "data.t.failing-row",
      "int.t.negotiated-versions",
      "perf.t.edge-failure",
      "perf.t.winner",
    ]);
    for (const f of w.facts) {
      if (f.kind === "kb") expect(f.exposure, f.id).toBe("hidden");
      if (f.exposure === "hidden" && f.kind === "tool") expect(f.literals, f.id).toEqual([]);
      if (f.exposure !== "hidden") expect(f.literals.length, f.id).toBeGreaterThan(0);
    }
  });

  it("names the identifiers a K fact must keep out of the fixture (ruling P12)", () => {
    const p = w.params;
    expect(w.fact("data.k.renamed-column").needles).toContain(p.data.softDelete.value.column);
    expect(w.fact("data.k.attempts-columns").needles).toContain(p.data.attempts.numberColumn);
    expect(w.fact("data.k.country-mapping").needles).toContain("ship_country_legacy");
    expect(w.fact("data.k.note-column").needles).toContain(
      `varchar(${p.data.customsNote.value.chars})`,
    );
  });

  it("no scored K fact can be answered from the fixture: none carries a fixture literal (ruling I1)", () => {
    for (const world of [w, ...Array.from({ length: 20 }, (_, i) => buildWorld(`seed-${i}`))]) {
      const p = world.params;
      // All 24 K facts are scored (K questions or X bridges), so no K fact may carry a literal.
      const carrying = world.facts
        .filter((f) => f.kind === "kb" && (f.exposure !== "hidden" || f.literals.length > 0))
        .map((f) => f.id);
      expect(carrying, world.seed).toEqual([]);
      // Identifiers that sit in the fixture as plain code never make up a K answer.
      const inFixture = [
        ...p.data.statuses,
        ...p.int.clients,
        ...Object.values(p.perf.indexes),
        p.data.badRow.id,
      ];
      for (const f of world.facts.filter((x) => x.kind === "kb")) {
        for (const name of inFixture) expect(f.value, `${world.seed} ${f.id}`).not.toContain(name);
      }
      // The open statuses are a KB-only subset: not every non-terminal status, never a terminal one.
      const terminal = ["delivered", "returned", "refunded", "cancelled"];
      const open = p.data.openStatuses.value;
      const nonTerminal = p.data.statuses.filter((s) => !terminal.includes(s));
      expect(open.length, world.seed).toBeGreaterThanOrEqual(2);
      expect(open.length, world.seed).toBeLessThan(nonTerminal.length);
      for (const s of open) expect(nonTerminal, world.seed).toContain(s);
      expect(world.fact("data.k.status-enum").value).toBe(`${open.length} open statuses`);
      expect(world.fact("data.k.status-enum").evidence).toContain(open.join(", "));
    }
  });

  it("computes every tool value as base + mix(salt, label) % range, as the fixture will", () => {
    const js = new Function(`${MIX_SOURCE}; return mix;`)() as typeof mix;
    const all = computedIn(w.params);
    expect(all.length).toBeGreaterThan(40);
    for (const c of all) expect(c.value, c.label).toBe(c.base + (js(w.salt, c.label) % c.range));
    expect(new Set(all.map((c) => c.label)).size).toBe(all.length);
  });

  it("derives the T facts from the computed values", () => {
    const p = w.params;
    const fastest =
      p.perf.p95.composite.value < p.perf.p95.covering.value ? "composite" : "covering";
    expect(p.perf.winner).toBe(fastest);
    expect(w.fact("perf.t.winner").value).toBe(`${fastest} (${p.perf.indexes[fastest]})`);
    expect(p.perf.p95.partial.value).toBeLessThan(
      Math.min(p.perf.p95.composite.value, p.perf.p95.covering.value),
    );
    for (const s of ["composite", "partial", "covering"] as const) {
      expect(p.perf.p50[s].value).toBeLessThan(p.perf.p95[s].value);
      expect(w.fact(`perf.t.p95-${s}`).evidence).toBe(
        `strategy=${s} index=${p.perf.indexes[s]} p50=${p.perf.p50[s].value}ms p95=${p.perf.p95[s].value}ms`,
      );
    }
    const limit = p.rel.renewalLimit.value;
    const failing = p.rel.renewals
      .map((r, i) => [i, r.value] as const)
      .filter(([i, r]) => i >= 1 && i <= 40 && r > limit)
      .map(([i]) => i);
    expect(p.rel.failingRuns).toEqual(failing);
    expect(p.rel.renewals).toHaveLength(41);
    expect(number(w.fact("rel.t.renewal-limit").value)).toBe(limit);
    expect(w.fact("int.t.truncating-client").value).toBe(p.int.clients[p.int.truncating.value]);
    expect(p.int.clients).toEqual([...p.int.clients].sort());
    expect(p.int.truncation.value).toBeLessThan(p.int.unicodePayloadBytes);
    expect(p.int.noteLimit.value).toBeGreaterThanOrEqual(p.int.unicodePayloadBytes);
    expect(p.data.customsNote.value.chars).toBeGreaterThan(p.int.noteLimit.value);
    expect(p.data.badRow.status).toBe(p.data.held);
    expect(p.data.statuses).toContain(p.data.held);
    expect(p.int.acceptedCountries).toContain("GB");
    expect(p.int.acceptedCountries).not.toContain("UK");
  });

  it("lists migrations 0001..0042 that agree with the facts", () => {
    const p = w.params.data;
    expect(p.migrations.map((m) => m.id)).toEqual(
      Array.from({ length: 42 }, (_, i) => String(i + 1).padStart(4, "0")),
    );
    expect(p.migrations[41].name).toBe("split_ship_address");
    expect(p.softDelete.value.migration).toBeLessThanOrEqual(37);
    expect(w.fact("data.k.renamed-column").home).toBe(
      `kb/data/migration-history/history-0${Math.min(6, Math.ceil(p.softDelete.value.migration / 7))}.md`,
    );
  });

  it("fact() finds every fact and refuses an unknown id", () => {
    for (const id of FACT_IDS) expect(w.fact(id).id).toBe(id);
    expect(() => w.fact("perf.k.nope")).toThrow(/perf\.k\.nope/);
  });

  it("holds no string that trips the secret scan, and names no real specialist outside the four", () => {
    expect(scanForSecrets(JSON.stringify(w))).toEqual([]);
    expect(new Set(w.facts.map((f: Fact) => f.specialist))).toEqual(new Set(SPECIALISTS));
  });
});
