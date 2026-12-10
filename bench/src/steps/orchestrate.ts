import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARMS, type Arm, DEFAULT_SEED } from "../core/types";
import { runPreflight } from "../harness/preflight";
import { checkRunId } from "../run/layout";
import { readManifest } from "../run/manifest";
import { type Mode, scopeFor, TASK_ARMS, type TaskArm } from "../run/scope";
import { STEPS, type StepName } from "../run/state";
import { writeReport } from "../score/report";
import { answerA0, answerB, answerC, answerD } from "./answer";
import {
  buildGeneralist,
  buildSpecialists,
  checkGeneralistBuild,
  checkSpecialistBuild,
} from "./build";
import { ArmInvalidError, PausedError, type StepContext } from "./context";
import { answerA, smokeCoordinator } from "./coordinator";
import { extractComplete, extractRTruth, writeSpotCheck } from "./extract";
import { calibrateJudge, judgeAll, judgeFinished } from "./judge";
import { registerWindows } from "./register";
import { gradeTask, runTasks } from "./tasks";

// The live run's step sequence (Task 19): every step in `STEPS` order, each skipped once done,
// a pause saving the state so the same command resumes.

/**
 * A step context with the live session's mid-run guard check (the preflight runs it) and this
 * process's CLI version (`claude --version`): a preflight passed on another version runs again
 * (m5). Without a version, no such check (tests of other steps).
 */
export type RunContext = StepContext & { guardCheck: () => string[]; claudeVersion?: string };

/**
 * The work behind each step. `extract`, `judge` and `report` say whether their work is finished:
 * a step is marked done only then (a failed truth keeps `extract` open, an answer without a
 * current grade `judge`, an INCOMPLETE report `report`).
 */
export type StepFns = {
  preflight(ctx: RunContext): Promise<void>;
  calibrate(ctx: RunContext): Promise<void>;
  build(ctx: RunContext): Promise<void>;
  register(ctx: RunContext): Promise<void>;
  smoke(ctx: RunContext): Promise<void>;
  answer: Record<Arm, (ctx: RunContext, rep: number) => Promise<void>>;
  tasks: Record<TaskArm, (ctx: RunContext, rep: number) => Promise<void>>;
  extract(ctx: RunContext): Promise<boolean>;
  judge(ctx: RunContext): Promise<boolean>;
  report(ctx: RunContext): Promise<boolean>;
};

/** The order arms answer in each rep (ruling: A0, A, B, C, D); tasks the same without A0. */
const ANSWER_ORDER: Arm[] = ["A0", "A", "B", "C", "D"];

/**
 * The real steps:
 * - preflight: `runPreflight` with the live guard, the temp dirs scanned for answer-key copies
 *   (the system temp dir and /var/tmp: F1c), the reference graded by `gradeTask` in the real wrap,
 *   the turn-cap record saved beside the results; its report lines in `preflight.txt`. Any
 *   failure throws and stops the run (P4).
 * - build: the specialists, then the generalist; a build no verdict could rest on (KB coverage
 *   below 1, a handoff missing, empty or a link) stops the run (F3). extract: the R truth, then
 *   the spot-check sheet.
 * - judge: done when no answer is left ungraded. report: done unless INCOMPLETE.
 */
