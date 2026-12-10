import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type GradeValue, judgeAnswers } from "../../../src/verify/judge";
import { makeRng } from "../core/rng";
import { type AnswerRecord, appendJsonl, type GradeRecord, readJsonl } from "../run/state";
import { currentGrade, resolveExpected } from "../score/expected";
import { attempt, pauseFromLog, type StepContext } from "./context";
import { readRTruth } from "./extract";

// Judging (S3 judge v3, `src/verify/judge.ts`): first a 6-item calibration gate, then one judge
// call per (question, expected answer) with every arm's and rep's candidates in it, shuffled by a
// seed from the question id. A judge failure leaves its items ungraded (grade null), never a miss,
// and a rerun judges only those (P16: the last grade per key wins).

/** One hand-labelled calibration item (committed in `bench/data/judge-calibration.json`). */
export type CalibrationItem = {
  id: string;
  question: string;
  expected: string;
  candidate: string;
  label: GradeValue;
};

export const CALIBRATION_PATH = fileURLToPath(
  new URL("../../data/judge-calibration.json", import.meta.url),
);

/** The committed calibration items. */
export const CALIBRATION: CalibrationItem[] = JSON.parse(readFileSync(CALIBRATION_PATH, "utf8"));

/** The reason `judgeAnswers` gives an item no reply graded. */
const INVALID = "judge reply invalid";
/** The reason `judgeAnswers` gives an empty or errored answer, which it never sends. */
const NO_ANSWER = "no answer";

/**
 * The calibration gate: one `judgeAnswers` call on the calibration items on the `judge` role,
 * metered as `calibrate`. Each item agrees when its grade is `match` exactly when its label is
 * (only `match` passes, S3), and a reply graded it. Writes `calibration.json`, then throws
 * `judge calibration failed: <ids>` unless every item agrees; a usage limit pauses.
 */
export async function calibrateJudge(
  ctx: StepContext,
  items: CalibrationItem[] = CALIBRATION,
): Promise<void> {
  const l = ctx.layout;
  const tag = attempt({ phase: "calibrate", id: "calibration", role: "judge" });
  const rt = ctx.rt.forRole("judge", l.root, { tag });
  const rng = makeRng(l.runId).fork("calibrate");
  const verdict = await rt.withTag(tag, () =>
    judgeAnswers(
      rt,
      items.map(({ question, expected, candidate }) => ({ question, expected, candidate })),
      { shuffle: (xs) => rng.shuffle(xs) },
    ),
  );
  pauseFromLog(l, tag);
  const graded = items.map((item, i) => {
    const { grade, reason } = verdict.grades[i];
    const judged = verdict.error === null && reason !== INVALID;
    return {
      id: item.id,
      label: item.label,
      grade,
      reason,
      agree: judged && (grade === "match") === (item.label === "match"),
    };
  });
  const failed = graded.filter((g) => !g.agree).map((g) => g.id);
  const error = verdict.error ? `${verdict.error.kind}: ${verdict.error.message}` : null;
  writeFileSync(
    l.files.calibration,
    `${JSON.stringify({ pass: failed.length === 0, judgeCalls: verdict.judgeCalls, error, items: graded }, null, 2)}\n`,
    { mode: 0o600 },
  );
  if (failed.length > 0) throw new Error(`judge calibration failed: ${failed.join(", ")}`);
  ctx.log(`judge calibration: ${items.length}/${items.length} agree`);
}

const answerKey = (r: { arm: string; rep: number; qid: string }) => `${r.arm}/${r.rep}/${r.qid}`;

/** The last record per key, in the order each key first appeared (P16: the last one wins). */
function lastPerKey<T>(records: T[], key: (r: T) => string): T[] {
  const out = new Map<string, T>();
  for (const r of records) out.set(key(r), r);
  return [...out.values()];
}

/** The records of `grades.jsonl`, the last one per (arm, rep, qid). */
export function latestGrades(path: string): GradeRecord[] {
  return lastPerKey(readJsonl<GradeRecord>(path), answerKey);
}

