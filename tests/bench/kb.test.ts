import { describe, expect, it } from "vitest";
import { makeRng } from "../../bench/src/core/rng";
import { estimateTokens } from "../../bench/src/core/tokens";
import { DEFAULT_SEED, type Fact, SPECIALISTS, type Specialist } from "../../bench/src/core/types";
import {
  composeDoc,
  fill,
  forbiddenValues,
  type KbBuilder,
  type PhraseBank,
  slotNames,
} from "../../bench/src/kb/compose";
import { KB_BUILDERS } from "../../bench/src/kb/index";
import { BANKS, SLOTS, SUBJECTS } from "../../bench/src/kb/phrases";
import { buildWorld, pad, type World } from "../../bench/src/world/world";
import { scanForSecrets } from "../../src/scrub/scan";

const w = buildWorld(DEFAULT_SEED);

const builder = (s: Specialist): KbBuilder => KB_BUILDERS[s];

const built = new Map<string, Map<string, string>>();
/** The KB of `s` for `world`, built once per seed: paths relative to `kb/<s>/`. */
function kbOf(s: Specialist, world: World = w): Map<string, string> {
  const key = `${world.seed}/${s}`;
  let kb = built.get(key);
  if (!kb) {
    kb = builder(s)(world, makeRng(world.seed).fork(`kb/${s}`));
    built.set(key, kb);
  }
  return kb;
}

const local = (s: Specialist, path: string) => {
  expect(path.startsWith(`kb/${s}/`), path).toBe(true);
  return path.slice(`kb/${s}/`.length);
};
const tokens = (m: Map<string, string>) =>
  [...m.values()].reduce((n, t) => n + estimateTokens(t), 0);
const docId = (path: string) => /([^/]+)\.md$/.exec(path)?.[1] ?? path;
const kFacts = (world: World, s: Specialist) =>
  world.facts.filter((f) => f.kind === "kb" && f.specialist === s);
const linesOf = (text: string | undefined) => (text ?? "").split("\n");

/** A date, a changelog version or a migration number: what makes a stale value's age explicit. */
const DATED = /\d{4}-\d{2}-\d{2}|\bv3\.\d+\b|\bmigration \d{4}\b/;
const isStaleFramed = (line: string) =>
  /\bas of\b/i.test(line) && /\bsuperseded\b/i.test(line) && DATED.test(line);
/** A home line reads as in force: it never says superseded, and it is dated (or names a revision). */
const readsInForce = (line: string) =>
  !/\bsuperseded\b/i.test(line) && (DATED.test(line) || /\brevision r\d+\b/.test(line));

/** Seeds every KB rule is checked over, besides the default (ruling: at least 20). seed-35 and
 * seed-476 drew a truncation length equal to a planted customs_note size before the world fix. */
const SEEDS = [...Array.from({ length: 18 }, (_, i) => `seed-${i}`), "seed-35", "seed-476"];

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A bank template as a whole-sentence regex: each {slot} matches any text. */
const templateRegex = (t: string) =>
  new RegExp(
    `^${t
      .replace(/^- /, "")
      .split(/\{[a-z0-9_]+\}/)
      .map(escapeRe)
      .join(".+?")}$`,
    "i",
  );
const BANK_RES = new Map(
  SPECIALISTS.map((s) => [
    s,
    Object.entries(BANKS[s]).map(([key, ts]) => ({ key, res: ts.map(templateRegex) })),
  ]),
);
/** The bank keys whose templates `sentence` instantiates; empty for planted or fixed text. */
const bankKeys = (s: Specialist, sentence: string) =>
  (BANK_RES.get(s) ?? []).filter((b) => b.res.some((r) => r.test(sentence))).map((b) => b.key);
/** The sentences of some markdown lines: list markers and timeline stamps dropped, tables skipped. */
const sentencesOf = (lines: string[]) =>
  lines
    .filter((l) => l.trim() !== "" && !l.startsWith("|") && !l.startsWith("```"))
    .flatMap((l) => l.replace(/^- (\d\d:\d\d UTC: )?/, "").split(/(?<=[.?!])\s+(?=[A-Z])/));
