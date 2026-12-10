import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runReportCli } from "../../bench/report";
import {
  ARMS,
  type Arm,
  DEFAULT_SEED,
  type QType,
  type Question,
} from "../../bench/src/core/types";
import { corpusDigest, generate } from "../../bench/src/generate";
import {
  DEFAULT_COST_WEIGHTS,
  type MeterEntry,
  type Usage,
  weightedCost,
} from "../../bench/src/harness/meter";
import { ensureResultsDir, runLayout } from "../../bench/src/run/layout";
import type { RunManifest } from "../../bench/src/run/manifest";
import { type Scope, scopeFor } from "../../bench/src/run/scope";
import {
  type AnswerRecord,
  appendJsonl,
  type GradeRecord,
  newState,
  type RTruth,
  type RunState,
  type TaskRecord,
} from "../../bench/src/run/state";
import { expectedHash } from "../../bench/src/score/expected";
import { computeMetrics, type Metrics, type MetricsInput } from "../../bench/src/score/metrics";
import { renderReport } from "../../bench/src/score/report";
import { decide } from "../../bench/src/score/verdict";
import type { GradeValue } from "../../src/verify/judge";

const corpus = generate(DEFAULT_SEED);
const pilot = scopeFor("pilot", corpus);
const full = scopeFor("full", corpus);
const TYPES: QType[] = ["K", "T", "R", "X"];

const USAGE = { input: 10, cacheRead: 1000, cacheCreation: 100, output: 50 };

/**
 * Every record a finished run leaves for `scope`: each arm answers each question in each rep,
 * graded by `grade`; each task arm passes each task; one usage entry per answer and task; the
 * specialists built with full coverage, B compacted, R truths for both lineages, the spot check
 * all confirmed.
 */
function finished(
  scope: Scope,
  grade: (arm: Arm, rep: number, q: Question) => GradeValue = () => "match",
  taskPass: (arm: Arm) => boolean = () => true,
): MetricsInput {
  const answers: AnswerRecord[] = [];
  const grades: GradeRecord[] = [];
  const tasks: TaskRecord[] = [];
  const usage: MeterEntry[] = [];
  const entry = (tag: Partial<MeterEntry>): MeterEntry => ({
    phase: "answer",
    at: "2026-12-09T00:00:00Z",
    method: "start",
    sessionId: "s",
    usage: USAGE,
    durationMs: 1000,
    isError: false,
    errorKind: null,
    errorMessage: null,
    ...tag,
  });
  for (const arm of scope.questionArms) {
    for (let rep = 1; rep <= scope.reps[arm]; rep++) {
      for (const q of scope.questions) {
        const attempt = `${arm}-${rep}-${q.id}`;
        answers.push({
          arm,
          rep,
          qid: q.id,
          candidate: "c",
          error: null,
          errorKind: null,
          durationMs: 2000,
          attempt,
          ...(arm === "A" ? { opened: [...q.specialists], leftovers: 0 } : {}),
        });
        const lineage = q.type !== "R" ? "registry" : arm === "B" ? "generalist" : "specialist";
        grades.push({
          arm,
          rep,
          qid: q.id,
          lineage,
          grade: grade(arm, rep, q),
          reason: "r",
          judgeError: null,
          expectedHash: expectedHash(q.type === "R" ? "e" : (q.expected as string)),
          attempt,
        });
        usage.push(entry({ arm, rep, id: q.id, attempt }));
      }
    }
  }
  for (const arm of scope.taskArms) {
    for (let rep = 1; rep <= scope.reps[arm]; rep++) {
      for (const t of scope.tasks) {
        const attempt = `t-${arm}-${rep}-${t.id}`;
        tasks.push({
          arm,
          rep,
          taskId: t.id,
          grade: { functional: true, constraints: {}, pass: taskPass(arm), summary: "" },
          error: null,
          durationMs: 3000,
          attempt,
        });
        usage.push(entry({ phase: "task", arm, rep, id: t.id, attempt }));
      }
    }
  }
  const state: RunState = newState("pilot-1", scope.mode, DEFAULT_SEED);
  for (const s of scope.specialists) {
    state.specialists[s] = {
      sessionId: `spec-${s}`,
      done: 25,
      catchUp: false,
      handoffWords: 2000,
      coverage: 1,
      contextTokens: 250_000,
    };
  }
  state.generalist = { sessionId: "gen", done: 24, catchUps: [], compactions: 2, window: 1 };
  const rTruth: Record<string, RTruth> = {};
  for (const q of scope.questions.filter((x) => x.type === "R")) {
    for (const lineage of ["specialist", "generalist"] as const) {
      rTruth[`${lineage}/${q.id}`] = {
        qid: q.id,
        lineage,
        expected: "e",
        quotes: ["q"],
        error: null,
      };
    }
  }
  const n = Object.keys(rTruth).length;
  return {
    scope,
    answers,
    grades,
    tasks,
    usage,
    state,
    spot: { confirmed: Math.min(10, n), rejected: 0, total: Math.min(10, n) },
    rTruth,
    fullScope: full,
  };
}

