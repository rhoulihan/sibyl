import type { IncarnationRuntime, RunErrorKind } from "../runtime/types";
import { JUDGE_PROMPT, JUDGE_SCHEMA, judgeMessage } from "./prompts";

export { JUDGE_PROMPT, JUDGE_SCHEMA, judgeMessage };

/** S3: only `match` passes. Code never tells `partial` from `miss`: that line moved between runs. */
export type GradeValue = "match" | "partial" | "miss";

const GRADE_VALUES: readonly string[] = ["match", "partial", "miss"] satisfies GradeValue[];

/** One check question with the card's expected answer and the window's answer to it. */
export interface JudgeItem {
  question: string;
  expected: string;
  /** The answer under test; null when the turn that should have given it errored. */
  candidate: string | null;
}

export interface Grade {
  grade: GradeValue;
  reason: string;
}

export interface Verdict {
  /** True only when there are items and every one is graded `match`. */
  pass: boolean;
  /** One per item, in item order. */
  grades: Grade[];
  /** How many judge calls the verdict took: 0 when nothing was sent, at most 2. */
  judgeCalls: number;
  /**
   * Why the judge could not grade: the last judge call that failed, or an abort before a call.
   * Null when a reply graded the items, or when the replies were only invalid. A caller tells
   * a failed judge (no verdict on the answers) from failed answers by it.
   */
  error: { kind: RunErrorKind; message: string } | null;
}

/** An invalid reply or a failed call gets one rerun (S3 pass rule, step 3). */
const JUDGE_ATTEMPTS = 2;

const miss = (reason: string): Grade => ({ grade: "miss", reason });

/**
 * Grades a window's answers to its check questions against the expected answers (spike S3). An
 * empty or missing answer is a `miss` without asking the judge. The rest go in one judge call,
 * in shuffled order with ids `1`…`n`, and the reply must grade each id exactly once. An invalid
 * reply or a call that failed (`errorKind` "failed", or "no-structured-output": the CLI gave up
 * on the schema, an invalid reply by another name) is rerun once. A timeout, an abort, a full
 * context or a missing sandbox would only happen again, so it ends the verdict at once, and no
 * call starts once `signal` is aborted. Unless a reply graded them, the items sent are a `miss`.
 */
export async function judgeAnswers(
  runtime: IncarnationRuntime,
  items: JudgeItem[],
  o: {
    model?: string;
    /** Orders the items sent to the judge; default a Fisher–Yates shuffle. */
    shuffle?: <T>(xs: T[]) => T[];
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Verdict> {
  // S3: an empty or errored answer is a miss, and is not sent.
  const grades = items.map(() => miss("no answer"));
  const sent = (o.shuffle ?? fisherYates)(
    items.flatMap(({ question, expected, candidate }, index) =>
      candidate?.trim() ? [{ index, question, expected, candidate }] : [],
    ),
  ).map((s, k) => ({ ...s, id: String(k + 1) }));
  // A sent item stays a miss unless a valid reply grades it.
  for (const { index } of sent) grades[index] = miss("judge reply invalid");
  let judgeCalls = 0;
  let error: Verdict["error"] = null;
  if (sent.length > 0) {
    const ids = sent.map((s) => s.id);
    const prompt = judgeMessage(
      sent.map(({ id, question, expected, candidate }) => ({ id, question, expected, candidate })),
    );
    for (let attempt = 0; attempt < JUDGE_ATTEMPTS; attempt++) {
      if (o.signal?.aborted) {
        error = { kind: "aborted", message: "aborted" };
        break;
      }
      judgeCalls += 1;
      const result = await runtime.judge({
        systemPrompt: JUDGE_PROMPT,
        prompt,
        jsonSchema: JUDGE_SCHEMA,
        model: o.model,
        timeoutMs: o.timeoutMs,
        signal: o.signal,
      });
      if (result.isError) {
        const kind = result.errorKind ?? "failed";
        error = { kind, message: result.errorMessage ?? "the judge call failed" };
        if (kind === "failed" || kind === "no-structured-output") continue;
        break;
      }
      const byId = parseGrades(result.structured, ids);
      if (byId) {
        for (const { index, id } of sent) grades[index] = byId.get(id) ?? grades[index];
        error = null;
        break;
      }
    }
  }
  const pass = grades.length > 0 && grades.every((g) => g.grade === "match");
  return { pass, grades, judgeCalls, error };
}

/**
 * The reply's grades by id, or null unless it grades each of `ids` exactly once, with no other
 * id, a grade from the enum and a string reason.
 */
function parseGrades(structured: unknown, ids: string[]): Map<string, Grade> | null {
  if (!isRecord(structured) || !Array.isArray(structured.grades)) return null;
  const wanted = new Set(ids);
  const byId = new Map<string, Grade>();
  for (const entry of structured.grades) {
    if (!isRecord(entry)) return null;
    const { id, grade, reason } = entry;
    if (typeof id !== "string" || !wanted.has(id) || byId.has(id)) return null;
    if (!isGradeValue(grade) || typeof reason !== "string") return null;
    byId.set(id, { grade, reason });
  }
  return byId.size === wanted.size ? byId : null;
}

function isGradeValue(value: unknown): value is GradeValue {
  return typeof value === "string" && GRADE_VALUES.includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A shuffled copy of `xs`; the judge sees the items in a random order. */
function fisherYates<T>(xs: T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