/**
 * Judges every recorded answer to a scope question whose grade is not current (`currentGrade`:
 * none recorded, the last one null, or judged against another expected answer or another attempt
 * of the answer: fix round I2, M9). Its expected answer is `resolveExpected`'s; an answer with
 * none (a missing, failed or unanswered R truth, or an excluded question) is not judged. Grouped
 * by (question, expected), one `judgeAnswers` call per group on the `judge` role, its items
 * shuffled by a seed from the question id, each grade appended to `grades.jsonl` with the
 * expected answer's hash and the answer's attempt. An empty or errored answer is a `miss` without
 * the judge. An item no reply graded (the judge failed, or replied invalidly twice) is recorded
 * with grade null and the judge's error, so a rerun judges it again. A usage limit pauses
 * (`PausedError`) and records nothing for that group.
 */
export async function judgeAll(ctx: StepContext): Promise<void> {
  const l = ctx.layout;
  const answers = lastPerKey(readJsonl<AnswerRecord>(l.files.answers), answerKey);
  const latest = new Map(latestGrades(l.files.grades).map((g) => [answerKey(g), g]));
  const truths = readRTruth(l.files.rTruth);
  for (const q of ctx.scope.questions) {
    type Member = { a: AnswerRecord; lineage: GradeRecord["lineage"]; hash: string };
    const groups = new Map<string, Member[]>();
    for (const a of answers) {
      if (a.qid !== q.id) continue;
      const r = resolveExpected(q, a.arm, truths);
      if (r.status !== "use" || currentGrade(latest.get(answerKey(a)), r, a.attempt)) continue;
      groups.set(r.expected, [
        ...(groups.get(r.expected) ?? []),
        { a, lineage: r.lineage, hash: r.hash },
      ]);
    }
    for (const [expected, members] of groups) {
      const tag = attempt({ phase: "judge", id: q.id, role: "judge" });
      const rt = ctx.rt.forRole("judge", l.root, { tag });
      const rng = makeRng(`judge/${q.id}`);
      const verdict = await rt.withTag(tag, () =>
        judgeAnswers(
          rt,
          members.map(({ a }) => ({ question: q.question, expected, candidate: a.candidate })),
          { shuffle: (xs) => rng.shuffle(xs) },
        ),
      );
      pauseFromLog(l, tag);
      const judgeError = verdict.error ? `${verdict.error.kind}: ${verdict.error.message}` : null;
      for (const [i, { a, lineage, hash }] of members.entries()) {
        const { grade, reason } = verdict.grades[i];
        const ungraded = reason === INVALID || (judgeError !== null && reason !== NO_ANSWER);
        appendJsonl(l.files.grades, {
          arm: a.arm,
          rep: a.rep,
          qid: a.qid,
          lineage,
          grade: ungraded ? null : grade,
          reason,
          judgeError,
          expectedHash: hash,
          attempt: a.attempt,
        } satisfies GradeRecord);
      }
    }
  }
}

/**
 * Whether judging is finished (fix round I2): every recorded answer to a scope question either
 * belongs to an excluded R question or has a current grade. An answer whose R truth is missing,
 * failed or unanswered keeps it open: it waits on a rerun of the extraction or on a human's
 * override or exclusion in `r-truth.json`.
 */
export function judgeFinished(ctx: StepContext): boolean {
  const l = ctx.layout;
  const answers = lastPerKey(readJsonl<AnswerRecord>(l.files.answers), answerKey);
  const latest = new Map(latestGrades(l.files.grades).map((g) => [answerKey(g), g]));
  const truths = readRTruth(l.files.rTruth);
  const questions = new Map(ctx.scope.questions.map((q) => [q.id, q]));
  return answers.every((a) => {
    const q = questions.get(a.qid);
    if (!q) return true;
    const r = resolveExpected(q, a.arm, truths);
    return r.status === "excluded" || currentGrade(latest.get(answerKey(a)), r, a.attempt);
  });
}