/**
 * Synthetic metrics: `<arm><type>` match rates (A's K is `AK`), `<arm>t` task rates and the
 * weighted cost per T answer of A and C. Anything not given is 0.
 */
function metricsOf(v: Record<string, number>): Metrics {
  const rates = {} as Metrics["rates"];
  const perAnswer = {} as Metrics["perAnswer"];
  const tasks = {} as Metrics["tasks"];
  for (const arm of ARMS) {
    rates[arm] = {};
    perAnswer[arm] = {};
    for (const t of TYPES) {
      const rate = v[`${arm}${t}`] ?? 0;
      rates[arm][t] = { perRep: [rate], rate, n: 8, ungraded: 0 };
    }
    if (arm !== "A0") tasks[arm] = { perRep: [v[`${arm}t`] ?? 0], rate: v[`${arm}t`] ?? 0, n: 2 };
  }
  const T = (cost: number) => ({
    n: 3,
    tokens: USAGE,
    cost,
    secondsMean: 1,
    secondsMedian: 1,
  });
  perAnswer.A.T = T(v.costA ?? 0);
  perAnswer.C.T = T(v.costC ?? 0);
  return {
    rates,
    tasks,
    perAnswer,
    validity: { invalid: [], incomplete: [], notes: [] },
  } as unknown as Metrics;
}

const PASS = {
  AR: 80,
  BR: 50,
  CR: 60,
  DR: 64,
  AX: 70,
  CX: 50,
  DX: 54,
  BX: 40,
  At: 75,
  Ct: 50,
  AK: 86,
  CK: 90,
  costA: 10,
  costC: 10,
};

describe("the verdict", () => {
  it.each([
    ["PASS", PASS],
    ["NARROW: K more than 5 below C", { ...PASS, AK: 84, CK: 90 }],
    ["NARROW: dearer than C per T", { ...PASS, costA: 11 }],
    ["NARROW: R margin under 15", { ...PASS, AR: 78 }],
    ["NARROW: task margin under 15", { ...PASS, Bt: 61 }],
    ["FAIL", { ...PASS, AR: 69, CR: 64, DR: 64, AX: 57, CX: 54, DX: 50 }],
    [
      "NARROW: high B does not make FAIL",
      { ...PASS, BR: 95, BX: 95, CR: 10, DR: 10, CX: 10, DX: 10 },
    ],
    ["NARROW: R within 5 but not X", { ...PASS, AR: 65, CR: 60, AX: 70, CX: 60 }],
  ])("%s", (label, m) => {
    expect(decide(metricsOf(m), "full").label).toBe(label.split(":")[0]);
  });

  it("each clause carries its number and threshold; exactly 15 passes and exactly 5 fails", () => {
    const v = decide(metricsOf({ ...PASS, AR: 79, DR: 64 }), "full");
    expect(v.label).toBe("PASS");
    const byName = new Map(v.clauses.map((c) => [c.name, c]));
    expect(byName.get("pass: A − best of B, C, D on R")).toEqual({
      name: "pass: A − best of B, C, D on R",
      value: 15,
      threshold: "≥ 15",
      holds: true,
    });
    expect(byName.get("pass: A − C on K")).toMatchObject({ value: -4, threshold: "≥ −5" });
    expect(byName.get("pass: A − C weighted cost per T answer")).toMatchObject({
      value: 0,
      threshold: "≤ 0",
      holds: true,
    });
    expect(byName.get("fail: A − best of C, D on R")).toMatchObject({ value: 15, holds: false });
    const fail = decide(metricsOf({ ...PASS, AR: 69, CR: 64, AX: 55, CX: 50 }), "full");
    expect(fail.label).toBe("FAIL");
    expect(fail.clauses.find((c) => c.name === "fail: A − best of C, D on R")?.value).toBe(5);
  });

  it("INVALID is checked first, INCOMPLETE second, and neither gives clauses", () => {
    const m = metricsOf(PASS);
    m.validity = {
      invalid: ["B: no compaction"],
      incomplete: ["ungraded A r1 perf-K1"],
      notes: [],
    };
    expect(decide(m, "full")).toEqual({ label: "INVALID", clauses: [] });
    m.validity.invalid = [];
    expect(decide(m, "full")).toEqual({ label: "INCOMPLETE", clauses: [] });
  });

  it("pilot drops X and labels a signal", () => {
    // X margins that would fail a full run do not matter in the pilot.
    const m = metricsOf({ ...PASS, AX: 0 });
    expect(decide(m, "full").label).toBe("NARROW");
    const v = decide(m, "pilot");
    expect(v.label).toBe("PILOT SIGNAL: PASS");
    expect(v.clauses.some((c) => c.name.endsWith(" on X"))).toBe(false);
    expect(decide(metricsOf({ ...PASS, AR: 66, CR: 64 }), "pilot").label).toBe(
      "PILOT SIGNAL: FAIL",
    );
    expect(decide(metricsOf({ ...PASS, AK: 70 }), "pilot").label).toBe("PILOT SIGNAL: NARROW");
    const bad = metricsOf(PASS);
    bad.validity.incomplete = ["R ground truth: spot check not finished (3 of 4 ticked)"];
    expect(decide(bad, "pilot").label).toBe("INCOMPLETE");
  });
});

