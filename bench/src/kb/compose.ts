import type { Rng } from "../core/rng";
import { CHARS_PER_TOKEN } from "../core/tokens";
import type { Fact, Specialist } from "../core/types";
import type { World } from "../world/world";

/**
 * The KB composer. A KB is a set of markdown documents. Each document is a title, a meta block and
 * sections; each section holds fixed text, the planted sentences of the facts, and filler drawn from
 * a phrase bank until the document reaches its target size. Filler never contains a forbidden
 * string (a fact value, an evidence string, a distractor), so a planted sentence is the only place
 * a value is written.
 */

/** Templates with `{slot}` holes, by bank key (usually a section heading). */
export type PhraseBank = Record<string, string[]>;

/** What each `{slot}` may be filled with: entity names (tables, components, roles), never people. */
export type Slots = Record<string, readonly string[]>;

/** Builds one specialist's KB: paths relative to `kb/<specialist>/`, README.md included. */
export type KbBuilder = (world: World, rng: Rng) => Map<string, string>;

export type DocSection = {
  heading: string;
  /** Sentences placed verbatim, each on its own line, at seeded positions among the filler. */
  planted: string[];
  /** Fixed text placed first (a table, a list, a code block). It must hold no forbidden string. */
  lead?: string;
  /** Forbidden strings the lead may hold: a value this page states anyway (its home). */
  leadAllows?: string[];
  /** The bank key for this section's filler; defaults to `heading`. */
  bank?: string;
  /** This section's share of the filler; 0 gives it none. Default 1. */
  weight?: number;
  /** Heading level; default 2. */
  level?: 2 | 3;
  /** Slot values that override the document's in this section (e.g. the table a migration touches). */
  slots?: Slots;
  /**
   * Words this section's filler never holds (case-insensitive): the subject of a fact planted
   * here, so the page never argues with the value it states. Mentions skip such sections.
   */
  avoid?: string[];
};

export type ComposeOptions = {
  title: string;
  meta: Array<[string, string]>;
  sections: DocSection[];
  targetTokens: number;
  bank: PhraseBank;
  slots: Slots;
  rng: Rng;
  forbidden: readonly string[];
};

const SLOT = /\{([a-z0-9_]+)\}/g;
/** Draws per filler sentence before composeDoc gives up on a bank. */
const MAX_REDRAWS = 200;

/** The distinct slot names of `template`, in order of first use. */
export function slotNames(template: string): string[] {
  return [...new Set([...template.matchAll(SLOT)].map((m) => m[1]))];
}

/**
 * `template` with every `{slot}` replaced by a seeded pick from `slots`. A slot used twice gets
 * two different values when it has them ("{table} and {table}"). Throws on an unknown slot.
 */
export function fill(template: string, slots: Slots, rng: Rng): string {
  const used = new Map<string, Set<string>>();
  return template.replace(SLOT, (_, name: string) => {
    const values = slots[name];
    if (!values || values.length === 0) throw new Error(`fill: no values for slot {${name}}`);
    const taken = used.get(name) ?? new Set<string>();
    const fresh = values.filter((v) => !taken.has(v));
    const value = rng.pick(fresh.length > 0 ? fresh : values);
    used.set(name, taken.add(value));
    return value;
  });
}

/** The first forbidden string that `text` contains, if any. */
function forbiddenIn(text: string, forbidden: readonly string[]): string | undefined {
  return forbidden.find((f) => text.includes(f));
}

/**
 * One filled template from `templates` that contains no forbidden string, redrawn until one does
 * not; throws when every draw hits one.
 */
export function drawFiller(
  templates: readonly string[],
  o: { slots: Slots; rng: Rng; forbidden: readonly string[] },
  label = "bank",
): string {
  for (let i = 0; i < MAX_REDRAWS; i++) {
    const text = fill(o.rng.pick(templates), o.slots, o.rng);
    if (!forbiddenIn(text, o.forbidden)) return text;
  }
  throw new Error(`composeDoc: every draw from ${label} holds a forbidden value`);
}

