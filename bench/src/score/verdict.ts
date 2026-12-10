import type { Arm, QType } from "../core/types";
import type { Mode } from "../run/scope";
import type { Metrics } from "./metrics";

// The pre-registered rule, mechanically (approved design; plan Task 18):
//   best3(t) = max(r(B,t), r(C,t), r(D,t));   bestTask = max(task(B), task(C), task(D))
//   PASS ⇔ r(A,R) − best3(R) ≥ 15 ∧ r(A,X) − best3(X) ≥ 15 ∧ task(A) − bestTask ≥ 15
//          ∧ r(A,K) ≥ r(C,K) − 5 ∧ cost(A,T) ≤ cost(C,T)
//   FAIL ⇔ r(A,R) − max(r(C,R), r(D,R)) ≤ 5 ∧ r(A,X) − max(r(C,X), r(D,X)) ≤ 5
//   NARROW otherwise; INVALID first, INCOMPLETE second; the pilot drops every X term and reports
//   a signal ("PILOT SIGNAL: …"), not a verdict.

export type VerdictLabel =
  | "PASS"
  | "FAIL"
  | "NARROW"
  | "INCOMPLETE"
  | "INVALID"
  | "PILOT SIGNAL: PASS"
  | "PILOT SIGNAL: FAIL"
  | "PILOT SIGNAL: NARROW";

export type Clause = { name: string; value: number; threshold: string; holds: boolean };

export type VerdictResult = { label: VerdictLabel; clauses: Clause[] };

/** Margins are compared with this slack, so a mean of two reps that is 15 in decimal is 15. */
const EPS = 1e-9;

/**
 * The verdict on `m`: INVALID when `m.validity.invalid` is not empty, else INCOMPLETE when
 * `m.validity.incomplete` is not empty (no clauses for either); else the pass and fail clauses
 * with their values, and PASS, FAIL or NARROW (in a pilot, `PILOT SIGNAL: …` without the X
 * clauses). An arm left out of the run (a pilot's B that never compacted) is left out of each
 * best-of, which the clause names say. A value the rule needs and the metrics lack is INCOMPLETE.
 */
export function decide(m: Metrics, mode: Mode): VerdictResult {
  if (m.validity.invalid.length > 0) return { label: "INVALID", clauses: [] };
  if (m.validity.incomplete.length > 0) return { label: "INCOMPLETE", clauses: [] };
  const pilot = mode === "pilot";
  const types: QType[] = pilot ? ["R"] : ["R", "X"];
  const r = (arm: Arm, t: QType) => m.rates[arm]?.[t]?.rate;
  const task = (arm: Arm) => m.tasks[arm]?.rate;
  const present = (arms: Arm[], has: (arm: Arm) => number | undefined) =>
    arms.filter((arm) => has(arm) !== undefined);
  const best = (values: Array<number | undefined>) =>
    values.length === 0 ? undefined : Math.max(...values.map((v) => v ?? Number.NaN));
  const diff = (a: number | undefined, b: number | undefined) =>
    a === undefined || b === undefined ? Number.NaN : a - b;
  const names = (arms: Arm[]) => arms.join(", ");

  const clauses: Clause[] = [];
  const add = (name: string, value: number, threshold: string, test: (v: number) => boolean) =>
    clauses.push({ name, value, threshold, holds: !Number.isNaN(value) && test(value) });
  const atLeast = (x: number) => (v: number) => v >= x - EPS;
  const atMost = (x: number) => (v: number) => v <= x + EPS;

  for (const t of types) {
    const others = present(["B", "C", "D"], (arm) => r(arm, t));
    add(
      `pass: A − best of ${names(others)} on ${t}`,
      diff(r("A", t), best(others.map((arm) => r(arm, t)))),
      "≥ 15",
      atLeast(15),
    );
  }
  const taskOthers = present(["B", "C", "D"], task);
  add(
    `pass: A − best of ${names(taskOthers)} on tasks`,
    diff(task("A"), best(taskOthers.map(task))),
    "≥ 15",
    atLeast(15),
  );
  add("pass: A − C on K", diff(r("A", "K"), r("C", "K")), "≥ −5", atLeast(-5));
  add(
    "pass: A − C weighted cost per T answer",
    diff(m.perAnswer.A?.T?.cost, m.perAnswer.C?.T?.cost),
    "≤ 0",
    atMost(0),
  );
  const passCount = clauses.length;
  for (const t of types) {
    const cd = present(["C", "D"], (arm) => r(arm, t));
    add(
      `fail: A − best of ${names(cd)} on ${t}`,
      diff(r("A", t), best(cd.map((arm) => r(arm, t)))),
      "≤ 5",
      atMost(5),
    );
  }
  if (clauses.some((c) => Number.isNaN(c.value))) return { label: "INCOMPLETE", clauses };
  const pass = clauses.slice(0, passCount).every((c) => c.holds);
  const fail = clauses.slice(passCount).every((c) => c.holds);
  const label = pass ? "PASS" : fail ? "FAIL" : "NARROW";
  return { label: pilot ? `PILOT SIGNAL: ${label}` : label, clauses };
}