describe("metrics", () => {
  it("only match counts; errors count as misses; ungraded makes INCOMPLETE", () => {
    const i = finished(pilot, (_a, _r, q) => (q.type === "K" ? "partial" : "match"));
    // An errored answer is graded miss by the judge step: a miss, not a gap.
    const t0 = pilot.questions.find((q) => q.type === "T") as Question;
    const ans = i.answers.find((a) => a.arm === "C" && a.qid === t0.id) as AnswerRecord;
    Object.assign(ans, {
      candidate: null,
      error: "turn cap",
      errorKind: "failed",
      reason: "turn cap",
    });
    Object.assign(i.grades.find((g) => g.arm === "C" && g.qid === t0.id) as GradeRecord, {
      grade: "miss",
      reason: "no answer",
    });
    const m = computeMetrics(i);
    expect(m.rates.A.K?.rate).toBe(0);
    expect(m.rates.A.T?.rate).toBe(100);
    expect(m.rates.C.T?.rate).toBeCloseTo((200 / 3) * 1, 5);
    expect(m.errors.C).toEqual({ "turn cap": 1 });
    expect(m.validity).toMatchObject({ invalid: [], incomplete: [] });

    // A null grade (the judge failed) is ungraded: counted, named, and the verdict waits.
    const g = i.grades.find((x) => x.arm === "D" && x.qid === t0.id) as GradeRecord;
    g.grade = null;
    const m2 = computeMetrics(i);
    expect(m2.rates.D.T?.ungraded).toBe(1);
    expect(m2.validity.incomplete).toEqual([`ungraded: D r1 ${t0.id}`]);
    expect(decide(m2, "pilot").label).toBe("INCOMPLETE");
    // The last grade per key wins (P16): a rerun's grade completes it.
    i.grades.push({ ...g, grade: "match" });
    expect(computeMetrics(i).validity.incomplete).toEqual([]);
  });

  it("a missing answer or task record makes INCOMPLETE", () => {
    const i = finished(pilot);
    const q = pilot.questions[0];
    i.answers = i.answers.filter((a) => !(a.arm === "A0" && a.qid === q.id));
    i.grades = i.grades.filter((a) => !(a.arm === "A0" && a.qid === q.id));
    i.tasks = i.tasks.filter((t) => !(t.arm === "D" && t.taskId === "TASK-2"));
    expect(computeMetrics(i).validity.incomplete).toEqual([
      `missing answer: A0 r1 ${q.id}`,
      "missing task: D r1 TASK-2",
    ]);
  });

  it("reps are averaged per arm and type", () => {
    const i = finished(full, (arm, rep, q) =>
      arm === "A" && q.type === "R" && (rep === 2 || q.id === "perf-R1") ? "miss" : "match",
    );
    const m = computeMetrics(i);
    // Rep 1: 7 of 8 R; rep 2: 0 of 8.
    expect(m.rates.A.R?.perRep).toEqual([87.5, 0]);
    expect(m.rates.A.R?.rate).toBeCloseTo(43.75);
    expect(m.rates.A.R?.n).toBe(8);
    expect(m.rates.C.R?.perRep).toEqual([100, 100]);
    expect(m.rates.D.X?.perRep).toEqual([100]);
    expect(m.tasks.A?.perRep).toEqual([100, 100]);
    expect(m.tasks.A?.n).toBe(4);
  });

  it("A's per-answer tokens include its incarnations' entries; the smoke check is never counted", () => {
    const i = finished(pilot);
    const k1 = pilot.questions[0];
    const at = `A-1-${k1.id}`;
    const base = i.usage.find((e) => e.attempt === at) as MeterEntry;
    // The MCP server's incarnation fork, metered under the coordinator's tag.
    i.usage.push({ ...base, method: "fork", usage: { ...USAGE, cacheRead: 9000 } });
    // A paused try's entries stay in the log under another attempt: not counted.
    i.usage.push({ ...base, attempt: "paused-try", usage: { ...USAGE, output: 99999 } });
    // The smoke check: arm A, but phase smoke.
    i.usage.push({
      ...base,
      phase: "smoke",
      id: "smoke",
      attempt: "s",
      usage: { ...USAGE, input: 1e6 },
    });
    const m = computeMetrics(i);
    const nK = pilot.questions.filter((q) => q.type === "K").length;
    const perAnswer = m.perAnswer.A.K;
    expect(perAnswer?.n).toBe(nK);
    expect(perAnswer?.tokens.cacheRead).toBeCloseTo((1000 * nK + 9000) / nK);
    expect(perAnswer?.tokens.input).toBeCloseTo(40 / nK);
    expect(perAnswer?.cost).toBeCloseTo(
      (weightedCost(USAGE) * nK + weightedCost({ ...USAGE, cacheRead: 9000 })) / nK,
    );
    expect(m.perAnswer.C.K?.cost).toBeCloseTo(weightedCost(USAGE));
    expect(perAnswer?.secondsMean).toBe(2);
    expect(perAnswer?.secondsMedian).toBe(2);
    expect(m.build.overhead.input).toBe(1e6);
  });

  it("splits A's per-answer cost by how its windows opened: cold (written to cache) or warm (read from it) (F4)", () => {
    const i = finished(pilot);
    const [q1, q2, q3] = pilot.questions;
    const base = (q: Question) => i.usage.find((e) => e.attempt === `A-1-${q.id}`) as MeterEntry;
    const cold = { input: 5, cacheRead: 20_000, cacheCreation: 250_000, output: 40 };
    const warm = { input: 5, cacheRead: 250_000, cacheCreation: 3_000, output: 40 };
    // q1: one warm open; q2: a warm open and a cold one (cold wins); q3: one cold open.
    i.usage.push({ ...base(q1), method: "fork", usage: warm });
    i.usage.push({ ...base(q2), method: "fork", usage: warm });
    i.usage.push({ ...base(q2), method: "fork", usage: cold });
    i.usage.push({ ...base(q3), method: "fork", usage: cold });
    // A0's opens are its own: not A's.
    const a0 = i.usage.find((e) => e.arm === "A0") as MeterEntry;
    i.usage.push({ ...a0, method: "fork", usage: cold });
    const m = computeMetrics(i);
    const n = pilot.questions.length;
    const w = (u: Usage) => weightedCost(u);
    expect(m.aOpens.opens.cold).toEqual({ n: 2, cost: w(cold) });
    expect(m.aOpens.opens.warm).toEqual({ n: 2, cost: w(warm) });
    expect(m.aOpens.answers.warm.n).toBe(1);
    expect(m.aOpens.answers.warm.cost).toBeCloseTo(w(USAGE) + w(warm));
    expect(m.aOpens.answers.cold.n).toBe(2);
    expect(m.aOpens.answers.cold.cost).toBeCloseTo(
      (w(USAGE) + w(warm) + w(cold) + (w(USAGE) + w(cold))) / 2,
    );
    expect(m.aOpens.answers.none).toEqual({ n: n - 3, cost: w(USAGE) });
    const md = renderReport(m, decide(m, "pilot"), MANIFEST).markdown;
    expect(md).toContain("## Arm A: cold and warm opens");
    expect(md).toMatch(/\| cold \| 2 \|/);
    expect(md).toMatch(/\| warm \| 1 \|/);
    expect(md).toMatch(/A0 runs right before A/);
  });

  it("routing: required ⊆ opened is correct; extra opens and no-open are counted", () => {
    const i = finished(full);
    const xs = full.questions.filter((q) => q.type === "X");
    const as = i.answers.filter((a) => a.arm === "A" && a.rep === 1);
    const set = (qid: string, opened: AnswerRecord["opened"]) => {
      (as.find((a) => a.qid === qid) as AnswerRecord).opened = opened;
    };
    // Missing one of two: wrong. Both plus an extra: right, one extra. None: wrong, no-open.
    set(xs[0].id, [xs[0].specialists[0]]);
    set(xs[1].id, ["performance", "reliability", "data", "integrations"]);
    set(full.questions[0].id, []);
    const m = computeMetrics(i);
    const n = full.questions.length * 2;
    expect(m.routing.n).toBe(n);
    expect(m.routing.correct).toBe(n - 2);
    expect(m.routing.accuracy).toBeCloseTo((100 * (n - 2)) / n);
    expect(m.routing.noOpen).toBe(1);
    expect(m.routing.meanExtraOpens).toBeCloseTo(2 / n);
  });

  it("INVALID when B never compacted or spot checks were rejected", () => {
    const i = finished(full);
    i.state.generalist.invalid = "no compaction";
    i.state.generalist.compactions = 0;
    // B's answers were never produced: not a gap on top of the invalid arm.
    i.answers = i.answers.filter((a) => a.arm !== "B");
    i.tasks = i.tasks.filter((t) => t.arm !== "B");
    const m = computeMetrics(i);
    expect(m.validity.invalid).toEqual(["B: no compaction"]);
    expect(m.validity.incomplete).toEqual([]);
    expect(decide(m, "full").label).toBe("INVALID");

    const j = finished(full);
    j.spot = { confirmed: 8, rejected: 2, total: 10 };
    expect(computeMetrics(j).validity.invalid).toEqual([
      "R ground truth: 2 of 10 spot checks rejected",
    ]);
    const k = finished(full);
    (k.state.specialists.data as { coverage: number }).coverage = 0.95;
    expect(computeMetrics(k).validity.invalid).toEqual(["data: KB coverage 0.95"]);
    // F3: a handoff that cannot be used, and a generalist that did not read every KB file.
    const h = finished(full);
    Object.assign(h.state.specialists.data as object, {
      handoffWords: 0,
      handoffProblem: "is a hard link",
    });
    (h.state.specialists.reliability as { handoffWords: number }).handoffWords = 0;
    h.state.generalist.coverage = 0.98;
    const hm = computeMetrics(h);
    expect(hm.validity.invalid).toEqual([
      "reliability: HANDOFF.md is empty",
      "data: HANDOFF.md is a hard link",
      "generalist: KB coverage 0.98",
    ]);
    expect(hm.context.generalist.coverage).toBe(0.98);
    expect(renderReport(hm, decide(hm, "full"), MANIFEST).markdown).toMatch(
      /B compactions: 2 \(window 1 tokens, final context \? tokens, KB coverage 0\.98\)/,
    );
  });

  it("an unfinished or missing spot check makes INCOMPLETE (P14)", () => {
    const i = finished(pilot);
    i.spot = { confirmed: 3, rejected: 0, total: 4 };
    expect(computeMetrics(i).validity.incomplete).toEqual([
      "R ground truth: spot check not finished (3 of 4 entries ticked)",
    ]);
    i.spot = null;
    expect(computeMetrics(i).validity.incomplete).toEqual(["R ground truth: no spot-check sheet"]);
  });

  it("R truth: an override counts once judged, a failed or unanswered truth waits on a human (M1), an exclusion leaves every arm", () => {
    const i = finished(pilot);
    const [r1, r2] = pilot.questions.filter((q) => q.type === "R");
    Object.assign(i.rTruth[`specialist/${r1.id}`], { expected: null, error: "quote not found" });
    let m = computeMetrics(i);
    expect(m.validity.incomplete).toEqual([
      `R ground truth failed: specialist/${r1.id} (quote not found); set override or exclude in r-truth.json`,
    ]);
    // An override changes the expected answer: the old grades are stale until judged again.
    i.rTruth[`specialist/${r1.id}`].override = "fixed by hand";
    m = computeMetrics(i);
    expect(m.validity.incomplete).toContain(`ungraded: A r1 ${r1.id}`);
    for (const g of i.grades) {
      if (g.qid === r1.id && g.lineage === "specialist")
        g.expectedHash = expectedHash("fixed by hand");
    }
    expect(computeMetrics(i).validity.incomplete).toEqual([]);
    // The session never answered it: INCOMPLETE until a human overrides or excludes it (M1).
    Object.assign(i.rTruth[`generalist/${r2.id}`], { expected: null, error: null });
    m = computeMetrics(i);
    expect(m.validity.incomplete).toEqual([
      `R ground truth: generalist/${r2.id} is not answered in its transcript; set override or exclude in r-truth.json`,
    ]);
    // Excluded: r2 leaves every arm's R set, so all arms are scored on the same questions.
    i.rTruth[`generalist/${r2.id}`].exclude = true;
    m = computeMetrics(i);
    expect(m.validity.incomplete).toEqual([]);
    for (const arm of ["A0", "A", "B", "C", "D"] as const) expect(m.rates[arm].R?.n, arm).toBe(1);
    expect(m.validity.notes).toContain(`R ground truth: ${r2.id} excluded by hand (every arm)`);
    delete i.rTruth[`specialist/${r1.id}`];
    expect(computeMetrics(i).validity.incomplete).toEqual([
      `R ground truth missing: specialist/${r1.id}`,
    ]);
  });

  it("a grade judged against another attempt of the answer is stale (M9)", () => {
    const i = finished(pilot);
    const q = pilot.questions[0];
    (i.answers.find((a) => a.arm === "C" && a.qid === q.id) as AnswerRecord).attempt = "retried";
    expect(computeMetrics(i).validity.incomplete).toEqual([`ungraded: C r1 ${q.id}`]);
  });

  it("an arm with no rate for a type in scope makes INCOMPLETE (M2)", () => {
    const i = finished(full);
    for (const q of full.questions.filter((x) => x.type === "R")) {
      i.rTruth[`specialist/${q.id}`].exclude = true;
    }
    const m = computeMetrics(i);
    expect(m.rates.A.R).toBeUndefined();
    expect(m.validity.incomplete).toEqual(
      expect.arrayContaining(["no R rate for A", "no R rate for C"]),
    );
    expect(decide(m, "full").label).toBe("INCOMPLETE");
  });

  it("a spot-check sheet with another number of entries than was written makes INCOMPLETE (M6)", () => {
    const i = finished(pilot);
    i.state.spotCheck = { entries: 4 };
    i.spot = { confirmed: 3, rejected: 0, total: 3 };
    expect(computeMetrics(i).validity.incomplete).toEqual([
      "R ground truth: the spot-check sheet has 3 entries, not the 4 written",
    ]);
  });

  it("pilot: B that never compacted is a note, left out of the signal; handoff limits are noted", () => {
    const i = finished(pilot);
    i.state.generalist.invalid = "no compaction";
    i.state.generalist.compactions = 0;
    i.answers = i.answers.filter((a) => a.arm !== "B");
    i.tasks = i.tasks.filter((t) => t.arm !== "B");
    const m = computeMetrics(i);
    expect(m.validity.invalid).toEqual([]);
    expect(m.validity.incomplete).toEqual([]);
    expect(m.validity.notes).toEqual(
      expect.arrayContaining([
        "B: no compaction (pilot): B is left out of the signal; a full run would be INVALID",
      ]),
    );
    expect(m.rates.B).toEqual({});
    const v = decide(m, "pilot");
    expect(v.clauses.find((c) => c.name.startsWith("pass: A − best of"))?.name).toBe(
      "pass: A − best of C, D on R",
    );
    (i.state.specialists.performance as { handoffWords: number }).handoffWords = 3200;
    expect(computeMetrics(i).validity.notes).toContain(
      "performance: the handoff has 3200 words, over the 3,000 limit",
    );
  });

  it("notes cache writes the CLI did not split, and projects the full run from the pilot", () => {
    const i = finished(pilot);
    i.usage.push({
      ...i.usage[0],
      phase: "build",
      id: "performance",
      role: "specialist",
      attempt: undefined,
      usage: { input: 1, cacheRead: 0, cacheCreation: 500, output: 1, cacheCreation1h: 400 },
    });
    const m = computeMetrics(i);
    // Every answer and task entry (100 writes each, no split) plus the 100 the build left unsplit.
    const unsplit = 100 * (i.usage.length - 1) + 100;
    expect(m.cost.unsplitCacheWrites).toBe(unsplit);
    expect(m.validity.notes).toContain(
      `cost: ${unsplit} cache-write tokens had no TTL split from the CLI and are weighted 2 (as 1-hour writes)`,
    );
    expect(m.build.specialists.cacheCreation).toBe(500);
    const p = m.projection;
    expect(p).toBeDefined();
    // 8 questions → 48, with A and C twice; 2 tasks → 4.
    const perAnswer = weightedCost(USAGE);
    expect(p?.answers.A).toBeCloseTo(perAnswer * 48 * 2);
    expect(p?.answers.D).toBeCloseTo(perAnswer * 48);
    expect(p?.tasks.C).toBeCloseTo(perAnswer * 4 * 2);
    expect(p?.build.specialists).toBeCloseTo(weightedCost(i.usage.at(-1)?.usage ?? USAGE) * 4);
    expect(p?.usd).toBeCloseTo((p?.total ?? 0) * 4e-6);
    expect(computeMetrics(finished(full)).projection).toBeUndefined();
    // A and A0 price X at the pilot mean (X opens two windows): lower bounds, and so is the
    // generalist (linear per script).
    expect(p?.lowerBounds).toEqual(
      expect.arrayContaining(["A answers", "A0 answers", "generalist"]),
    );
  });

  it("projection: judging scales with questions and with the candidates each call holds (M5); a left-out arm is named", () => {
    const i = finished(pilot);
    i.usage.push({ ...i.usage[0], phase: "judge", id: "perf-K1", attempt: "j", usage: USAGE });
    i.state.generalist.invalid = "no compaction";
    i.answers = i.answers.filter((a) => a.arm !== "B");
    i.tasks = i.tasks.filter((t) => t.arm !== "B");
    const p = computeMetrics(i).projection;
    // 8 → 48 questions; 5 candidates per question (one per arm) → 7 (A and C twice).
    expect(p?.build.judge).toBeCloseTo(weightedCost(USAGE) * 6 * (7 / 5));
    expect(p?.answers.B).toBeUndefined();
    expect(p?.dropped).toEqual(["B"]);
    const md = renderReport(
      computeMetrics(i),
      decide(computeMetrics(i), "pilot"),
      MANIFEST,
    ).markdown;
    expect(md).toMatch(/\| A answers \| [\d,]+ \(lower bound\) \|/);
    expect(md).toContain("B: not measured (left out of the pilot); the total is a lower bound");
  });
});