/** Throws when fixed text (a title, meta, heading or lead) holds a forbidden string. */
export function assertClean(text: string, forbidden: readonly string[], where: string): void {
  const hit = forbiddenIn(text, forbidden);
  if (hit !== undefined) throw new Error(`composeDoc: ${where} holds the forbidden value "${hit}"`);
}

/** A list bank's templates are list items; its filler is one item per line, not paragraphs. */
const isList = (templates: readonly string[]) => templates.every((t) => t.startsWith("- "));

/** `text` with its first letter (after a list marker) in upper case. */
export function sentenceCase(text: string): string {
  const at = text.startsWith("- ") ? 2 : 0;
  return text.slice(0, at) + text.charAt(at).toUpperCase() + text.slice(at + 1);
}

/** Entities one document talks about: a seeded few of each slot's values, so a page stays coherent. */
const SLOTS_PER_DOC = 3;

function narrow(slots: Slots, rng: Rng): Slots {
  return Object.fromEntries(
    Object.entries(slots).map(([name, values]) => [
      name,
      values.length > SLOTS_PER_DOC ? rng.shuffle(values).slice(0, SLOTS_PER_DOC) : values,
    ]),
  );
}

/**
 * Filler draws for one document. Each bank is a shuffled bag, so no template repeats until the
 * bank is used up; a draw that holds a forbidden string is dropped and the next one is taken.
 */
function fillerSource(
  o: ComposeOptions,
): (key: string, templates: readonly string[], section: DocSection) => string {
  const docSlots = narrow(o.slots, o.rng);
  const bags = new Map<string, string[]>();
  return (key, templates, section) => {
    const slots = section.slots ? { ...docSlots, ...section.slots } : docSlots;
    const avoid = (section.avoid ?? []).map((a) => a.toLowerCase());
    for (let i = 0; i < MAX_REDRAWS; i++) {
      let bag = bags.get(key) ?? [];
      if (bag.length === 0) {
        bag = o.rng.shuffle(templates);
        bags.set(key, bag);
      }
      const text = sentenceCase(fill(bag.pop() ?? "", slots, o.rng));
      const lower = text.toLowerCase();
      if (!forbiddenIn(text, o.forbidden) && !avoid.some((a) => lower.includes(a))) return text;
    }
    throw new Error(`composeDoc: every draw from "${key}" holds a forbidden value`);
  };
}

type Part = {
  section: DocSection;
  templates: readonly string[];
  list: boolean;
  weight: number;
  filler: string[];
  /** Characters of filler added so far, for the weighted round-robin. */
  added: number;
};

function renderSection(part: Part, items: string[]): string {
  const { heading, lead, level = 2 } = part.section;
  const blocks = [`${"#".repeat(level)} ${heading}`];
  if (lead) blocks.push(lead);
  if (items.length > 0) blocks.push(items.join(part.list ? "\n" : "\n\n"));
  return blocks.join("\n\n");
}

/** `planted` merged into `filler` at seeded positions, keeping the planted sentences' order. */
function interleave(filler: string[], planted: string[], rng: Rng): string[] {
  const at = planted.map(() => rng.int(0, filler.length)).sort((a, b) => a - b);
  const out: string[] = [];
  let next = 0;
  for (let i = 0; i <= filler.length; i++) {
    while (next < planted.length && at[next] === i) out.push(planted[next++]);
    if (i < filler.length) out.push(filler[i]);
  }
  return out;
}

/**
 * A markdown document: `# title`, the meta block (`- Key: Value` lines, e.g.
 * `- Status: Superseded by ADR-019`), then the sections. Filler is added one paragraph (or one
 * list item) at a time to the section furthest below its weighted share, until the document
 * reaches `targetTokens`; then each section's planted sentences are placed at seeded positions.
 */