export function defaultStepFns(): StepFns {
  const task = (arm: TaskArm) => (ctx: RunContext, rep: number) => runTasks(ctx, arm, rep);
  return {
    async preflight(ctx) {
      const l = ctx.layout;
      const fixture = join(ctx.corpus.dir, "fixture");
      const lines = await runPreflight({
        layout: l,
        scope: ctx.scope,
        fixture,
        rt: ctx.rt,
        guardCheck: ctx.guardCheck,
        hiddenPaths: [...new Set(ctx.corpus.tasks.flatMap((t) => [...t.hidden.keys()]))],
        tmpRoots: [l.sysTmp, "/var/tmp"],
        gradeReference: (ws, t) =>
          gradeTask(ws, t, ctx.scope.taskScope[t.id] ?? [], {
            fixture,
            dir: join(l.root, "preflight", "grade-copy"),
            realHome: l.realHome,
          }),
        attempt: randomUUID(),
        turnCapTo: join(l.results, "preflight-turn-cap.json"),
      });
      writeFileSync(join(l.results, "preflight.txt"), `${lines.join("\n")}\n`, { mode: 0o600 });
      for (const line of lines) ctx.log(line);
    },
    calibrate: (ctx) => calibrateJudge(ctx),
    async build(ctx) {
      // F3: a specialist or a generalist no verdict could rest on stops the run at once.
      await buildSpecialists(ctx, (s) => checkSpecialistBuild(ctx, s));
      await buildGeneralist(ctx);
      checkGeneralistBuild(ctx);
    },
    register: (ctx) => registerWindows(ctx),
    smoke: (ctx) => smokeCoordinator(ctx),
    answer: { A0: answerA0, A: answerA, B: answerB, C: answerC, D: answerD },
    tasks: { A: task("A"), B: task("B"), C: task("C"), D: task("D") },
    async extract(ctx) {
      await extractRTruth(ctx);
      // The sheet is written once every truth is settled, so it samples the final set.
      if (!extractComplete(ctx)) {
        ctx.log("extract: some R truths failed; rerun to retry them, or override them by hand");
        return false;
      }
      writeSpotCheck(ctx);
      return true;
    },
    async judge(ctx) {
      await judgeAll(ctx);
      const finished = judgeFinished(ctx);
      if (!finished) {
        ctx.log(
          "judge: some answers have no current grade (a judge failure, or an R truth waiting on a rerun or a human); rerun to finish",
        );
      }
      return finished;
    },
    async report(ctx) {
      const l = ctx.layout;
      const v = writeReport(l, {
        scope: ctx.scope,
        fullScope: scopeFor("full", ctx.corpus),
        weights: readManifest(l.files.manifest)?.costWeights,
      });
      ctx.log(`report: ${v.label} (${l.files.reportMd})`);
      return v.label !== "INCOMPLETE";
    },
  };
}

/** Runs `run` for each arm in `order` ∩ `arms` ∩ `scoped`, rep by rep; true when every scoped arm ran. */
async function byArm(
  ctx: RunContext,
  order: Arm[],
  scoped: Arm[],
  arms: Arm[],
  run: (arm: Arm, rep: number) => Promise<void>,
): Promise<boolean> {
  const chosen = order.filter((arm) => scoped.includes(arm) && arms.includes(arm));
  const reps = Math.max(0, ...chosen.map((arm) => ctx.scope.reps[arm]));
  for (let rep = 1; rep <= reps; rep++) {
    for (const arm of chosen) {
      if (rep > ctx.scope.reps[arm]) continue;
      try {
        await run(arm, rep);
      } catch (error) {
        // P13: an invalid arm (B that never compacted) is skipped; the others go on.
        if (!(error instanceof ArmInvalidError)) throw error;
        ctx.log(`${error.message}: skipped`);
      }
    }
  }
  return scoped.every((arm) => arms.includes(arm));
}

/** Runs one step; true when its work is finished, so it may be marked done. */
async function runStep(
  ctx: RunContext,
  step: StepName,
  arms: Arm[],
  fns: StepFns,
): Promise<boolean> {
  switch (step) {
    case "gen":
      // The caller wrote and loaded the corpus before the context could exist.
      return true;
    case "smoke":
      if (!arms.includes("A")) return false;
      await fns.smoke(ctx);
      return true;
    case "answer":
      return byArm(ctx, ANSWER_ORDER, ctx.scope.questionArms, arms, (arm, rep) =>
        fns.answer[arm](ctx, rep),
      );
    case "tasks":
      return byArm(ctx, [...TASK_ARMS], ctx.scope.taskArms, arms, (arm, rep) =>
        fns.tasks[arm as TaskArm](ctx, rep),
      );
    case "extract":
      return fns.extract(ctx);
    case "judge": {
      const finished = await fns.judge(ctx);
      return finished && ctx.scope.questionArms.every((arm) => arms.includes(arm));
    }
    case "report":
      return fns.report(ctx);
    default:
      await fns[step](ctx);
      return true;
  }
}

/**
 * Throws unless the gates of `steps` hold (fix round I3): any step after the preflight needs the
 * preflight passed in this run or selected (it then runs first, and a failure stops the run);
 * judging needs the judge calibration the same way.
 */
function gate(ctx: RunContext, steps: StepName[]): void {
  const passed = (step: StepName) => steps.includes(step) || ctx.state.steps[step] === "done";
  const after = steps.filter((s) => STEPS.indexOf(s) > STEPS.indexOf("preflight"));
  if (after.length > 0 && !passed("preflight")) {
    throw new Error(
      `refusing --steps ${after.join(",")}: the preflight has not passed in this run; include preflight`,
    );
  }
  if (steps.includes("judge") && !passed("calibrate")) {
    throw new Error(
      "refusing --steps judge: the judge calibration has not passed in this run; include calibrate",
    );
  }
}