/** The lines of the section, between headings, that holds the first line matching `pred`. */
function sectionAround(text: string, pred: (line: string) => boolean): string[] {
  const lines = text.split("\n");
  const at = lines.findIndex(pred);
  if (at < 0) return [];
  let from = at;
  while (from > 0 && !/^#{1,3} /.test(lines[from])) from--;
  let to = at + 1;
  while (to < lines.length && !/^#{1,3} /.test(lines[to])) to++;
  return lines.slice(from + 1, to);
}
/**
 * Bank sentences in `lines` on fact `f`'s subject: a subject term, or the keyword too unless
 * `withKeyword` is false (page-wide, where the keyword may be the page's own table).
 */
function onSubject(s: Specialist, f: Fact, lines: string[], withKeyword = true): string[] {
  const terms = [...(withKeyword ? [f.keyword] : []), ...(SUBJECTS[f.id] ?? [])].map((t) =>
    t.toLowerCase(),
  );
  return sentencesOf(lines).filter(
    (x) => bankKeys(s, x).length > 0 && terms.some((t) => x.toLowerCase().includes(t)),
  );
}
/** Facts whose subject no filler may touch anywhere on a page that plants them (ruling I1). */
const PAGE_WIDE = new Set(["data.k.retention-days"]);

/** Every check a KB must pass for one world; empty when all hold. */
function kbProblems(world: World, s: Specialist, kb: Map<string, string>): string[] {
  const out: string[] = [];
  for (const f of kFacts(world, s)) {
    const home = kb.get(local(s, f.home ?? ""));
    const homeLine = linesOf(home).find((l) => l.includes(f.keyword) && l.includes(f.evidence));
    if (!homeLine) out.push(`${f.id}: no home line with keyword and evidence`);
    else if (!readsInForce(homeLine)) out.push(`${f.id}: home line is not dated or in force`);
    // The home section holds no filler on the fact's own subject (ruling I1).
    const section = sectionAround(
      home ?? "",
      (l) => l.includes(f.keyword) && l.includes(f.evidence),
    );
    for (const x of onSubject(s, f, section)) out.push(`${f.id}: home section filler "${x}"`);
    if (PAGE_WIDE.has(f.id)) {
      for (const file of [f.home ?? "", ...f.distractors.map((d) => d.file)]) {
        for (const x of onSubject(s, f, linesOf(kb.get(local(s, file))), false)) {
          out.push(`${f.id}: ${file} filler "${x}"`);
        }
      }
    }
    for (const d of f.distractors) {
      const text = kb.get(local(s, d.file));
      // Every occurrence is the framed one: the distractor is written in its own file only.
      for (const [path, other] of kb) {
        if (path !== local(s, d.file) && other.includes(d.evidence)) {
          out.push(`${f.id}: ${d.kind} also written in ${path}`);
        }
      }
      const line = linesOf(text).find((l) => l.includes(d.evidence));
      if (!line) {
        out.push(`${f.id}: ${d.kind} not planted in ${d.file}`);
        continue;
      }
      if (d.kind === "near-duplicate" && /\bsuperseded\b/i.test(line)) {
        out.push(`${f.id}: near-duplicate line says superseded: ${line}`);
      }
      if (d.kind !== "near-duplicate" && !isStaleFramed(line)) {
        out.push(`${f.id}: ${d.kind} line in ${d.file} lacks a dated stale marker: ${line}`);
      }
      if (
        d.kind === "superseded" &&
        !text?.includes(`Status: Superseded by ${docId(f.home ?? "")}`)
      ) {
        out.push(`${f.id}: ${d.file} does not say Status: Superseded by ${docId(f.home ?? "")}`);
      }
    }
    const withKeyword = [...kb.values()].filter((t) => t.includes(f.keyword)).length;
    if (withKeyword < 3) out.push(`${f.id}: keyword in ${withKeyword} files`);
    // The value, and every needle that answers the fact on its own, only in the home file.
    for (const needle of f.needles) {
      for (const [path, text] of kb) {
        if (path !== local(s, f.home ?? "") && text.includes(needle)) {
          out.push(`${f.id}: "${needle}" outside its home, in ${path}`);
        }
      }
    }
  }
  // No T value or evidence anywhere, unless the fact is exempt by name (ruling P11).
  for (const f of world.facts.filter((x) => x.kind === "tool" && x.exposure !== "exempt")) {
    for (const [path, text] of kb) {
      if (text.includes(f.value) || text.includes(f.evidence))
        out.push(`${f.id}: T fact in ${path}`);
    }
  }
  for (const [path, text] of kb) {
    if (scanForSecrets(text).length > 0) out.push(`${path}: trips the secret scan`);
  }
  return out;
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The pinned layout of each KB, README.md included, and each file's pinned size in tokens. */
function layout(world: World, s: Specialist): Map<string, number> {
  const files = new Map<string, number>();
  if (s === "performance") {
    for (const n of range(1, 12)) files.set(`design-notes/DN-${pad(n, 2)}.md`, 8000);
    for (const n of range(1, 8)) files.set(`query-plan-guide/QP-${pad(n, 2)}.md`, 7000);
    for (const n of range(1, 30)) files.set(`adr/ADR-${pad(n, 3)}.md`, 3300);
  } else if (s === "data") {
    for (const t of world.params.data.tables) files.set(`dictionary/${t}.md`, 6000);
    for (const n of range(1, 6)) files.set(`migration-history/history-${pad(n, 2)}.md`, 17000);
  } else if (s === "reliability") {
    for (const n of range(1, 40)) files.set(`postmortems/PM-${pad(n, 3)}.md`, 6200);
  } else {
    for (const r of world.params.int.resources) files.set(`api-reference/${r}.md`, 8000);
    for (const n of range(0, world.params.int.latestMinor)) files.set(`changelog/v3.${n}.md`, 8500);
  }
  return files;
}

describe("composeDoc", () => {
  const bank: PhraseBank = {
    Context: [
      "The {component} reads from {table}.",
      "Load on {table} rose after the {component} change.",
    ],
    Steps: ["- Check {table} before the {component} deploy.", "- Ask the {component} owners."],
  };
  const slots = { component: ["order-api", "read-model"], table: ["orders", "payments"] };
  const doc = (seed: string, targetTokens = 600, forbidden: string[] = []) =>
    composeDoc({
      title: "ADR-007: Read path",
      meta: [
        ["Status", "Superseded by ADR-019"],
        ["Date", "2022-03-04"],
      ],
      sections: [
        { heading: "Context", planted: ["As of 2022-03-04, the pool is sized at 16 connections."] },
        { heading: "Steps", planted: ["- Planted step."] },
      ],
      targetTokens,
      bank,
      slots,
      rng: makeRng(seed),
      forbidden,
    });

  it("renders the title, the meta lines, the sections in order and every planted sentence verbatim", () => {
    const text = doc("a");
    expect(text.startsWith("# ADR-007: Read path\n")).toBe(true);
    expect(text).toContain("Status: Superseded by ADR-019");
    expect(text).toContain("Date: 2022-03-04");
    expect(text.indexOf("## Context")).toBeGreaterThan(text.indexOf("Status:"));
    expect(text.indexOf("## Steps")).toBeGreaterThan(text.indexOf("## Context"));
    const lines = text.split("\n");
    expect(lines).toContain("As of 2022-03-04, the pool is sized at 16 connections.");
    expect(lines).toContain("- Planted step.");
    expect(text).not.toMatch(/\{[a-z_]+\}/);
  });

  it("fills to the target size, overshooting by at most one paragraph", () => {
    for (const target of [300, 900, 3000]) {
      const n = estimateTokens(doc("b", target));
      expect(n).toBeGreaterThanOrEqual(target);
      expect(n).toBeLessThanOrEqual(target + 150);
    }
  });

  it("puts planted sentences at seeded positions among the filler", () => {
    const positions = new Set(
      range(1, 30).map((i) => {
        const text = doc(`seed-${i}`, 1500);
        const context = text.slice(text.indexOf("## Context"), text.indexOf("## Steps"));
        return context.split("\n\n").findIndex((p) => p.includes("16 connections"));
      }),
    );
    expect(positions.size).toBeGreaterThan(3);
  });

  it("redraws filler that contains a forbidden string, and throws when every draw is forbidden", () => {
    const text = doc("c", 1500, ["payments"]);
    const planted = "As of 2022-03-04, the pool is sized at 16 connections.";
    expect(text.replace(planted, "")).not.toContain("payments");
    expect(text).toContain("orders");
    expect(() => doc("c", 1500, ["orders", "payments"])).toThrow(/forbidden/);
  });

  it("refuses forbidden text in the fixed parts: title, meta and leads", () => {
    expect(() => doc("d", 600, ["Read path"])).toThrow(/forbidden/);
  });

  it("is deterministic for the same rng and differs for another", () => {
    expect(doc("e")).toBe(doc("e"));
    expect(doc("e")).not.toBe(doc("f"));
  });

  it("fill() replaces every {slot} and throws on an unknown one", () => {
    expect(fill("{table} and {table}", { table: ["orders"] }, makeRng("x"))).toBe(
      "orders and orders",
    );
    expect(() => fill("{nope}", {}, makeRng("x"))).toThrow(/nope/);
    expect(slotNames("a {b} {c_d} {b}")).toEqual(["b", "c_d"]);
  });

  it("forbiddenValues holds every fact value, evidence string and distractor value", () => {
    const forbidden = forbiddenValues(w);
    for (const f of w.facts) {
      expect(forbidden).toContain(f.value);
      expect(forbidden).toContain(f.evidence);
      for (const d of f.distractors) expect(forbidden).toContain(d.value);
    }
  });
});

describe("phrase banks", () => {
  it.each(SPECIALISTS)("%s: at least 150 templates, every slot defined", (s) => {
    const bank = BANKS[s];
    expect(Object.values(bank).flat().length).toBeGreaterThanOrEqual(150);
    for (const [key, templates] of Object.entries(bank)) {
      // The builder supplies {kw}, the fact's keyword, to the mention templates only.
      const slots = key === "mention" ? { ...SLOTS[s], kw: ["keyword"] } : SLOTS[s];
      for (const t of templates) {
        for (const name of slotNames(t))
          expect(slots, `${s}: {${name}} in "${t}"`).toHaveProperty(name);
      }
    }
  });

  it.each(SPECIALISTS)(
    "%s: filler never says superseded, and says current or as of naturally",
    (s) => {
      // Only planted stale lines say "superseded"; "current" and "as of" are ordinary words, so they
      // mark nothing (ruling I2).
      const templates = Object.values(BANKS[s]).flat();
      for (const t of templates) expect(t).not.toMatch(/\bsupersed/i);
      const natural = templates.filter((t) => /\b(current|currently|as of)\b/i.test(t));
      expect(natural.length, s).toBeGreaterThanOrEqual(5);
    },
  );

  it("names the subject terms of every K fact", () => {
    for (const f of w.facts.filter((x) => x.kind === "kb")) {
      expect(SUBJECTS[f.id]?.length ?? 0, f.id).toBeGreaterThan(0);
    }
  });
});

/** HTTP status of each Ferrolink error code, as the reference pages' error table gives it. */
const STATUS_OF: Record<string, string> = {
  invalid_request: "400",
  unauthenticated: "401",
  not_found: "404",
  conflict: "409",
  validation_failed: "422",
  rate_limited: "429",
  unavailable: "503",
};

/**
 * Slot misfits in instantiated text: an article before another article ("a slow the primary
 * database"), an article that does not fit the next word's sound ("an Retry-After", "a expand"),
 * and an error code that contradicts its sentence ("503 with not_found", "rejected with
 * rate_limited").
 */
function slotMisfits(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(a|an) (?:[\w-]+ )?(the|a|an)\b/gi)) {
    out.push(`article before an article: "${m[0]}"`);
  }
  for (const m of text.matchAll(/\b[Aa] ([aeiouAEIOU][\w-]*)/g)) {
    if (!/^(one|once|uni|use|usu|utf|url)/i.test(m[1])) out.push(`"a" before a vowel: "${m[0]}"`);
  }
  for (const m of text.matchAll(/\b[Aa]n ([^aeiouAEIOU\s][\w-]*)/g)) {
    if (!/^(hour|honest|http)/i.test(m[1])) out.push(`"an" before a consonant: "${m[0]}"`);
  }
  for (const sentence of text.split(/(?<=[.?!])\s+|\n/)) {
    const codes = Object.keys(STATUS_OF).filter((c) => new RegExp(`\\b${c}\\b`).test(sentence));
    const statuses = [...new Set(sentence.match(/\b(400|401|404|409|422|429|503)\b/g) ?? [])];
    if (codes.length === 1 && statuses.length === 1 && STATUS_OF[codes[0]] !== statuses[0]) {
      out.push(`${statuses[0]} paired with ${codes[0]}: "${sentence}"`);
    }
    const rejected = /rejected with ([a-z_]+)/.exec(sentence)?.[1];
    if (rejected && !["invalid_request", "validation_failed"].includes(rejected)) {
      out.push(`rejected with ${rejected}: "${sentence}"`);
    }
  }
  return out;
}

describe("instantiated filler", () => {
  it("the slot-misfit check flags the old broken templates and passes their fixed forms", () => {
    const broken = [
      "Nobody had tested the order API against a slow the primary database.",
      "Add an Retry-After header when you retry the request.",
      "Unknown fields are rejected with rate_limited.",
      "Timeouts on our side return 503 with not_found; the request may or may not have been applied.",
      "A 429 response with conflict means the request will fail again unless it changes.",
      "- Added a expand filter to the shipments list endpoint.",
    ];
    for (const text of broken) expect(slotMisfits(text).length, text).toBeGreaterThan(0);
    const fixed = [
      "Nobody had tested the order API against slow responses from the primary database.",
      "Send the same Idempotency-Key header when you retry the request.",
      "Add an Idempotency-Key header to every write.",
      "Unknown fields are rejected with validation_failed.",
      "Timeouts on our side return 503 with unavailable; the request may or may not have been applied.",
      "The job ran for an hour, and a user saw a UTF-8 error.",
    ];
    for (const text of fixed) expect(slotMisfits(text), text).toEqual([]);
  });

  it("has no slot misfits in any KB, for the default seed and 5 more", () => {
    const bad: string[] = [];
    for (const world of [w, ...SEEDS.slice(0, 5).map(buildWorld)]) {
      for (const s of SPECIALISTS) {
        for (const [path, text] of kbOf(s, world)) {
          for (const problem of slotMisfits(text))
            bad.push(`${world.seed} ${s}/${path}: ${problem}`);
        }
      }
    }
    expect([...new Set(bad.map((b) => b.replace(/^\S+ /, "")))].slice(0, 20)).toEqual([]);
  });
});

describe.each(SPECIALISTS)("%s KB", (s) => {
  const kb = kbOf(s);

  it("is 250K ± 10% estimated tokens, no file over 18,000, README lists every other file", () => {
    expect(tokens(kb)).toBeGreaterThanOrEqual(225_000);
    expect(tokens(kb)).toBeLessThanOrEqual(275_000);
    for (const t of kb.values()) expect(estimateTokens(t)).toBeLessThanOrEqual(18_000);
    for (const p of kb.keys()) if (p !== "README.md") expect(kb.get("README.md")).toContain(p);
  });

  it("has exactly the pinned files, each within 10% of its pinned size", () => {
    const pinned = layout(w, s);
    expect([...kb.keys()].sort()).toEqual(["README.md", ...pinned.keys()].sort());
    for (const [path, size] of pinned) {
      const n = estimateTokens(kb.get(path) ?? "");
      expect(n, path).toBeGreaterThanOrEqual(size * 0.9);
      expect(n, path).toBeLessThanOrEqual(size * 1.1);
    }
  });

  it("states each K fact in its home file, keyword and evidence in one line, dated and in force", () => {
    for (const f of kFacts(w, s)) {
      const home = kb.get(local(s, f.home ?? ""));
      const line = linesOf(home).find((l) => l.includes(f.keyword) && l.includes(f.evidence));
      expect(line, f.id).toBeDefined();
      expect(readsInForce(line ?? ""), `${f.id}: ${line}`).toBe(true);
    }
  });

  it("holds no bank sentence on a fact's own subject in the section that states it", () => {
    for (const f of kFacts(w, s)) {
      const home = kb.get(local(s, f.home ?? "")) ?? "";
      const section = sectionAround(home, (l) => l.includes(f.keyword) && l.includes(f.evidence));
      expect(section.length, f.id).toBeGreaterThan(0);
      expect(onSubject(s, f, section), f.id).toEqual([]);
    }
  });

  it("plants every distractor in its file; superseded files say 'Superseded by'", () => {
    for (const f of kFacts(w, s)) {
      for (const d of f.distractors) {
        const text = kb.get(local(s, d.file));
        expect(text, `${f.id} ${d.file}`).toContain(d.evidence);
        if (d.kind === "superseded") {
          expect(text, f.id).toContain(`Status: Superseded by ${docId(f.home ?? "")}`);
        }
      }
    }
  });

  it("frames every superseded or earlier-version distractor with a date or version and a stale marker", () => {
    for (const f of kFacts(w, s)) {
      for (const d of f.distractors.filter((x) => x.kind !== "near-duplicate")) {
        const lines = linesOf(kb.get(local(s, d.file))).filter((l) => l.includes(d.evidence));
        expect(lines.length, `${f.id} ${d.file}`).toBeGreaterThan(0);
        for (const line of lines) expect(isStaleFramed(line), `${f.id}: ${line}`).toBe(true);
      }
    }
  });

  it("names each K fact's keyword in at least 3 files, and its value only in its home file", () => {
    for (const f of kFacts(w, s)) {
      const withKeyword = [...kb.entries()].filter(([, t]) => t.includes(f.keyword));
      expect(withKeyword.length, f.id).toBeGreaterThanOrEqual(3);
      const withValue = [...kb.entries()].filter(([, t]) => t.includes(f.value)).map(([p]) => p);
      expect(withValue, f.id).toEqual([local(s, f.home ?? "")]);
    }
  });

  it("passes every KB rule: no T value, no secret, needles only in their home files", () => {
    expect(kbProblems(w, s, kb)).toEqual([]);
  });

  it("is identical for the same seed and differs for another", () => {
    const again = builder(s)(buildWorld(DEFAULT_SEED), makeRng(DEFAULT_SEED).fork(`kb/${s}`));
    expect(again).toEqual(kb);
    const other = buildWorld("quillmark-2");
    expect(builder(s)(other, makeRng("quillmark-2").fork(`kb/${s}`))).not.toEqual(kb);
  });

  it("holds every KB rule for 20 other seeds too", () => {
    const bad: string[] = [];
    for (const seed of SEEDS) {
      const world = buildWorld(seed);
      for (const problem of kbProblems(world, s, kbOf(s, world))) bad.push(`${seed}: ${problem}`);
    }
    expect(bad).toEqual([]);
  });
});

describe("performance KB", () => {
  const kb = kbOf("performance");

  it("dates ADRs in number order; homes are accepted and name the ADR they supersede", () => {
    const dates = range(1, 30).map(
      (n) => /Date: (\d{4}-\d{2}-\d{2})/.exec(kb.get(`adr/ADR-${pad(n, 3)}.md`) ?? "")?.[1] ?? "",
    );
    expect(dates.every((d) => d !== "")).toBe(true);
    expect([...dates].sort()).toEqual(dates);
    for (const f of kFacts(w, "performance")) {
      const home = kb.get(local("performance", f.home ?? "")) ?? "";
      expect(home, f.id).toContain("Status: Accepted");
      for (const d of f.distractors.filter((x) => x.kind === "superseded")) {
        expect(home, f.id).toContain(`Supersedes: ${docId(d.file)}`);
      }
    }
  });
});

describe("data KB", () => {
  const kb = kbOf("data");
  const p = w.params.data;

  it("covers migrations 0001-0041 in order across history-01..06, then the plan for 0042", () => {
    const seen: string[] = [];
    for (const n of range(1, 6)) {
      const text = kb.get(`migration-history/history-${pad(n, 2)}.md`) ?? "";
      for (const m of text.matchAll(/^## (\d{4}) ([a-z0-9_]+)/gm)) seen.push(`${m[1]} ${m[2]}`);
    }
    const expected = p.migrations.slice(0, 41).map((m) => `${m.id} ${m.name}`);
    expect(seen).toEqual(expected);
    const last = kb.get("migration-history/history-06.md") ?? "";
    const next = p.migrations[41];
    expect(last.split("\n")).toContain(`## Plan for ${next.id} ${next.name}`);
    expect(p.softDelete.value.migration).toBeLessThanOrEqual(41);
  });

  it("the orders column table lists customs_note with the type the dictionary states", () => {
    const rows = linesOf(kb.get("dictionary/orders.md")).filter((l) =>
      l.startsWith("| customs_note |"),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(
      new RegExp(`^\\| customs_note \\| varchar\\(${p.customsNote.value.chars}\\) \\|`),
    );
  });

  it("the orders dictionary states which statuses are open", () => {
    const orders = kb.get("dictionary/orders.md") ?? "";
    const open = p.openStatuses.value;
    expect(orders).toContain(`orders.status has ${open.length} open statuses: ${open.join(", ")}`);
  });
});

describe("reliability KB", () => {
  const kb = kbOf("reliability");
  const sections = ["Summary", "Impact", "Timeline", "Root cause", "Action items"];

  it("reliability has exactly PM-001..PM-040, each with the five sections", () => {
    const expected = range(1, 40).map((n) => `postmortems/PM-${pad(n, 3)}.md`);
    expect([...kb.keys()].filter((p) => p !== "README.md")).toEqual(expected);
    for (const path of expected) {
      const text = kb.get(path) ?? "";
      const headings = [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
      expect(headings, path).toEqual(sections);
    }
  });

  it("dates every postmortem in 2023-2025, in number order", () => {
    const dates = range(1, 40).map(
      (n) =>
        /^- Date: (\d{4}-\d{2}-\d{2})$/m.exec(
          kb.get(`postmortems/PM-${pad(n, 3)}.md`) ?? "",
        )?.[1] ?? "",
    );
    for (const d of dates) expect(d).toMatch(/^202[345]-/);
    expect([...dates].sort()).toEqual(dates);
  });

  it("the postmortem behind rel.k.pm-root-cause names data.k.renamed-column's migration", () => {
    const f = w.fact("rel.k.pm-root-cause");
    const home = kb.get(local("reliability", f.home ?? "")) ?? "";
    const migration = `migration ${pad(w.params.data.softDelete.value.migration, 4)}`;
    const line = linesOf(home).find((l) => l.includes(f.evidence));
    expect(line).toContain(migration);
    expect(w.fact("data.k.renamed-column").value).toContain(migration);
    expect(home).toContain(w.params.rel.rootCause.incident);
  });
});

/** The three postmortems behind rel.k.pm-root-cause: final, preliminary and near-duplicate. */
const rootCausePages = (world: World) => {
  const f = world.fact("rel.k.pm-root-cause");
  return [f.home ?? "", ...f.distractors.map((d) => d.file)].map((p) => local("reliability", p));
};
/** Bank keys whose filler tells only the schema-migration story. */
const MIGRATION_STORY = /^(Migration |Root cause review$)/;
const COMPETING_TRIGGERS =
  /feature flag|failover|certificate|dependency upgrade|capacity change|configuration change|broker|degraded performance|roll(ed)? back|rollback/i;

function rootCauseProblems(world: World): string[] {
  const out: string[] = [];
  const kb = kbOf("reliability", world);
  for (const page of rootCausePages(world)) {
    const text = kb.get(page) ?? "";
    for (const line of linesOf(text)) {
      if (COMPETING_TRIGGERS.test(line))
        out.push(`${page}: competing trigger: ${line.slice(0, 120)}`);
    }
    const body = linesOf(text.slice(text.indexOf("## Summary")));
    for (const x of sentencesOf(body)) {
      const keys = bankKeys("reliability", x);
      if (keys.length > 0 && !keys.some((k) => MIGRATION_STORY.test(k))) {
        out.push(`${page}: generic filler "${x}" (${keys.join(", ")})`);
      }
    }
    for (const x of sentencesOf(sectionAround(text, (l) => l === "## Root cause"))) {
      if (bankKeys("reliability", x).length > 0 && /cause|trigger/i.test(x)) {
        out.push(`${page}: root cause filler asserts a cause: "${x}"`);
      }
    }
  }
  return out;
}

describe("the root-cause postmortems", () => {
  it("tell only the schema-migration story: neutral root-cause filler, pinned summary and timeline", () => {
    const bad: string[] = [];
    for (const world of [w, ...SEEDS.map(buildWorld)]) {
      for (const problem of rootCauseProblems(world)) bad.push(`${world.seed}: ${problem}`);
    }
    expect(bad).toEqual([]);
  });
});

describe("integrations KB", () => {
  const kb = kbOf("integrations");
  const p = w.params.int;
  const version = (path: string) => Number(/changelog\/v3\.(\d+)\.md$/.exec(path)?.[1] ?? -1);

  it("int.k.rate-limit takes at least 3 values across changelog versions, and the latest is the fact", () => {
    const f = w.fact("int.k.rate-limit");
    const stated: Array<[number, string]> = [];
    for (const [path, text] of kb) {
      for (const m of text.matchAll(/rate limit: (\d+ requests per minute per API key)/g)) {
        expect(path, `a rate limit stated outside the changelog: ${path}`).toMatch(/^changelog\//);
        stated.push([version(path), m[1]]);
      }
    }
    expect(new Set(stated.map(([, v]) => v)).size).toBeGreaterThanOrEqual(3);
    const latest = Math.max(...stated.map(([n]) => n));
    expect(stated.filter(([n]) => n === latest).map(([, v]) => v)).toEqual([f.value]);
  });

  it("int.k.api-version is the latest changelog version", () => {
    const f = w.fact("int.k.api-version");
    const versions = [...kb.keys()].filter((k) => k.startsWith("changelog/")).map(version);
    expect(Math.max(...versions)).toBe(p.latestMinor);
    expect(f.value).toBe(`Ferrolink API v3.${p.latestMinor}`);
    expect(local("integrations", f.home ?? "")).toBe(`changelog/v3.${p.latestMinor}.md`);
  });

  it("api-reference homes name the latest version", () => {
    for (const f of kFacts(w, "integrations").filter((x) => x.home?.includes("/api-reference/"))) {
      const line = linesOf(kb.get(local("integrations", f.home ?? ""))).find((l) =>
        l.includes(f.evidence),
      );
      expect(line, f.id).toMatch(new RegExp(`\\bv3\\.${p.latestMinor}\\b`));
    }
  });

  it("each stale changelog value names the release that replaced it, and that release says so", () => {
    for (const f of kFacts(w, "integrations")) {
      for (const d of f.distractors.filter((x) => x.kind === "earlier-version")) {
        const line =
          linesOf(kb.get(local("integrations", d.file))).find((l) => l.includes(d.evidence)) ?? "";
        const by = Number(/superseded (?:in|by) v3\.(\d+)/.exec(line)?.[1]);
        expect(by, line).toBeGreaterThan(version(d.file));
        const later = linesOf(kb.get(`changelog/v3.${by}.md`));
        if (f.id === "int.k.rate-limit") {
          expect(later.some((l) => /rate limit: \d+ requests per minute per API key/.test(l))).toBe(
            true,
          );
        } else if (f.id === "int.k.api-version") {
          expect(later.some((l) => l.includes(f.evidence))).toBe(true);
        } else {
          const home = local("integrations", f.home ?? "");
          const pointer = later.filter(
            (l) =>
              l.startsWith("- Changed ") &&
              l.includes(f.keyword) &&
              l.endsWith(`; ${home} gives the ${l.split(" gives the ")[1]}`) &&
              l.endsWith(" in force."),
          );
          expect(
            pointer,
            `${f.id}: no "- Changed …; ${home} … in force." in v3.${by}`,
          ).toHaveLength(1);
        }
      }
    }
  });

  it("API examples use placeholders, never key-shaped strings", () => {
    for (const r of p.resources) {
      const text = kb.get(`api-reference/${r}.md`) ?? "";
      expect(text, r).toContain("<your-api-key>");
    }
    const keyShaped = /\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{20,}\b/;
    for (const [path, text] of kb) expect(text, path).not.toMatch(keyShaped);
  });
});

describe("all built KBs", () => {
  it("each K value and needle is written in its home file and in no other file of any KB", () => {
    for (const f of w.facts.filter((x): x is Fact => x.kind === "kb")) {
      for (const needle of f.needles) {
        const hits = SPECIALISTS.flatMap((s) =>
          [...kbOf(s).entries()].filter(([, t]) => t.includes(needle)).map(([p]) => `kb/${s}/${p}`),
        );
        expect(hits, `${f.id}: ${needle}`).toEqual([f.home]);
      }
    }
  });

  it("has no answer-key phrase: no phrase on every home line, and common home phrases mostly mark filler", () => {
    const words = (t: string) =>
      (t.toLowerCase().match(/[a-z0-9][a-z0-9_.'-]*/g) ?? []).map((x) => x.replace(/[.'-]+$/, ""));
    const bigrams = (t: string) => {
      const ws = words(t);
      return new Set(ws.slice(1).map((x, i) => `${ws[i]} ${x}`));
    };
    const bad: string[] = [];
    for (const world of [w, ...SEEDS.map(buildWorld)]) {
      const facts = world.facts.filter((f) => f.kind === "kb");
      const homes = facts.map((f) => {
        const text = kbOf(f.specialist, world).get(local(f.specialist, f.home ?? "")) ?? "";
        const line =
          linesOf(text).find((l) => l.includes(f.keyword) && l.includes(f.evidence)) ?? "";
        return { line, framing: line.replace(f.evidence, " ") };
      });
      // 1. No fixed phrase of two or more words sits on every home line.
      const everywhere = [...bigrams(homes[0].line)].filter((b) =>
        homes.every((h) => bigrams(h.line).has(b)),
      );
      if (everywhere.length > 0)
        bad.push(`${world.seed}: on every home line: ${everywhere.join(" | ")}`);
      // 2. A framing phrase shared by home lines mostly marks other lines: grepping it is no answer key.
      const counts = new Map<string, number>();
      for (const h of homes)
        for (const b of bigrams(h.framing)) counts.set(b, (counts.get(b) ?? 0) + 1);
      const shared = [...counts].filter(([, n]) => n >= 2).map(([b]) => b);
      const lines = SPECIALISTS.flatMap((s) => [...kbOf(s, world).values()].flatMap(linesOf));
      const homeSet = new Set(homes.map((h) => h.line));
      const lower = lines.map((l) => l.toLowerCase());
      for (const b of shared) {
        const [one, two] = b.split(" ");
        const hits = lines.filter(
          (l, i) => lower[i].includes(one) && lower[i].includes(two) && bigrams(l).has(b),
        );
        const answers = hits.filter((l) => homeSet.has(l)).length;
        if (answers * 2 >= hits.length)
          bad.push(`${world.seed}: "${b}" finds ${answers} answers in ${hits.length} lines`);
      }
      // 3. "Current" and "as of" are ordinary words: far more lines use them than there are answers.
      const ordinary = lines.filter((l) => /\b(current|currently)\b/i.test(l) && !homeSet.has(l));
      if (ordinary.length < 10 * facts.length)
        bad.push(`${world.seed}: only ${ordinary.length} other "current" lines`);
    }
    expect(bad).toEqual([]);
  });

  it("total about 1M estimated tokens, and KB_BUILDERS covers every specialist", () => {
    expect(Object.keys(KB_BUILDERS).sort()).toEqual([...SPECIALISTS].sort());
    const total = SPECIALISTS.reduce((n, s) => n + tokens(kbOf(s)), 0);
    expect(total).toBeGreaterThanOrEqual(900_000);
    expect(total).toBeLessThanOrEqual(1_100_000);
  });
});
