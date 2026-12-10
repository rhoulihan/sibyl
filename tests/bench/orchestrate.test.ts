import { readFileSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Arm } from "../../bench/src/core/types";
import { PreflightError } from "../../bench/src/harness/preflight";
import { STEPS, type StepName } from "../../bench/src/run/state";
import { ArmInvalidError, PausedError } from "../../bench/src/steps/context";
import {
  parseArgs,
  type RunContext,
  runSteps,
  type StepFns,
} from "../../bench/src/steps/orchestrate";
import { removeTestCorpus, type StepWorld, stepWorld } from "./step-fakes";

afterAll(removeTestCorpus);

let w: StepWorld;
let cleaned: StepWorld | undefined;
afterEach(() => {
  if (w && w !== cleaned) w.cleanup();
  cleaned = w;
});

const ALL_ARMS: Arm[] = ["A", "A0", "B", "C", "D"];

/** Step functions that record their calls in `seen`; any may be replaced. */
function recording(seen: string[], over: Partial<StepFns> = {}): StepFns {
  const step = (name: string) => async () => {
    seen.push(name);
  };
  const arm = (name: string) => async (_ctx: unknown, rep: number) => {
    seen.push(`${name} r${rep}`);
  };
  return {
    preflight: step("preflight"),
    calibrate: step("calibrate"),
    build: step("build"),
    register: step("register"),
    smoke: step("smoke"),
    answer: {
      A0: arm("answer A0"),
      A: arm("answer A"),
      B: arm("answer B"),
      C: arm("answer C"),
      D: arm("answer D"),
    },
    tasks: { A: arm("tasks A"), B: arm("tasks B"), C: arm("tasks C"), D: arm("tasks D") },
    extract: async () => {
      seen.push("extract");
      return true;
    },
    judge: async () => {
      seen.push("judge");
      return true;
    },
    report: async () => {
      seen.push("report");
      return true;
    },
    ...over,
  };
}

const ctxOf = (world: StepWorld): RunContext => ({ ...world.ctx, guardCheck: () => [] });
/** A context whose preflight and calibration passed earlier in the run. */
const checked = (world: StepWorld): RunContext => {
  world.ctx.state.steps.preflight = "done";
  world.ctx.state.steps.calibrate = "done";
  return ctxOf(world);
};
const savedSteps = () => JSON.parse(readFileSync(w.l.files.state, "utf8")).steps;

