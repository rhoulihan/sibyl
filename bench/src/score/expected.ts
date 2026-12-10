import { createHash } from "node:crypto";
import type { Arm, Question } from "../core/types";
import type { GradeRecord, RTruth } from "../run/state";

// What an answer is judged against, decided in one place for the judge step and the metrics
// (fix round I2, M1): a K, T or X question's own expected answer; for R, the truth of the answer's
// lineage, a human `override` winning. An R question a human excluded leaves every arm.

export type Lineage = GradeRecord["lineage"];

export type Resolution =
  | { status: "use"; lineage: Lineage; expected: string; hash: string }
  | { status: "excluded"; lineage: Lineage }
  | { status: "missing" | "failed" | "unanswered"; lineage: Lineage; key: string; why: string };

/** A short hash of an expected answer: a grade is current only while it still matches. */
export function expectedHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Whether a human excluded R question `qid`: any of its truths says `exclude` (every arm). */
export function excludedR(qid: string, truths: Record<string, RTruth>): boolean {
  return ["specialist", "generalist"].some(
    (lineage) => truths[`${lineage}/${qid}`]?.exclude === true,
  );
}

/**
 * What an answer of `arm` to `q` is judged against: `use` (its text and hash), `excluded` (a human
 * excluded the R question, for every arm), or why there is none yet: the R truth is `missing`,
 * its extraction `failed`, or the session's transcript left it `unanswered`. Arm B's R answers
 * use the generalist's truth; every other arm's the specialist's.
 */
export function resolveExpected(q: Question, arm: Arm, truths: Record<string, RTruth>): Resolution {
  if (q.type !== "R") {
    if (q.expected === null) {
      return { status: "missing", lineage: "registry", key: q.id, why: "no expected answer" };
    }
    return {
      status: "use",
      lineage: "registry",
      expected: q.expected,
      hash: expectedHash(q.expected),
    };
  }
  const lineage = arm === "B" ? "generalist" : "specialist";
  if (excludedR(q.id, truths)) return { status: "excluded", lineage };
  const key = `${lineage}/${q.id}`;
  const t = truths[key];
  if (!t) return { status: "missing", lineage, key, why: "not extracted" };
  const text = t.override ?? t.expected;
  if (text !== null && text !== undefined) {
    return { status: "use", lineage, expected: text, hash: expectedHash(text) };
  }
  if (t.error !== null) return { status: "failed", lineage, key, why: t.error };
  return { status: "unanswered", lineage, key, why: "not answered in its transcript" };
}

/** Whether `g` is a current grade of answer `attempt` against `r`: graded, same text, same try. */
export function currentGrade(
  g: GradeRecord | undefined,
  r: Resolution,
  attempt: string,
): g is GradeRecord & { grade: NonNullable<GradeRecord["grade"]> } {
  return (
    g !== undefined &&
    g.grade !== null &&
    r.status === "use" &&
    g.expectedHash === r.hash &&
    g.attempt === attempt
  );
}