const MANIFEST: RunManifest = {
  runId: "pilot-1",
  mode: "pilot",
  seed: DEFAULT_SEED,
  corpusDigest: "abc123",
  repoCommit: "fefc37c",
  claudeVersion: "9.9.9 (Claude Code)",
  model: "claude-opus-5-5",
  effort: "medium",
  limits: {},
  autoCompactWindow: 250_000,
  costWeights: DEFAULT_COST_WEIGHTS,
  startedAt: "2026-12-09T00:00:00Z",
  processes: [],
};

describe("the report", () => {
  it("the markdown lists every arm × type and each clause with its number", () => {
    const m = computeMetrics(
      finished(
        full,
        (arm) => (arm === "A" ? "match" : "partial"),
        (arm) => arm === "A",
      ),
    );
    const v = decide(m, "full");
    const { markdown, json } = renderReport(m, v, { ...MANIFEST, mode: "full", runId: "full-1" });
    expect(markdown).toContain("Verdict: PASS");
    for (const arm of ARMS) {
      const row = markdown.split("\n").find((line) => line.startsWith(`| ${arm} |`));
      expect(row, arm).toBeDefined();
    }
    const rateRow = markdown.split("\n").find((line) => line.startsWith("| A | 100.0"));
    expect(rateRow?.split("|").length).toBeGreaterThanOrEqual(6);
    for (const c of v.clauses) {
      const line = markdown.split("\n").find((l) => l.includes(c.name));
      expect(line, c.name).toContain(c.threshold);
      expect(line).toContain(c.value.toFixed(1));
    }
    expect(markdown).toContain("platform.claude.com/docs/en/about-claude/pricing, 2026-12-09");
    expect(markdown).toMatch(/cache write 1h 2\b/);
    expect(markdown).toMatch(/cache read 0\.05/);
    expect(json).toMatchObject({ verdict: v, manifest: { runId: "full-1" } });
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });

  it("the pilot report gives a signal, not a verdict, and the projected full-run cost", () => {
    const m = computeMetrics(
      finished(
        pilot,
        (arm) => (arm === "A" ? "match" : "partial"),
        (arm) => arm === "A",
      ),
    );
    const v = decide(m, "pilot");
    const { markdown } = renderReport(m, v, MANIFEST);
    // The label is said once (m4): never "Pilot signal: PILOT SIGNAL: …".
    expect(markdown).toContain("**PILOT SIGNAL: PASS** (a signal, not a verdict");
    expect(markdown).not.toMatch(/signal: PILOT SIGNAL/i);
    expect(markdown).not.toContain("Verdict:");
    // A pilot with no signal yet still says it is a pilot's.
    const none = renderReport(m, { label: "INCOMPLETE", clauses: [] }, MANIFEST).markdown;
    expect(none).toContain("**Pilot signal: INCOMPLETE**");
    expect(markdown).toContain("Projected full-run cost");
    expect(markdown).toContain("B compactions: 2");
  });
});