export function composeDoc(o: ComposeOptions): string {
  const head = `# ${o.title}\n\n${o.meta.map(([k, v]) => `- ${k}: ${v}`).join("\n")}`;
  assertClean(head, o.forbidden, `the title or meta of "${o.title}"`);
  const parts: Part[] = o.sections.map((section) => {
    const allowed = section.leadAllows ?? [];
    const leadForbidden = o.forbidden.filter((x) => !allowed.includes(x));
    assertClean(`${section.heading}\n${section.lead ?? ""}`, leadForbidden, `"${section.heading}"`);
    const weight = section.weight ?? 1;
    const key = section.bank ?? section.heading;
    const templates = weight > 0 ? o.bank[key] : [];
    if (!templates || (weight > 0 && templates.length === 0)) {
      throw new Error(`composeDoc: no bank "${key}" for "${o.title}"`);
    }
    // A section without filler is a list when its planted lines are list items.
    const list = isList(weight > 0 ? templates : section.planted);
    return { section, templates, list, weight, filler: [], added: 0 };
  });

  // Exact length bookkeeping: the empty document, then each block plus its separator.
  const sep = (part: Part, count: number) => (count === 0 ? 2 : part.list ? 1 : 2);
  let length =
    head.length + parts.reduce((n, p) => n + 2 + renderSection(p, p.section.planted).length, 0) + 1;
  const target = o.targetTokens * CHARS_PER_TOKEN;
  const fillable = parts.filter((p) => p.weight > 0);
  const filler = fillerSource(o);
  while (length < target && fillable.length > 0) {
    const part = fillable.reduce((a, b) => (b.added / b.weight < a.added / a.weight ? b : a));
    const draw = () =>
      filler(part.section.bank ?? part.section.heading, part.templates, part.section);
    const block = part.list ? draw() : Array.from({ length: o.rng.int(2, 5) }, draw).join(" ");
    length += sep(part, part.filler.length + part.section.planted.length) + block.length;
    part.filler.push(block);
    part.added += block.length;
  }

  const sections = parts.map((p) =>
    renderSection(p, interleave(p.filler, p.section.planted, o.rng)),
  );
  return `${[head, ...sections].join("\n\n")}\n`;
}

/**
 * Every string filler must never contain: each fact's value, evidence, needles and literals, and
 * each distractor's value and evidence. That is the plan's list (values, evidence, distractor
 * values) plus the strings that answer or locate a fact on their own.
 */
export function forbiddenValues(world: World): string[] {
  const all = world.facts.flatMap((f: Fact) => [
    f.value,
    f.evidence,
    ...f.needles,
    ...f.literals,
    ...f.distractors.flatMap((d) => [d.value, d.evidence]),
  ]);
  return [...new Set(all.filter((s) => s.length > 0))].sort();
}

// ---------------------------------------------------------------------------------------------
// Shared builder helpers.

/** A document a KB builder composes, with its README line. */
export type DocSpec = {
  /** Relative to `kb/<specialist>/`. */
  path: string;
  title: string;
  /** One line for the README. */
  description: string;
  meta: Array<[string, string]>;
  sections: DocSection[];
  targetTokens: number;
  /** Slot values that override the KB's for this document. */
  slots?: Slots;
};

/** A workspace-relative KB path (`kb/<s>/…`) made relative to `kb/<s>/`. */
export function localPath(s: Specialist, path: string): string {
  const prefix = `kb/${s}/`;
  if (!path.startsWith(prefix)) throw new Error(`${path} is not under ${prefix}`);
  return path.slice(prefix.length);
}

/** `ADR-019` for `…/adr/ADR-019.md`. */
export const docId = (path: string): string => /([^/]+)\.md$/.exec(path)?.[1] ?? path;

/** The K facts of `s`. */
export const kFactsOf = (world: World, s: Specialist): Fact[] =>
  world.facts.filter((f) => f.kind === "kb" && f.specialist === s);

