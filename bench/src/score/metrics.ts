import {
  ARMS,
  type Arm,
  type QType,
  type Question,
  SPECIALISTS,
  type Specialist,
} from "../core/types";
import {
  type CostWeights,
  DEFAULT_COST_WEIGHTS,
  type MeterEntry,
  sumUsage,
  type Usage,
  unsplitCacheWrites,
  weightedCost,
} from "../harness/meter";
import type { Mode, Scope } from "../run/scope";
import type { AnswerRecord, GradeRecord, RTruth, RunState, TaskRecord } from "../run/state";
import { currentGrade, excludedR, type Resolution, resolveExpected } from "./expected";

// The mechanical scoring of a run (Task 18): match rates per arm and type, task pass rates,
// routing, cost and time per answer, build cost, errors, and the validity lists that decide
// whether a verdict may be given at all (Review Focus 4 and 5, rulings P13, P14, P16).

export const QTYPES: QType[] = ["K", "T", "R", "X"];

/** The design's handoff limit (3,000 words); a handoff over it is noted (an empty one is invalid). */
const HANDOFF_MAX_WORDS = 3000;

export type RateCell = { perRep: number[]; rate: number; n: number; ungraded: number };
export type TaskCell = { perRep: number[]; rate: number; n: number };
/** Mean tokens and weighted cost per answer (or task), and its wall seconds. */
export type CostCell = {
  n: number;
  tokens: Usage;
  cost: number;
  secondsMean: number;
  secondsMedian: number;
};

export const BUILD_KEYS = [
  "specialists",
  "handoffs",
  "register",
  "generalist",
  "extract",
  "judge",
  "overhead",
] as const;
export type BuildKey = (typeof BUILD_KEYS)[number];

/** The pilot's measured cost scaled to the full run, in weighted tokens (and US dollars). */
export type Projection = {
  build: Record<BuildKey, number>;
  answers: Partial<Record<Arm, number>>;
  tasks: Partial<Record<Arm, number>>;
  total: number;
  usd: number;
  /** Rows priced from less than the full run needs (`A answers`, `generalist`): lower bounds. */
  lowerBounds: string[];
  /** Arms the pilot measured nothing for (a B that never compacted): the total omits them. */
  dropped: Arm[];
  notes: string[];
};

export type Metrics = {
  mode: Mode;
  weights: CostWeights;
  rates: Record<Arm, Partial<Record<QType, RateCell>>>;
  tasks: Partial<Record<Arm, TaskCell>>;
  routing: {
    n: number;
    correct: number;
    accuracy: number;
    meanExtraOpens: number;
    noOpen: number;
  };
  perAnswer: Record<Arm, Partial<Record<QType, CostCell>>>;
  /**
   * Arm A's opens and answers by cache temperature (F4): an open (an incarnation's fork, metered
   * under the answer's attempt) is warm when it read more of its window from the cache than it
   * wrote there, else cold; an answer is cold when any open was, warm when all were, `none` with
   * no open. A0 answers right before A, so A's opens start warm; a pause past the cache lifetime
   * makes the next ones cold. Mean weighted cost per open and per answer.
   */
  aOpens: {
    opens: Record<"cold" | "warm", { n: number; cost: number }>;
    answers: Record<"cold" | "warm" | "none", { n: number; cost: number }>;
  };
  perTask: Partial<Record<Arm, CostCell>>;
  /** Token totals by build and scoring phase; `overhead` is the preflight, calibration and smoke. */
  build: Record<BuildKey, Usage>;
  buildCost: Record<BuildKey, number>;
  /** What the build left: context sizes, coverage, handoffs, B's compactions. */
  context: {
    specialists: Partial<
      Record<
        Specialist,
        { contextTokens?: number; coverage?: number; handoffWords?: number; catchUp: boolean }
      >
    >;
    generalist: {
      compactions?: number;
      window?: number;
      contextTokens?: number;
      coverage?: number;
    };
  };
  /** Per arm: errors by kind (`turn cap`, `context full`, `timeout`, `failed`, …). */
  errors: Record<Arm, Record<string, number>>;
  /** Per arm: every error message, one line each. */
  errorMessages: Record<Arm, string[]>;
  cost: { weightedTotal: number; unsplitCacheWrites: number; cliCostUsd: number };
  validity: { incomplete: string[]; invalid: string[]; notes: string[] };
  /** Pilot only: the projected cost of the full run. */
  projection?: Projection;
};