describe("runSteps", () => {
  it("runs steps in order, skips done steps, and returns paused with state saved on PausedError", async () => {
    w = stepWorld("pilot");
    const ctx = ctxOf(w);
    ctx.state.steps.calibrate = "done";
    ctx.state.steps.register = "done";
    const seen: string[] = [];
    // Steps given out of order still run in STEPS order.
    const steps = [...STEPS].reverse() as StepName[];
    expect(await runSteps(ctx, steps, ALL_ARMS, recording(seen))).toBe("done");
    expect(seen).toEqual([
      "preflight",
      "build",
      "smoke",
      "answer A0 r1",
      "answer A r1",
      "answer B r1",
      "answer C r1",
      "answer D r1",
      "tasks A r1",
      "tasks B r1",
      "tasks C r1",
      "tasks D r1",
      "extract",
      "judge",
      "report",
    ]);
    expect(Object.keys(savedSteps()).sort()).toEqual([...STEPS].sort());

    // A pause mid-answer: what finished before is saved, and the paused step is not done.
    w.cleanup();
    w = stepWorld("pilot");
    const paused = ctxOf(w);
    const seen2: string[] = [];
    const fns = recording(seen2);
    fns.answer.B = async () => {
      seen2.push("answer B r1");
      throw new PausedError("a usage limit");
    };
    expect(await runSteps(paused, [...STEPS], ALL_ARMS, fns)).toBe("paused");
    expect(seen2.at(-1)).toBe("answer B r1");
    expect(savedSteps()).toEqual({
      gen: "done",
      preflight: "done",
      calibrate: "done",
      build: "done",
      register: "done",
      smoke: "done",
    });
    // The same command again resumes at the answer step.
    const seen3: string[] = [];
    expect(await runSteps(paused, [...STEPS], ALL_ARMS, recording(seen3))).toBe("done");
    expect(seen3[0]).toBe("answer A0 r1");
  });

  it("answer runs arms A0, A, B, C, D per rep, filtered by --arms", async () => {
    w = stepWorld("full");
    const seen: string[] = [];
    await runSteps(checked(w), ["answer", "tasks"], ALL_ARMS, recording(seen));
    expect(seen).toEqual([
      "answer A0 r1",
      "answer A r1",
      "answer B r1",
      "answer C r1",
      "answer D r1",
      "answer A r2",
      "answer C r2",
      "tasks A r1",
      "tasks B r1",
      "tasks C r1",
      "tasks D r1",
      "tasks A r2",
      "tasks C r2",
    ]);
    expect(savedSteps()).toMatchObject({ answer: "done", tasks: "done" });

    w.cleanup();
    w = stepWorld("full");
    const some: string[] = [];
    await runSteps(checked(w), ["smoke", "answer", "tasks"], ["D", "A"], recording(some));
    expect(some).toEqual([
      "smoke",
      "answer A r1",
      "answer D r1",
      "answer A r2",
      "tasks A r1",
      "tasks D r1",
      "tasks A r2",
    ]);
    // Not every arm ran: the steps stay open for the rest.
    expect(savedSteps()).toEqual({ preflight: "done", calibrate: "done", smoke: "done" });
    const none: string[] = [];
    await runSteps(checked(w), ["smoke"], ["C"], recording(none));
    expect(none).toEqual([]);
  });

  it("an invalid arm B is logged and skipped; C and D still run (P13)", async () => {
    w = stepWorld("pilot");
    const seen: string[] = [];
    const fns = recording(seen);
    fns.answer.B = async () => {
      throw new ArmInvalidError("B", "no compaction");
    };
    fns.tasks.B = fns.answer.B;
    expect(await runSteps(checked(w), ["answer", "tasks"], ALL_ARMS, fns)).toBe("done");
    expect(seen).toEqual([
      "answer A0 r1",
      "answer A r1",
      "answer C r1",
      "answer D r1",
      "tasks A r1",
      "tasks C r1",
      "tasks D r1",
    ]);
    expect(w.logs.filter((l) => l.includes("arm B invalid: no compaction"))).toHaveLength(2);
    expect(savedSteps()).toMatchObject({ answer: "done", tasks: "done" });
  });

  it("a preflight failure stops the run before build, and nothing after it is done", async () => {
    w = stepWorld("pilot");
    const seen: string[] = [];
    const fns = recording(seen, {
      preflight: async () => {
        throw new PreflightError("deny", "the sandbox let Bash read the answer key");
      },
    });
    await expect(runSteps(ctxOf(w), [...STEPS], ALL_ARMS, fns)).rejects.toThrow(
      /preflight failed: deny/,
    );
    expect(seen).toEqual([]);
    expect(savedSteps()).toEqual({ gen: "done" });
  });

  it("judge and report stay open while their work is not finished", async () => {
    w = stepWorld("pilot");
    const seen: string[] = [];
    const fns = recording(seen, {
      judge: async () => {
        seen.push("judge");
        return false;
      },
      report: async () => {
        seen.push("report");
        return false;
      },
    });
    expect(
      await runSteps(checked(w), ["extract", "judge", "report"], ALL_ARMS, {
        ...fns,
        extract: async () => {
          seen.push("extract");
          return false;
        },
      }),
    ).toBe("done");
    expect(seen).toEqual(["extract", "judge", "report"]);
    expect(w.ctx.state.steps).toEqual({ preflight: "done", calibrate: "done" });
  });

  it("refuses steps after the preflight unless it passed or runs first, and judging unless calibration did (I3)", async () => {
    w = stepWorld("pilot");
    const seen: string[] = [];
    await expect(
      runSteps(ctxOf(w), ["calibrate", "build"], ALL_ARMS, recording(seen)),
    ).rejects.toThrow(
      /refusing --steps calibrate,build: the preflight has not passed in this run; include preflight/,
    );
    await expect(runSteps(ctxOf(w), ["gen", "answer"], ALL_ARMS, recording(seen))).rejects.toThrow(
      /refusing --steps .*answer.*: the preflight/,
    );
    expect(seen).toEqual([]);
    // Selected, it runs first.
    expect(await runSteps(ctxOf(w), ["build", "preflight"], ALL_ARMS, recording(seen))).toBe(
      "done",
    );
    expect(seen).toEqual(["preflight", "build"]);
    // Judging needs the calibration gate.
    await expect(runSteps(ctxOf(w), ["judge"], ALL_ARMS, recording(seen))).rejects.toThrow(
      /refusing --steps judge: the judge calibration has not passed in this run; include calibrate/,
    );
    expect(await runSteps(ctxOf(w), ["calibrate", "judge"], ALL_ARMS, recording(seen))).toBe(
      "done",
    );
    expect(seen.slice(-2)).toEqual(["calibrate", "judge"]);
    // gen alone needs nothing.
    w.cleanup();
    w = stepWorld("pilot");
    expect(await runSteps(ctxOf(w), ["gen"], ALL_ARMS, recording([]))).toBe("done");
  });
});