/** The doc at `path`; throws when the layout has none. */
export function docAt(docs: DocSpec[], path: string): DocSpec {
  const doc = docs.find((d) => d.path === path);
  if (!doc) throw new Error(`KB layout has no ${path}`);
  return doc;
}

/** The section of `doc` headed `heading`; throws when there is none. */
export function sectionOf(doc: DocSpec, heading: string): DocSection {
  const section = doc.sections.find((s) => s.heading === heading);
  if (!section) throw new Error(`${doc.path} has no section "${heading}"`);
  return section;
}

/** A seeded section of `doc` that takes filler (so a planted sentence sits among prose). */
export function anySection(doc: DocSpec, rng: Rng): DocSection {
  return rng.pick(doc.sections.filter((s) => (s.weight ?? 1) > 0));
}

/** Plants `line` of a fact in `section`, and keeps the fact's subject out of the section's filler. */
export function plantFact(section: DocSection, line: string, subject: readonly string[]): void {
  section.planted.push(line);
  section.avoid = [...new Set([...(section.avoid ?? []), ...subject])];
}

/**
 * Plants, for every K fact of the KB, a sentence that names its keyword and no value in `count`
 * seeded documents that are neither its home nor a distractor's file, so that the keyword alone
 * never leads straight to the answer.
 */
export function plantMentions(
  docs: DocSpec[],
  facts: Fact[],
  s: Specialist,
  o: { templates: readonly string[]; slots: Slots; rng: Rng; forbidden: readonly string[] },
  count = 2,
): void {
  for (const f of facts) {
    const rng = o.rng.fork(`mention/${f.id}`);
    const taken = new Set(
      [f.home, ...f.distractors.map((d) => d.file)].map((p) => localPath(s, p ?? "")),
    );
    const candidates = docs.filter((d) => !taken.has(d.path));
    let planted = 0;
    for (const doc of rng.shuffle(candidates)) {
      if (planted === count) break;
      // Never in a section that states a fact: a mention there could touch that fact's subject.
      const open = doc.sections.filter((x) => (x.weight ?? 1) > 0 && !x.avoid);
      if (open.length === 0) continue;
      const slots = { ...o.slots, kw: [f.keyword] };
      rng.pick(open).planted.push(drawFiller(o.templates, { ...o, rng, slots }));
      planted++;
    }
  }
}

/** The KB: a README listing every document with its one-line description, then the documents. */
export function renderKb(o: {
  title: string;
  intro: string;
  docs: DocSpec[];
  bank: PhraseBank;
  slots: Slots;
  rng: Rng;
  forbidden: readonly string[];
}): Map<string, string> {
  const readme = [
    `# ${o.title}`,
    "",
    o.intro,
    "",
    "## Files",
    "",
    ...o.docs.map((d) => `- \`${d.path}\`: ${d.description}`),
    "",
  ].join("\n");
  assertClean(readme, o.forbidden, "README.md");
  const kb = new Map<string, string>([["README.md", readme]]);
  for (const d of o.docs) {
    kb.set(
      d.path,
      composeDoc({
        title: d.title,
        meta: d.meta,
        sections: d.sections,
        targetTokens: d.targetTokens,
        bank: o.bank,
        slots: d.slots ? { ...o.slots, ...d.slots } : o.slots,
        rng: o.rng.fork(`doc/${d.path}`),
        forbidden: o.forbidden,
      }),
    );
  }
  return kb;
}

// ---------------------------------------------------------------------------------------------
// Dates.

/** `iso` (YYYY-MM-DD) plus `days`, as YYYY-MM-DD. */
export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Whole days from `a` to `b` (both YYYY-MM-DD). */
export function daysBetween(a: string, b: string): number {
  const t = (iso: string) => {
    const [y, m, d] = iso.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((t(b) - t(a)) / 86_400_000);
}