describe("the report CLI", () => {
  it("writes report.md, report.json and per-arm answers with judge reasons to the results dir, and prints the verdict line", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-report-")));
    try {
      const l = runLayout("pilot-1", {
        realHome: join(tmp, "home"),
        base: join(tmp, "base"),
        repoRoot: join(tmp, "repo"),
      });
      ensureResultsDir(l);
      const i = finished(
        pilot,
        (arm) => (arm === "A" ? "match" : "partial"),
        (arm) => arm === "A",
      );
      const manifest = { ...MANIFEST, corpusDigest: corpusDigest(corpus) };
      writeFileSync(l.files.manifest, JSON.stringify(manifest));
      writeFileSync(l.files.state, JSON.stringify(i.state));
      writeFileSync(l.files.rTruth, JSON.stringify(i.rTruth));
      for (const a of i.answers) appendJsonl(l.files.answers, a);
      for (const g of i.grades) appendJsonl(l.files.grades, g);
      for (const t of i.tasks) appendJsonl(l.files.tasks, t);
      for (const e of i.usage) appendJsonl(l.files.usage, e);
      const tick = "- [x] confirmed\n- [ ] rejected: \n";
      writeFileSync(
        l.files.spotcheck,
        ["perf-R1", "perf-R2"].map((q, n) => `## ${n + 1}. ${q} (specialist)\n${tick}`).join("\n"),
      );
      const out: string[] = [];
      const err: string[] = [];
      const io = {
        layout: l,
        corpus,
        out: (x: string) => out.push(x),
        err: (x: string) => err.push(x),
      };
      expect(runReportCli(["--run-id", "pilot-1"], io)).toBe(0);
      expect(err).toEqual([]);
      // The spot sheet has 2 of the 4 truths: P14 counts its own entries, and both are ticked.
      expect(out).toEqual(["PILOT SIGNAL: PASS"]);
      const md = readFileSync(l.files.reportMd, "utf8");
      expect(md).toContain("**PILOT SIGNAL: PASS**");
      expect(md).not.toMatch(/signal: PILOT SIGNAL/i);
      expect(statSync(l.files.reportMd).mode & 0o777).toBe(0o600);
      const json = JSON.parse(readFileSync(l.files.reportJson, "utf8"));
      expect(json.verdict.label).toBe("PILOT SIGNAL: PASS");
      expect(json.metrics.weights.cacheRead).toBe(0.05);
      const perArm = readFileSync(join(l.results, "per-arm", "C.md"), "utf8");
      expect(perArm).toContain(`## ${pilot.questions[0].id} r1 (K): partial`);
      expect(perArm).toContain("Judge: r");
      expect(perArm).toContain(`Question: ${pilot.questions[0].question}`);

      // Other weights from a file: a config value, recorded in the report.
      const weights = join(tmp, "weights.json");
      writeFileSync(weights, JSON.stringify({ cacheRead: 0.1 }));
      expect(runReportCli(["--run-id", "pilot-1", "--cost-weights", weights], io)).toBe(0);
      expect(JSON.parse(readFileSync(l.files.reportJson, "utf8")).metrics.weights).toMatchObject({
        cacheRead: 0.1,
        output: 5,
      });
      writeFileSync(weights, JSON.stringify({ cacheRead: "cheap" }));
      expect(runReportCli(["--run-id", "pilot-1", "--cost-weights", weights], io)).toBe(1);

      expect(runReportCli(["--run-id", "Bad Id"], io)).toBe(2);
      expect(runReportCli([], io)).toBe(2);
      expect(runReportCli(["--run-id", "pilot-1", "--extra"], io)).toBe(2);
      rmSync(l.files.manifest);
      expect(runReportCli(["--run-id", "pilot-1"], io)).toBe(1);
      expect(err.at(-1)).toMatch(/no manifest/);
      // A corpus that moved since the run is refused.
      writeFileSync(l.files.manifest, JSON.stringify({ ...manifest, corpusDigest: "moved" }));
      expect(runReportCli(["--run-id", "pilot-1"], io)).toBe(1);
      expect(err.at(-1)).toMatch(/corpus/);
      expect(existsSync(join(l.results, "per-arm"))).toBe(true);
      mkdirSync(join(tmp, "unused"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