export type MetricsInput = {
  scope: Scope;
  answers: AnswerRecord[];
  grades: GradeRecord[];
  tasks: TaskRecord[];
  usage: MeterEntry[];
  state: RunState;
  spot: { confirmed: number; rejected: number; total: number } | null;
  /** `r-truth.json`, keyed `<lineage>/<qid>`. */
  rTruth: Record<string, RTruth>;
  weights?: CostWeights;
  /** The full run's scope: a pilot's cost is projected onto it. */
  fullScope?: Pick<Scope, "specialists" | "questions" | "tasks" | "reps">;
};

const key = (arm: string, rep: number, id: string) => `${arm}/${rep}/${id}`;
const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The last record per key (P16: a rerun's record wins). */
function lastBy<T>(records: T[], k: (r: T) => string): Map<string, T> {
  const out = new Map<string, T>();
  for (const r of records) out.set(k(r), r);
  return out;
}

/** `us` divided by `n`, field by field. */
function divide(u: Usage, n: number): Usage {
  const out: Usage = {
    input: u.input / n,
    cacheRead: u.cacheRead / n,
    cacheCreation: u.cacheCreation / n,
    output: u.output / n,
  };
  if (u.cacheCreation5m !== undefined) out.cacheCreation5m = u.cacheCreation5m / n;
  if (u.cacheCreation1h !== undefined) out.cacheCreation1h = u.cacheCreation1h / n;
  return out;
}

/** Which build bucket a usage entry outside answers and tasks belongs to, if any. */
function buildKey(e: MeterEntry): BuildKey | undefined {
  switch (e.phase) {
    case "build":
      if (e.id === "generalist") return "generalist";
      return e.role === "handoff" ? "handoffs" : "specialists";
    case "register":
      return "register";
    case "extract":
      return "extract";
    case "judge":
      return "judge";
    case "preflight":
    case "calibrate":
    case "smoke":
      return "overhead";
    default:
      return undefined;
  }
}

/**
 * Every metric of a run, from its records (Task 18):
 * - rates: per arm and type, the match share of the scope's questions in each rep (only `match`
 *   passes; an errored answer is the judge step's `miss`), and their mean. An R question is
 *   judged against its lineage's truth; one whose session never answered it is left out (noted).
 * - tasks: the pass share per rep and its mean. routing: arm A's answers whose opened windows
 *   hold every specialist the question needs.
 * - perAnswer / perTask: mean tokens and weighted cost per unit, summed over the usage entries of
 *   the unit's own attempt (so A's include its incarnations; the smoke check and paused tries are
 *   never counted), and wall seconds.
 * - validity: `invalid` (B never compacted in a full run, a KB read short of 1 after the catch-up
 *   by a specialist or the generalist, a handoff missing, empty or a link, a rejected spot check),
 *   `incomplete` (a missing answer or task record, an ungraded answer,
 *   missing or failed R truth, an unfinished spot check), and notes.
 * An arm B that never compacted gave no answers by design: its gaps are not counted, and in a
 * pilot it is left out of the signal with a note.
 */
export function computeMetrics(i: MetricsInput): Metrics {
  const { scope, state } = i;
  const w = i.weights ?? DEFAULT_COST_WEIGHTS;
  const incomplete = new Set<string>();
  const invalid: string[] = [];
  const notes: string[] = [];
  const answers = lastBy(i.answers, (a) => key(a.arm, a.rep, a.qid));
  const grades = lastBy(i.grades, (g) => key(g.arm, g.rep, g.qid));
  const taskRecords = lastBy(i.tasks, (t) => key(t.arm, t.rep, t.taskId));
  const bInvalid = state.generalist.invalid;
  const skipB = (arm: Arm) => arm === "B" && bInvalid !== undefined;

  // Validity of the build and of B.
  if (bInvalid !== undefined) {
    if (scope.mode === "full") invalid.push(`B: ${bInvalid}`);
    else
      notes.push(
        `B: ${bInvalid} (pilot): B is left out of the signal; a full run would be INVALID`,
      );
  }
  for (const s of scope.specialists) {
    const st = state.specialists[s];
    if (st?.coverage === undefined) {
      incomplete.add(`${s}: not built`);
      continue;
    }
    if (st.coverage < 1) invalid.push(`${s}: KB coverage ${st.coverage.toFixed(2)}`);
    // F3: C reads the handoffs, so one that is missing, empty or a link leaves C a broken arm.
    if (st.handoffProblem !== undefined || st.handoffWords === 0) {
      invalid.push(`${s}: HANDOFF.md ${st.handoffProblem ?? "is empty"}`);
    }
    if ((st.handoffWords ?? 0) > HANDOFF_MAX_WORDS) {
      notes.push(`${s}: the handoff has ${st.handoffWords} words, over the 3,000 limit`);
    }
    if (st.catchUp) notes.push(`${s}: needed the catch-up prompt`);
    for (const line of st.stopped ?? []) notes.push(`${s}: ${line}`);
  }
  const gCoverage = state.generalist.coverage;
  if (gCoverage !== undefined && gCoverage < 1) {
    invalid.push(`generalist: KB coverage ${gCoverage.toFixed(2)}`);
  }
  for (const line of state.generalist.stopped ?? []) notes.push(`generalist: ${line}`);

  // Match rates. Each answer is judged against `resolveExpected`'s answer; an R question a human
  // excluded leaves every arm (M1), so all arms are scored on the same R set.
  const truthProblem = (r: Resolution): string | undefined => {
    if (r.status === "missing") return `R ground truth missing: ${r.key}`;
    if (r.status === "failed") {
      return `R ground truth failed: ${r.key} (${r.why}); set override or exclude in r-truth.json`;
    }
    if (r.status === "unanswered") {
      return `R ground truth: ${r.key} is not answered in its transcript; set override or exclude in r-truth.json`;
    }
    return undefined;
  };
  for (const q of scope.questions) {
    if (q.type === "R" && excludedR(q.id, i.rTruth)) {
      notes.push(`R ground truth: ${q.id} excluded by hand (every arm)`);
    }
  }
  const rates = Object.fromEntries(ARMS.map((a) => [a, {}])) as Metrics["rates"];
  for (const arm of scope.questionArms) {
    if (skipB(arm)) continue;
    for (const t of QTYPES) {
      const counted = scope.questions.filter(
        (q) => q.type === t && !(t === "R" && excludedR(q.id, i.rTruth)),
      );
      if (counted.length === 0) continue;
      const perRep: number[] = [];
      let ungraded = 0;
      for (let rep = 1; rep <= scope.reps[arm]; rep++) {
        let matches = 0;
        for (const q of counted) {
          const r = resolveExpected(q, arm, i.rTruth);
          const problem = truthProblem(r);
          if (problem) {
            incomplete.add(problem);
            continue;
          }
          const k = key(arm, rep, q.id);
          const a = answers.get(k);
          if (!a) {
            incomplete.add(`missing answer: ${arm} r${rep} ${q.id}`);
            continue;
          }
          const g = grades.get(k);
          // Ungraded: none, null, or judged against another expected answer or attempt (I2, M9).
          if (!currentGrade(g, r, a.attempt)) {
            ungraded += 1;
            incomplete.add(`ungraded: ${arm} r${rep} ${q.id}`);
            continue;
          }
          if (g.grade === "match") matches += 1;
        }
        perRep.push((100 * matches) / counted.length);
      }
      rates[arm][t] = { perRep, rate: mean(perRep), n: counted.length, ungraded };
    }
  }

  // Task pass rates.
  const tasks: Metrics["tasks"] = {};
  for (const arm of scope.taskArms) {
    if (skipB(arm) || scope.tasks.length === 0) continue;
    const perRep: number[] = [];
    for (let rep = 1; rep <= scope.reps[arm]; rep++) {
      let passed = 0;
      for (const t of scope.tasks) {
        const r = taskRecords.get(key(arm, rep, t.id));
        if (!r) incomplete.add(`missing task: ${arm} r${rep} ${t.id}`);
        else if (r.grade === null) incomplete.add(`ungraded task: ${arm} r${rep} ${t.id}`);
        else if (r.grade.pass) passed += 1;
      }
      perRep.push((100 * passed) / scope.tasks.length);
    }
    tasks[arm] = { perRep, rate: mean(perRep), n: scope.tasks.length };
  }

  // M2: every arm in scope has a rate for every type in scope, and a task rate.
  for (const arm of scope.questionArms) {
    if (skipB(arm)) continue;
    for (const t of QTYPES) {
      if (scope.questions.some((q) => q.type === t) && !rates[arm][t]) {
        incomplete.add(`no ${t} rate for ${arm}`);
      }
    }
  }
  for (const arm of scope.taskArms) {
    if (!skipB(arm) && !tasks[arm]) incomplete.add(`no task rate for ${arm}`);
  }

  // Routing: arm A's question answers.
  const inScope = new Map(scope.questions.map((q) => [q.id, q]));
  const routed = [...answers.values()].filter((a) => a.arm === "A" && inScope.has(a.qid));
  let correct = 0;
  let extra = 0;
  let noOpen = 0;
  for (const a of routed) {
    const need = (inScope.get(a.qid) as Question).specialists;
    const opened = a.opened ?? [];
    if (need.every((s) => opened.includes(s))) correct += 1;
    extra += opened.filter((s) => !need.includes(s)).length;
    if (opened.length === 0) noOpen += 1;
  }
  const routing = {
    n: routed.length,
    correct,
    accuracy: routed.length === 0 ? 0 : (100 * correct) / routed.length,
    meanExtraOpens: routed.length === 0 ? 0 : extra / routed.length,
    noOpen,
  };

  // Cost and time per unit: the usage entries of the unit's own attempt.
  const byAttempt = new Map<string, MeterEntry[]>();
  for (const e of i.usage) {
    if ((e.phase !== "answer" && e.phase !== "task") || e.attempt === undefined) continue;
    const k = `${e.phase}/${key(e.arm ?? "", e.rep ?? 0, e.id ?? "")}/${e.attempt}`;
    byAttempt.set(k, [...(byAttempt.get(k) ?? []), e]);
  }
  const cell = (
    units: Array<{
      phase: "answer" | "task";
      arm: Arm;
      rep: number;
      id: string;
      attempt: string;
      durationMs: number;
    }>,
  ): CostCell => {
    const entries = units.map(
      (u) => byAttempt.get(`${u.phase}/${key(u.arm, u.rep, u.id)}/${u.attempt}`) ?? [],
    );
    const n = units.length;
    return {
      n,
      tokens: divide(sumUsage(entries.flat().map((e) => e.usage)), n),
      cost: mean(entries.map((es) => es.reduce((c, e) => c + weightedCost(e.usage, w), 0))),
      secondsMean: mean(units.map((u) => u.durationMs / 1000)),
      secondsMedian: median(units.map((u) => u.durationMs / 1000)),
    };
  };
  const perAnswer = Object.fromEntries(ARMS.map((a) => [a, {}])) as Metrics["perAnswer"];
  const scopedAnswers = [...answers.values()].filter((a) => inScope.has(a.qid));
  for (const arm of ARMS) {
    for (const t of QTYPES) {
      const units = scopedAnswers
        .filter((a) => a.arm === arm && inScope.get(a.qid)?.type === t)
        .map((a) => ({
          phase: "answer" as const,
          arm,
          rep: a.rep,
          id: a.qid,
          attempt: a.attempt,
          durationMs: a.durationMs,
        }));
      if (units.length > 0) perAnswer[arm][t] = cell(units);
    }
  }
  // F4: A's opens and answers, cold or warm.
  const aOpens: Metrics["aOpens"] = {
    opens: { cold: { n: 0, cost: 0 }, warm: { n: 0, cost: 0 } },
    answers: { cold: { n: 0, cost: 0 }, warm: { n: 0, cost: 0 }, none: { n: 0, cost: 0 } },
  };
  const tally = (cell: { n: number; cost: number }, cost: number) => {
    cell.cost = (cell.cost * cell.n + cost) / (cell.n + 1);
    cell.n += 1;
  };
  for (const a of scopedAnswers.filter((x) => x.arm === "A")) {
    const entries = byAttempt.get(`answer/${key("A", a.rep, a.qid)}/${a.attempt}`) ?? [];
    const temps = entries
      .filter((e) => e.method === "fork")
      .map((e) => {
        const temp = e.usage.cacheRead >= e.usage.cacheCreation ? "warm" : "cold";
        tally(aOpens.opens[temp], weightedCost(e.usage, w));
        return temp;
      });
    const answer = temps.length === 0 ? "none" : temps.includes("cold") ? "cold" : "warm";
    tally(
      aOpens.answers[answer],
      entries.reduce((c, e) => c + weightedCost(e.usage, w), 0),
    );
  }

  const perTask: Metrics["perTask"] = {};
  const taskIds = new Set(scope.tasks.map((t) => t.id));
  for (const arm of ARMS) {
    const units = [...taskRecords.values()]
      .filter((r) => r.arm === arm && taskIds.has(r.taskId))
      .map((r) => ({
        phase: "task" as const,
        arm,
        rep: r.rep,
        id: r.taskId,
        attempt: r.attempt,
        durationMs: r.durationMs,
      }));
    if (units.length > 0) perTask[arm] = cell(units);
  }

  // Build and scoring cost.
  const buckets = Object.fromEntries(BUILD_KEYS.map((k) => [k, [] as Usage[]])) as Record<
    BuildKey,
    Usage[]
  >;
  for (const e of i.usage) {
    const k = buildKey(e);
    if (k) buckets[k].push(e.usage);
  }
  const build = Object.fromEntries(BUILD_KEYS.map((k) => [k, sumUsage(buckets[k])])) as Record<
    BuildKey,
    Usage
  >;
  const buildCost = Object.fromEntries(
    BUILD_KEYS.map((k) => [k, buckets[k].reduce((c, u) => c + weightedCost(u, w), 0)]),
  ) as Record<BuildKey, number>;

  // Errors per arm, from answers and tasks.
  const errors = Object.fromEntries(ARMS.map((a) => [a, {}])) as Metrics["errors"];
  const errorMessages = Object.fromEntries(
    ARMS.map((a) => [a, [] as string[]]),
  ) as Metrics["errorMessages"];
  const failures: Array<{ arm: Arm; what: string; kind: string; message: string }> = [];
  for (const a of scopedAnswers) {
    if (a.error === null) continue;
    failures.push({
      arm: a.arm,
      what: `r${a.rep} ${a.qid}`,
      kind: a.reason ?? a.errorKind ?? "failed",
      message: a.error,
    });
  }
  for (const r of taskRecords.values()) {
    if (!taskIds.has(r.taskId)) continue;
    if (r.tampered)
      failures.push({
        arm: r.arm,
        what: `r${r.rep} ${r.taskId}`,
        kind: "tampered",
        message: r.tampered,
      });
    if (r.error !== null) {
      failures.push({
        arm: r.arm,
        what: `r${r.rep} ${r.taskId}`,
        kind: r.reason ?? r.errorKind ?? "failed",
        message: r.error,
      });
    }
  }
  for (const f of failures) {
    errors[f.arm][f.kind] = (errors[f.arm][f.kind] ?? 0) + 1;
    errorMessages[f.arm].push(
      `${f.what}: ${f.kind}: ${f.message.replace(/\s+/g, " ").trim().slice(0, 200)}`,
    );
  }
  const leftovers = routed.reduce((n, a) => n + (a.leftovers ?? 0), 0);
  if (leftovers > 0)
    notes.push(`A: its coordinators left ${leftovers} copies open (released by the runner)`);

  // The run's whole cost, and the assumption about unsplit cache writes.
  const unsplit = i.usage.reduce((n, e) => n + unsplitCacheWrites(e.usage), 0);
  if (unsplit > 0) {
    notes.push(
      `cost: ${unsplit} cache-write tokens had no TTL split from the CLI and are weighted ${w.cacheWriteUnsplit} (as 1-hour writes)`,
    );
  }
  const cost = {
    weightedTotal: i.usage.reduce((c, e) => c + weightedCost(e.usage, w), 0),
    unsplitCacheWrites: unsplit,
    cliCostUsd: i.usage.reduce((c, e) => c + (e.cliCostUsd ?? 0), 0),
  };

  // The spot check (P14): unfinished is incomplete; any rejection is invalid.
  if (i.spot === null) incomplete.add("R ground truth: no spot-check sheet");
  else {
    if (i.spot.rejected > 0) {
      invalid.push(`R ground truth: ${i.spot.rejected} of ${i.spot.total} spot checks rejected`);
    }
    if (state.spotCheck && i.spot.total !== state.spotCheck.entries) {
      incomplete.add(
        `R ground truth: the spot-check sheet has ${i.spot.total} entries, not the ${state.spotCheck.entries} written`,
      );
    }
    const ticked = i.spot.confirmed + i.spot.rejected;
    if (ticked < i.spot.total) {
      incomplete.add(
        `R ground truth: spot check not finished (${ticked} of ${i.spot.total} entries ticked)`,
      );
    }
  }

  const context: Metrics["context"] = {
    specialists: Object.fromEntries(
      SPECIALISTS.filter((s) => state.specialists[s]).map((s) => {
        const st = state.specialists[s] as NonNullable<RunState["specialists"][Specialist]>;
        return [
          s,
          {
            contextTokens: st.contextTokens,
            coverage: st.coverage,
            handoffWords: st.handoffWords,
            catchUp: st.catchUp,
          },
        ];
      }),
    ),
    generalist: {
      compactions: state.generalist.compactions,
      window: state.generalist.window,
      contextTokens: state.generalist.contextTokens,
      coverage: state.generalist.coverage,
    },
  };

  const metrics: Metrics = {
    mode: scope.mode,
    weights: w,
    rates,
    tasks,
    routing,
    perAnswer,
    aOpens,
    perTask,
    build,
    buildCost,
    context,
    errors,
    errorMessages,
    cost,
    validity: { incomplete: [...incomplete], invalid, notes },
  };
  if (scope.mode === "pilot" && i.fullScope) {
    metrics.projection = project(metrics, scope, i.fullScope);
  }
  return metrics;
}

/**
 * The pilot's cost scaled to the full run: build and extraction per specialist; judging per
 * question and per candidate a call holds (the full run's reps: A and C twice, M5); each arm's
 * mean cost per answer and per task times the full run's count and reps; the preflight,
 * calibration and smoke check as measured. A and A0 price X (two windows) at the pilot's mean and
 * the generalist grows linearly: lower bounds, named in `lowerBounds`; an arm the pilot measured
 * nothing for is named in `dropped`.
 */
/** Candidates one judge call holds per question: one per arm and rep. */
const candidates = (scope: Pick<Scope, "reps"> & { questionArms?: Arm[] }) =>
  (scope.questionArms ?? [...ARMS]).reduce((n, arm) => n + scope.reps[arm], 0);

function project(
  m: Metrics,
  pilot: Scope,
  full: Pick<Scope, "specialists" | "questions" | "tasks" | "reps">,
): Projection {
  const specialists = full.specialists.length / Math.max(1, pilot.specialists.length);
  const questions = full.questions.length / Math.max(1, pilot.questions.length);
  const build: Record<BuildKey, number> = {
    specialists: m.buildCost.specialists * specialists,
    handoffs: m.buildCost.handoffs * specialists,
    register: m.buildCost.register * specialists,
    generalist: m.buildCost.generalist * specialists,
    extract: m.buildCost.extract * specialists,
    judge: (m.buildCost.judge * questions * candidates(full)) / Math.max(1, candidates(pilot)),
    overhead: m.buildCost.overhead,
  };
  const answers: Projection["answers"] = {};
  const tasks: Projection["tasks"] = {};
  const dropped: Arm[] = pilot.questionArms.filter(
    (arm) => Object.values(m.perAnswer[arm]).reduce((c, x) => c + x.n, 0) === 0,
  );
  for (const arm of ARMS) {
    const cells = Object.values(m.perAnswer[arm]);
    const n = cells.reduce((c, x) => c + x.n, 0);
    if (n > 0) {
      const perAnswer = cells.reduce((c, x) => c + x.cost * x.n, 0) / n;
      answers[arm] = perAnswer * full.questions.length * full.reps[arm];
    }
    const t = m.perTask[arm];
    if (t && t.n > 0) tasks[arm] = t.cost * full.tasks.length * full.reps[arm];
  }
  const sum = (o: Partial<Record<string, number>>) =>
    Object.values(o).reduce((a: number, b) => a + (b ?? 0), 0);
  const total = sum(build) + sum(answers) + sum(tasks);
  return {
    build,
    answers,
    tasks,
    total,
    usd: (total * m.weights.inputUsdPerMTok) / 1e6,
    lowerBounds: [
      ...(["A", "A0"] as const)
        .filter((arm) => answers[arm] !== undefined)
        .map((arm) => `${arm} answers`),
      "generalist",
    ],
    dropped,
    notes: [
      "The generalist is scaled linearly per script; its context grows with each script, so its share is a lower bound.",
      "The pilot has no X questions: every arm's answers are priced at its mean over the pilot's types.",
      "Weighted tokens: input = 1. US dollars are API-equivalent at the weights' input price; the subscription bills otherwise.",
    ],
  };
}