/**
 * Runs the steps of `steps` in `STEPS` order (preflight before build: P4), skipping each step
 * the state marks done and marking each one done, and saving the state, once its work is
 * finished: `answer` and `tasks` only when every scoped arm ran (`arms` filters them, in the order
 * A0, A, B, C, D per rep), `smoke` only when A is among `arms`, `judge` and `report` as their
 * functions say. A preflight passed on another CLI version than `ctx.claudeVersion` is no longer
 * done (m5). Refuses first (`gate`) a step whose preflight or calibration has not passed.
 * Returns `"paused"`, the state saved, when a step throws `PausedError`; any other error (a
 * failed preflight, say) is thrown.
 */
export async function runSteps(
  ctx: RunContext,
  steps: StepName[],
  arms: Arm[],
  fns: StepFns = defaultStepFns(),
): Promise<"done" | "paused"> {
  // m5: a preflight proves the CLI it ran on; on another version it must pass again first.
  const cli = ctx.claudeVersion;
  if (cli !== undefined && ctx.state.steps.preflight === "done") {
    const passedOn = ctx.state.preflightClaudeVersion;
    if (passedOn !== cli) {
      delete ctx.state.steps.preflight;
      ctx.saveState();
      ctx.log(
        `preflight: it passed on CLI ${passedOn ?? "(not recorded)"}, now ${cli}: it runs again`,
      );
    }
  }
  gate(ctx, steps);
  try {
    for (const step of STEPS) {
      if (!steps.includes(step)) continue;
      if (ctx.state.steps[step] === "done") {
        ctx.log(`${step}: done before; skipped`);
        continue;
      }
      ctx.log(`${step}: starting`);
      if (await runStep(ctx, step, arms, fns)) {
        ctx.state.steps[step] = "done";
        if (step === "preflight" && cli !== undefined) ctx.state.preflightClaudeVersion = cli;
        ctx.saveState();
        ctx.log(`${step}: done`);
      } else {
        ctx.log(`${step}: not finished; a rerun continues it`);
      }
    }
    return "done";
  } catch (error) {
    if (!(error instanceof PausedError)) throw error;
    ctx.saveState();
    ctx.log(`${error.message}; the state is saved: rerun the same command to resume`);
    return "paused";
  }
}

export type LiveArgs = {
  runId: string;
  mode: Mode;
  seed: string;
  steps: StepName[];
  arms: Arm[];
  clean: boolean;
  /** The operator acknowledges a previous session that ended without its guard check (I1). */
  ackCrash: boolean;
};

const MODES: Mode[] = ["pilot", "full"];

/**
 * The live CLI's arguments: `--run-id <id> --mode pilot|full [--seed S] [--steps a,b]
 * [--arms A,C] [--clean] [--ack-crash]`. Throws on an unknown flag, step, arm or mode, a bad run id, a missing
 * run id or mode, a flag given twice, or a flag with no value.
 */
export function parseArgs(argv: string[]): LiveArgs {
  const values = new Map<string, string>();
  let clean = false;
  let ackCrash = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--clean") {
      clean = true;
      continue;
    }
    if (flag === "--ack-crash") {
      ackCrash = true;
      continue;
    }
    if (!["--run-id", "--mode", "--seed", "--steps", "--arms"].includes(flag)) {
      throw new Error(`unknown flag ${flag}`);
    }
    if (values.has(flag)) throw new Error(`${flag} given twice`);
    const value = argv[i + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error(`${flag} needs a value`);
    }
    values.set(flag, value);
    i += 1;
  }
  const runId = values.get("--run-id");
  if (runId === undefined) throw new Error("--run-id is required");
  checkRunId(runId);
  const mode = values.get("--mode");
  if (mode === undefined) throw new Error("--mode is required");
  if (!MODES.includes(mode as Mode)) throw new Error(`unknown mode "${mode}": use pilot or full`);
  const list = <T extends string>(flag: string, known: readonly T[], what: string): T[] => {
    const given = values.get(flag);
    if (given === undefined) return [...known];
    return given.split(",").map((item) => {
      if (!known.includes(item as T)) throw new Error(`unknown ${what} "${item}"`);
      return item as T;
    });
  };
  return {
    runId,
    mode: mode as Mode,
    seed: values.get("--seed") ?? DEFAULT_SEED,
    steps: list("--steps", STEPS, "step"),
    arms: list("--arms", ARMS, "arm"),
    clean,
    ackCrash,
  };
}
