import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRng } from "../core/rng";
import { type Question, SPECIALISTS, type Specialist } from "../core/types";
import { R_EXTRACT_PROMPT, R_EXTRACT_SCHEMA, rExtractMessage } from "../prompts";
import type { RTruth } from "../run/state";
import { renderTranscript } from "../run/transcripts";
import { opener } from "../scripts";
import { attempt, excerpt, PausedError, pauseReason, type StepContext } from "./context";

// R ground truth (ruling P18b): a separate, fresh, tool-less session of the same model reads one
// specialist's part of a transcript and answers that specialist's R questions from it, with
// verbatim quotes the runner checks. It sees no arm's answer. Per lineage (ruling): the
// specialist's own transcript for arms A, A0, C and D; the generalist's segment for arm B. A human
// then spot-checks a sample (P14).

export type Lineage = RTruth["lineage"];

/** `r-truth.json`'s key of an R question's truth in one lineage. */
export const truthKey = (lineage: Lineage, qid: string) => `${lineage}/${qid}`;

/** The saved truths, keyed `<lineage>/<qid>`; none when the file does not exist. */
export function readRTruth(path: string): Record<string, RTruth> {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, RTruth>;
}

/** Saves the truths atomically (0600): a temp file renamed over `path`. */
function saveRTruth(path: string, truths: Record<string, RTruth>): void {
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, `${JSON.stringify(truths, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** `text` with every run of whitespace one space: quotes are checked on this form. */
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The lineages to extract: the specialists' always; the generalist's once it is built and valid
 * (arm B gives no answers otherwise, so its truth would never be used).
 */
function lineages(ctx: StepContext): Lineage[] {
  const g = ctx.state.generalist;
  const valid = g.compactions !== undefined && !g.invalid;
  return valid ? ["specialist", "generalist"] : ["specialist"];
}

/**
 * The text the extractor reads for specialist `s` in `lineage`, `Read` results elided in both
 * (P16): the specialist's own transcript; or the generalist's, from `opener(s)` up to the opener
 * of the next scope specialist (the generalist runs them in `SPECIALISTS` order).
 */
function segment(ctx: StepContext, lineage: Lineage, s: Specialist): string {
  const l = ctx.layout;
  const path =
    lineage === "specialist"
      ? join(l.dirs.transcripts, "specialists", `${s}.jsonl`)
      : join(l.dirs.transcripts, "generalist.jsonl");
  if (!existsSync(path)) throw new Error(`extract: no ${lineage} transcript at ${path}`);
  if (lineage === "specialist") return renderTranscript(path, { elideReads: true });
  const order = SPECIALISTS.filter((x) => ctx.scope.specialists.includes(x));
  const next = order[order.indexOf(s) + 1];
  return renderTranscript(path, {
    elideReads: true,
    from: opener(s),
    ...(next ? { to: opener(next) } : {}),
  });
}

type Entry = { expected: string | null; quotes: string[] } | { error: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Each id's entry in an extractor reply, or why it is invalid, and whether the reply as a whole is
 * valid: every id answered exactly once and no other, each non-null `expected` with 1–3 quotes,
 * each found in `text` after whitespace normalization.
 */
function check(
  structured: unknown,
  ids: string[],
  text: string,
): { valid: boolean; byId: Map<string, Entry> } {
  const byId = new Map<string, Entry>();
  const items = isRecord(structured) && Array.isArray(structured.items) ? structured.items : null;
  if (!items) {
    for (const id of ids) byId.set(id, { error: "the reply has no items" });
    return { valid: false, byId };
  }
  let valid = true;
  const seen = new Map<string, number>();
  const haystack = normalize(text);
  for (const item of items) {
    const id = isRecord(item) && typeof item.id === "string" ? item.id : null;
    if (id === null || !ids.includes(id)) {
      valid = false;
      continue;
    }
    seen.set(id, (seen.get(id) ?? 0) + 1);
    const { expected, quotes } = item as Record<string, unknown>;
    if (expected !== null && typeof expected !== "string") {
      byId.set(id, { error: "expected is neither text nor null" });
      continue;
    }
    if (!Array.isArray(quotes) || !quotes.every((q) => typeof q === "string")) {
      byId.set(id, { error: "quotes is not a list of strings" });
      continue;
    }
    if (expected === null) {
      byId.set(id, { expected: null, quotes: [] });
      continue;
    }
    if (quotes.length < 1 || quotes.length > 3) {
      byId.set(id, { error: `needs 1 to 3 quotes, got ${quotes.length}` });
      continue;
    }
    if ((quotes as string[]).some((q) => q.length > MAX_QUOTE_CHARS)) {
      byId.set(id, { error: `a quote is longer than ${MAX_QUOTE_CHARS} characters` });
      continue;
    }
    const missing = (quotes as string[]).find(
      (q) => normalize(q) === "" || !haystack.includes(normalize(q)),
    );
    byId.set(
      id,
      missing === undefined
        ? { expected, quotes: quotes as string[] }
        : { error: `quote not found in the transcript: "${excerpt(missing, 120)}"` },
    );
  }
  for (const id of ids) {
    const n = seen.get(id) ?? 0;
    if (n === 0) byId.set(id, { error: "not answered" });
    if (n > 1) byId.set(id, { error: `answered ${n} times` });
    if ("error" in (byId.get(id) as Entry)) valid = false;
  }
  return { valid, byId };
}

/** The longest quote the extractor may give (the pinned prompt's cap: M6). */
const MAX_QUOTE_CHARS = 300;

/** The extractor gets one rerun when its reply is invalid or its call failed. */
const EXTRACT_ATTEMPTS = 2;

/**
 * Extracts the R ground truth of every scope specialist in each lineage (`lineages`) to
 * `r-truth.json`, keyed `<lineage>/<qid>`: one `judge` call per (lineage, specialist) on the
 * `extract` role, with `R_EXTRACT_PROMPT`, the rendered `segment` and that specialist's R
 * questions. An invalid reply or a failed call is rerun once; then each question whose entry is
 * still invalid is stored as `{ expected: null, error }`, and each valid one is kept. A call that
 * pauses the run (`pauseReason`) throws `PausedError` and stores nothing for it. A question already
 * stored is extracted again only when its extraction failed and no human overrode or excluded it
 * (fix round I2: failed truths are retried on rerun).
 */
export async function extractRTruth(ctx: StepContext): Promise<void> {
  const l = ctx.layout;
  const truths = readRTruth(l.files.rTruth);
  for (const lineage of lineages(ctx)) {
    for (const s of ctx.scope.specialists) {
      const qs: Question[] = ctx.scope.questions.filter(
        (q) =>
          q.type === "R" && q.specialists[0] === s && !settled(truths[truthKey(lineage, q.id)]),
      );
      if (qs.length === 0) continue;
      const text = segment(ctx, lineage, s);
      const ids = qs.map((q) => q.id);
      const prompt = rExtractMessage(
        text.trimEnd(),
        qs.map(({ id, question }) => ({ id, question })),
      );
      const tag = attempt({ phase: "extract", id: `${lineage}/${s}`, role: "extract" });
      const rt = ctx.rt.forRole("extract", l.root, { tag });
      let last: { valid: boolean; byId: Map<string, Entry> } = { valid: false, byId: new Map() };
      for (let i = 0; i < EXTRACT_ATTEMPTS; i++) {
        const result = await rt.withTag(tag, () =>
          rt.judge({ systemPrompt: R_EXTRACT_PROMPT, prompt, jsonSchema: R_EXTRACT_SCHEMA }),
        );
        const why = pauseReason(result);
        if (why) throw new PausedError(why);
        if (result.isError) {
          const error = `the extractor failed: ${excerpt(result.errorMessage)}`;
          last = { valid: false, byId: new Map(ids.map((id) => [id, { error }])) };
        } else {
          last = check(result.structured, ids, text);
        }
        if (last.valid) break;
        ctx.log(`extract ${lineage}/${s}: reply ${i + 1} invalid`);
      }
      for (const q of qs) {
        const entry = last.byId.get(q.id) ?? { error: "not answered" };
        truths[truthKey(lineage, q.id)] =
          "error" in entry
            ? { qid: q.id, lineage, expected: null, quotes: [], error: entry.error }
            : { qid: q.id, lineage, expected: entry.expected, quotes: entry.quotes, error: null };
      }
      saveRTruth(l.files.rTruth, truths);
    }
  }
}

/** Whether a stored truth needs no more extraction: it did not fail, or a human settled it. */
function settled(t: RTruth | undefined): boolean {
  return t !== undefined && (t.error === null || t.override !== undefined || t.exclude === true);
}

/**
 * Whether extraction is finished: every scope R question has a settled truth in every lineage
 * being extracted. Until then the step stays open, so a rerun retries the failures.
 */
export function extractComplete(ctx: StepContext): boolean {
  const truths = readRTruth(ctx.layout.files.rTruth);
  return lineages(ctx).every((lineage) =>
    ctx.scope.questions
      .filter((q) => q.type === "R")
      .every((q) => settled(truths[truthKey(lineage, q.id)])),
  );
}

/** The most entries the spot-check sheet holds (P14: min(10, n)). */
export const SPOT_CHECK_SIZE = 10;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Writes the human spot-check sheet `spot-check.md` once (a rerun never overwrites the ticks): up
 * to `SPOT_CHECK_SIZE` truths with an answer, across both lineages, picked with
 * `makeRng(runId).fork("spot")`. Each entry shows the qid and lineage, the question, the expected
 * answer and the quotes, then the two boxes `- [ ] confirmed` and `- [ ] rejected: `. Its size
 * goes in the state (`spotCheck.entries`).
 */
export function writeSpotCheck(ctx: StepContext): void {
  const l = ctx.layout;
  if (existsSync(l.files.spotcheck)) return;
  const truths = Object.entries(readRTruth(l.files.rTruth))
    .filter(([, t]) => t.expected !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, t]) => t);
  const picked = makeRng(l.runId)
    .fork("spot")
    .shuffle(truths)
    .slice(0, Math.min(SPOT_CHECK_SIZE, truths.length));
  const question = (qid: string) => ctx.scope.questions.find((q) => q.id === qid)?.question ?? "";
  const entries = picked.map((t, i) =>
    [
      `## ${i + 1}. ${t.qid} (${t.lineage})`,
      "",
      `Question: ${oneLine(question(t.qid))}`,
      "",
      `Expected: ${oneLine(t.override ?? t.expected ?? "")}`,
      "",
      "Quotes:",
      "",
      ...t.quotes.map((q) => `> ${oneLine(q)}`),
      "",
      "- [ ] confirmed",
      "- [ ] rejected: ",
      "",
    ].join("\n"),
  );
  const head = [
    `# R ground truth spot check: ${l.runId}`,
    "",
    "Check each expected answer against its quotes and the session's transcript, then tick exactly one box: confirmed, or rejected with the reason after the colon. An entry with no box or both boxes ticked is not done, and the report gives no verdict until every entry is done. To correct an answer, set `override` on its entry in r-truth.json.",
    "",
  ].join("\n");
  writeFileSync(l.files.spotcheck, `${head}\n${entries.join("\n")}`, { mode: 0o600 });
  // Recorded, so a sheet that lost entries is not taken as finished (M6).
  ctx.state.spotCheck = { entries: picked.length };
  ctx.saveState();
}

/**
 * The ticks on a spot-check sheet: `total` entries (`## ` headings), `confirmed` and `rejected`
 * those with exactly that one box ticked (`[x]` or `[X]`). An entry with neither or both ticked
 * counts in neither.
 */
export function readSpotCheck(path: string): {
  confirmed: number;
  rejected: number;
  total: number;
} {
  const entries = readFileSync(path, "utf8").split(/^## /m).slice(1);
  let confirmed = 0;
  let rejected = 0;
  for (const entry of entries) {
    const c = /^- \[[xX]\] confirmed\s*$/m.test(entry);
    const r = /^- \[[xX]\] rejected:/m.test(entry);
    if (c && !r) confirmed += 1;
    if (r && !c) rejected += 1;
  }
  return { confirmed, rejected, total: entries.length };
}