describe("parseArgs", () => {
  it("a preflight passed on another CLI version runs again on resume; one passed on this version does not (m5)", async () => {
    w = stepWorld("pilot");
    const seen: string[] = [];
    const ctx = { ...ctxOf(w), claudeVersion: "2.1.0 (Claude Code)" };
    expect(await runSteps(ctx, ["preflight", "calibrate"], ALL_ARMS, recording(seen))).toBe("done");
    expect(seen).toEqual(["preflight", "calibrate"]);
    expect(ctx.state.preflightClaudeVersion).toBe("2.1.0 (Claude Code)");
    expect(JSON.parse(readFileSync(w.l.files.state, "utf8")).preflightClaudeVersion).toBe(
      "2.1.0 (Claude Code)",
    );
    // The same CLI: nothing runs again.
    seen.length = 0;
    expect(await runSteps(ctx, ["preflight", "build"], ALL_ARMS, recording(seen))).toBe("done");
    expect(seen).toEqual(["build"]);
    // The CLI moved between processes: the preflight runs again before anything else.
    seen.length = 0;
    const moved = { ...ctx, claudeVersion: "2.2.0 (Claude Code)" };
    expect(await runSteps(moved, ["preflight", "register"], ALL_ARMS, recording(seen))).toBe(
      "done",
    );
    expect(seen).toEqual(["preflight", "register"]);
    expect(moved.state.preflightClaudeVersion).toBe("2.2.0 (Claude Code)");
    expect(w.logs.some((l) => /preflight: .*2\.1\.0.* now 2\.2\.0.*runs again/.test(l))).toBe(true);
    // A later step alone is refused until the preflight runs on the new CLI.
    const later = { ...ctx, claudeVersion: "2.3.0 (Claude Code)" };
    await expect(runSteps(later, ["smoke"], ALL_ARMS, recording([]))).rejects.toThrow(
      /preflight has not passed/,
    );
    expect(JSON.parse(readFileSync(w.l.files.state, "utf8")).steps.preflight).toBeUndefined();
  });

  it("reads the run id, mode, seed, steps, arms and --clean", () => {
    expect(parseArgs(["--run-id", "pilot-1", "--mode", "pilot"])).toEqual({
      runId: "pilot-1",
      mode: "pilot",
      seed: "quillmark-1",
      steps: [...STEPS],
      arms: ["A", "A0", "B", "C", "D"],
      clean: false,
      ackCrash: false,
    });
    expect(
      parseArgs([
        "--mode",
        "full",
        "--run-id",
        "full-1",
        "--seed",
        "other-2",
        "--steps",
        "judge,report",
        "--arms",
        "C,A",
        "--clean",
        "--ack-crash",
      ]),
    ).toEqual({
      runId: "full-1",
      mode: "full",
      seed: "other-2",
      steps: ["judge", "report"],
      arms: ["C", "A"],
      clean: true,
      ackCrash: true,
    });
  });

  it("parseArgs rejects an unknown step, arm or mode, and a bad run id", () => {
    const ok = ["--run-id", "pilot-1", "--mode", "pilot"];
    expect(() => parseArgs([...ok, "--steps", "gen,bake"])).toThrow(/unknown step "bake"/);
    expect(() => parseArgs([...ok, "--arms", "A,E"])).toThrow(/unknown arm "E"/);
    expect(() => parseArgs(["--run-id", "pilot-1", "--mode", "smoke"])).toThrow(
      /unknown mode "smoke"/,
    );
    expect(() => parseArgs(["--run-id", "Pilot 1", "--mode", "pilot"])).toThrow(/bad run id/);
    expect(() => parseArgs(["--run-id", "../x", "--mode", "pilot"])).toThrow(/bad run id/);
    expect(() => parseArgs(["--mode", "pilot"])).toThrow(/--run-id is required/);
    expect(() => parseArgs(["--run-id", "pilot-1"])).toThrow(/--mode is required/);
    expect(() => parseArgs([...ok, "--force"])).toThrow(/unknown flag --force/);
    expect(() => parseArgs([...ok, "--steps"])).toThrow(/--steps needs a value/);
    expect(() => parseArgs([...ok, "--steps", ""])).toThrow(/--steps needs a value/);
    expect(() => parseArgs([...ok, "--mode", "full"])).toThrow(/--mode given twice/);
    expect(() => parseArgs([...ok, "--seed", "--clean"])).toThrow(/--seed needs a value/);
  });
});
