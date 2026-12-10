import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Specialist } from "../../bench/src/core/types";
import type { MeterEntry } from "../../bench/src/harness/meter";
import { TASK_RULES, TASK_TOOLS } from "../../bench/src/harness/runtimes";
import { runnerGitDir } from "../../bench/src/run/layout";
import { appendJsonl, loadState, readJsonl } from "../../bench/src/run/state";
import { resetWorkspace } from "../../bench/src/run/workspace";
import { catchUpPrompt, HANDOFF_PROMPT } from "../../bench/src/scripts";
import {
  BuildInvalidError,
  bCompactWindow,
  buildGeneralist,
  buildSpecialists,
} from "../../bench/src/steps/build";
import {
  FailureBreaker,
  PausedError,
  pauseReason,
  runTurn,
  systemicFailure,
} from "../../bench/src/steps/context";
import { defaultStepFns } from "../../bench/src/steps/orchestrate";
import type { RunOptions, StartOptions } from "../../src/runtime/types";
import {
  builtSpecialist,
  COMPACT_LINE,
  type FakeTurn,
  removeTestCorpus,
  type StepWorld,
  stepWorld,
  toolLines,
} from "./step-fakes";

afterAll(removeTestCorpus);

let w: StepWorld;
beforeEach(() => {
  w = stepWorld("pilot");
});
afterEach(() => w.cleanup());

let reads = 0;
/**
 * A reply that reads, in full, every KB file a prompt names (the opener's README, a reading
 * prompt's group, the catch-up's list), except those in `skip`.
 */
function readsKb(skip: string[] = []) {
  return (_method: string, o: RunOptions | StartOptions): FakeTurn | undefined => {
    const listed =
      /in this order: (.*?)\. Then write/.exec(o.prompt) ??
      /not yet read these files in full: (.*?)\. Read each/.exec(o.prompt);
    const opener = /files under (kb\/\w+\/) and reading README\.md/.exec(o.prompt);
    const files = listed ? listed[1].split(", ") : opener ? [`${opener[1]}README.md`] : [];
    return {
      lines: files
        .filter((f) => !skip.includes(f))
        .flatMap((f) =>
          toolLines(`read-${++reads}`, "Read", { file_path: join(o.cwd, f) }, "text"),
        ),
    };
  };
}

const script = (s: Specialist = "performance") => w.ctx.corpus.scripts[s];

describe("specialists", () => {
  it("runs the 25 prompts in order: one start, then resumes, with the pinned tools and rules", async () => {
    w.fake.reply = readsKb();
    let savedBefore: string | undefined;
    w.fake.script("start", {
      effect: () => {
        savedBefore = loadState(w.l.files.state)?.specialists.performance?.sessionId;
      },
      ...readsKb()("start", {
        prompt: script()[0],
        cwd: w.l.ws.specialist("performance"),
      } as never),
    });
    await buildSpecialists(w.ctx);
    const turns = w.fake.calls.filter((c) => c.method !== "discard");
    expect(turns.map((c) => c.method)).toEqual(["start", ...Array(24).fill("resume")]);
    expect([...w.fake.prompts("start"), ...w.fake.prompts("resume")]).toEqual(script());
    const st = w.ctx.state.specialists.performance;
    expect(st?.done).toBe(25);
    expect(savedBefore).toBe(st?.sessionId);
    for (const c of turns) {
      if (c.method === "judge") continue;
      expect(c.options.tools).toEqual(TASK_TOOLS);
      expect(c.options.rules).toEqual(TASK_RULES);
      expect(c.options.cwd).toBe(w.l.ws.specialist("performance"));
    }
    const [start] = turns;
    expect(start.method === "start" && start.options).toMatchObject({
      claudeMd: false,
      newSessionId: st?.sessionId,
    });
    expect(w.calls.map((c) => c.role)).toEqual(["specialist"]);
    const tags = readJsonl<MeterEntry>(w.l.files.usage).map((e) => [e.phase, e.id, e.role]);
    expect(tags).toEqual([
      ...Array(24).fill(["build", "performance", "specialist"]),
      ["build", "performance", "handoff"],
    ]);
    // The workspace holds the fixture and this specialist's KB, nothing else.
    expect(existsSync(join(w.l.ws.specialist("performance"), "kb/performance/README.md"))).toBe(
      true,
    );
    expect(existsSync(join(w.l.ws.specialist("performance"), "kb/data"))).toBe(false);
  });

  it("resumes after a PausedError at prompt 9 without re-sending prompts 0–8", async () => {
    let limited = false;
    w.fake.reply = (method, o) => {
      if (o.prompt !== script()[9] || limited) return readsKb()(method, o);
      limited = true;
      return {
        isError: true,
        errorKind: "failed",
        errorMessage: "Claude AI usage limit reached|1765000000",
      };
    };
    await expect(buildSpecialists(w.ctx)).rejects.toBeInstanceOf(PausedError);
    expect(loadState(w.l.files.state)?.specialists.performance?.done).toBe(9);

    const before = w.fake.calls.length;
    await buildSpecialists(w.ctx);
    const rerun = w.fake.calls.slice(before).filter((c) => c.method !== "discard");
    expect(rerun.every((c) => c.method === "resume")).toBe(true);
    expect(rerun.map((c) => ("options" in c ? c.options.prompt : ""))).toEqual(script().slice(9));
    expect(w.ctx.state.specialists.performance?.done).toBe(25);
  });

  it("sends the catch-up prompt once when coverage < 1, never when complete", async () => {
    const kb = w.ctx.corpus.kbFiles.performance;
    const skipped = [kb[3], kb[7]];
    w.fake.reply = (method, o) =>
      o.prompt.startsWith("You have not yet read")
        ? readsKb()(method, o)
        : readsKb(skipped)(method, o);
    await buildSpecialists(w.ctx);
    const prompts = w.fake.prompts("resume");
    const catchUp = catchUpPrompt(skipped);
    expect(prompts.filter((p) => p === catchUp)).toHaveLength(1);
    // Sent after the 14th reading prompt, before the first tool prompt.
    expect(prompts.indexOf(catchUp)).toBe(14);
    expect(w.ctx.state.specialists.performance).toMatchObject({ catchUp: true, coverage: 1 });

    const complete = stepWorld("pilot");
    try {
      complete.fake.reply = readsKb();
      await buildSpecialists(complete.ctx);
      expect(complete.fake.prompts("resume").some((p) => p.startsWith("You have not"))).toBe(false);
      expect(complete.ctx.state.specialists.performance).toMatchObject({
        catchUp: false,
        coverage: 1,
      });
    } finally {
      complete.cleanup();
    }
  });

  it("collects HANDOFF.md and its word count and copies the transcript", async () => {
    w.fake.reply = (method, o) => {
      const turn = readsKb()(method, o) ?? {};
      if (o.prompt !== HANDOFF_PROMPT) return turn;
      return {
        ...turn,
        effect: ({ cwd }) =>
          writeFileSync(join(cwd, "HANDOFF.md"), "# Handoff\n\nUse the partial index.\n"),
      };
    };
    await buildSpecialists(w.ctx);
    const st = w.ctx.state.specialists.performance;
    expect(readFileSync(join(w.l.dirs.handoffs, "performance.md"), "utf8")).toBe(
      "# Handoff\n\nUse the partial index.\n",
    );
    expect(st?.handoffWords).toBe(6);
    const copied = join(w.l.dirs.transcripts, "specialists", "performance.jsonl");
    expect(readFileSync(copied, "utf8")).toBe(
      readFileSync(w.fake.transcript(st?.sessionId ?? ""), "utf8"),
    );
    expect(st?.contextTokens).toBe(180);
    expect(st?.coverage).toBe(1);
    expect(loadState(w.l.files.state)?.specialists.performance).toEqual(st);
    // A second run does nothing: the specialist is built.
    const before = w.fake.calls.length;
    await buildSpecialists(w.ctx);
    expect(w.fake.calls.length).toBe(before);
  });

  it("never follows a HANDOFF.md link and leaves a model's .git out of the window", async () => {
    const secret = join(w.tmp, "secret.txt");
    writeFileSync(secret, "not for the handoff\n");
    w.fake.reply = (method, o) => {
      const turn = readsKb()(method, o) ?? {};
      if (o.prompt !== HANDOFF_PROMPT) return turn;
      return {
        ...turn,
        effect: ({ cwd }) => {
          symlinkSync(secret, join(cwd, "HANDOFF.md"));
          writeFileSync(join(cwd, ".git"), "gitdir: /elsewhere\n");
          mkdirSync(join(cwd, "locked", ".git"), { recursive: true });
          chmodSync(join(cwd, "locked"), 0o000);
        },
      };
    };
    await buildSpecialists(w.ctx);
    expect(readFileSync(join(w.l.dirs.handoffs, "performance.md"), "utf8")).toBe("");
    expect(w.ctx.state.specialists.performance?.handoffWords).toBe(0);
    expect(w.ctx.state.specialists.performance?.handoffProblem).toBe("is not a regular file");
    expect(w.logs.some((line) => /HANDOFF\.md is not a regular file/.test(line))).toBe(true);
    expect(existsSync(join(w.l.ws.specialist("performance"), ".git"))).toBe(false);
    // An unreadable dir is opened first, so its .git goes too (u5).
    expect(existsSync(join(w.l.ws.specialist("performance"), "locked", ".git"))).toBe(false);
    expect(readFileSync(secret, "utf8")).toBe("not for the handoff\n");
  });

  it("re-sends any failure but a turn cap once; a second failure pauses, keeping state (F2)", async () => {
    const systemic = {
      isError: true,
      errorKind: "failed" as const,
      errorMessage: "claude exited with code 1",
      usage: { input: 4, cacheRead: 0, cacheCreation: 0, output: 0 },
    };
    const timeout = {
      isError: true,
      errorKind: "timeout" as const,
      errorMessage: "timed out after 1800000 ms",
      usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
    };
    w.fake.reply = readsKb();
    w.fake.script("resume", {}, systemic, {}, timeout, timeout);
    const paused = buildSpecialists(w.ctx);
    await expect(paused).rejects.toBeInstanceOf(PausedError);
    await expect(paused).rejects.toThrow(/prompt 3 failed twice .*timeout/);
    // Prompt 2 failed, was sent once more and passed; prompt 3 timed out twice: paused.
    expect(w.fake.prompts("resume")).toEqual([
      script()[1],
      script()[2],
      script()[2],
      script()[3],
      script()[3],
    ]);
    expect(loadState(w.l.files.state)?.specialists.performance?.done).toBe(3);
    expect(w.ctx.state.specialists.performance?.stopped).toBeUndefined();

    // A systemic failure twice pauses too.
    const twice = stepWorld("pilot");
    try {
      twice.fake.reply = readsKb();
      twice.fake.script("resume", systemic, systemic);
      await expect(buildSpecialists(twice.ctx)).rejects.toThrow(/paused: .*prompt 1 failed twice/);
      expect(loadState(twice.l.files.state)?.specialists.performance?.done).toBe(1);
    } finally {
      twice.cleanup();
    }
  });

  it("a failure after real work that is not a turn cap no longer stands: sent once more, then a pause (F2)", async () => {
    const real = {
      isError: true,
      errorKind: "failed" as const,
      errorMessage: "claude exited with code 1",
      usage: { input: 900, cacheRead: 40_000, cacheCreation: 2_000, output: 3_000 },
      durationMs: 600_000,
    };
    w.fake.reply = readsKb();
    // Once: sent again, and it passes; no note, nothing stands.
    w.fake.script("resume", {}, real);
    await buildSpecialists(w.ctx);
    expect(w.fake.prompts("resume").filter((p) => p === script()[2])).toHaveLength(2);
    expect(w.ctx.state.specialists.performance).toMatchObject({ done: 25 });
    expect(w.ctx.state.specialists.performance?.stopped).toBeUndefined();

    // Twice, or a full context twice: paused, the turn not done.
    for (const failure of [
      real,
      { ...real, errorKind: "context-full" as const, errorMessage: "Prompt is too long" },
    ]) {
      const again = stepWorld("pilot");
      try {
        again.fake.reply = readsKb();
        again.fake.script("resume", {}, failure, failure);
        await expect(buildSpecialists(again.ctx), failure.errorKind).rejects.toBeInstanceOf(
          PausedError,
        );
        expect(loadState(again.l.files.state)?.specialists.performance?.done).toBe(2);
      } finally {
        again.cleanup();
      }
    }
  });

  it("a turn cap is the only failure that stands: not sent again, and noted (I2, F2)", async () => {
    w.fake.reply = readsKb();
    w.fake.script(
      "resume",
      {},
      {
        isError: true,
        errorKind: "failed",
        errorMessage: "Reached maximum number of turns (60)",
        durationMs: 600_000,
      },
    );
    await buildSpecialists(w.ctx);
    expect(w.fake.prompts("resume").filter((p) => p === script()[2])).toHaveLength(1);
    expect(w.ctx.state.specialists.performance).toMatchObject({
      done: 25,
      stopped: ["prompt 2: turn cap"],
    });
  });

  it("records why a handoff cannot be used: missing, empty, or a hard link (F3)", async () => {
    w.fake.reply = readsKb();
    await buildSpecialists(w.ctx);
    expect(w.ctx.state.specialists.performance).toMatchObject({
      handoffWords: 0,
      handoffProblem: "is missing",
    });
    for (const [write, problem] of [
      [(cwd: string) => writeFileSync(join(cwd, "HANDOFF.md"), "  \n\n"), "is empty"],
      [
        (cwd: string) => {
          writeFileSync(join(cwd, "notes.md"), "# Handoff\n\nUse the partial index.\n");
          linkSync(join(cwd, "notes.md"), join(cwd, "HANDOFF.md"));
        },
        "is a hard link",
      ],
      [
        (cwd: string) => writeFileSync(join(cwd, "HANDOFF.md"), "# Handoff\n\nUse it.\n"),
        undefined,
      ],
    ] as const) {
      const again = stepWorld("pilot");
      try {
        again.fake.reply = (method, o) => {
          const turn = readsKb()(method, o) ?? {};
          if (o.prompt !== HANDOFF_PROMPT) return turn;
          return { ...turn, effect: ({ cwd }) => write(cwd) };
        };
        await buildSpecialists(again.ctx);
        expect(again.ctx.state.specialists.performance?.handoffProblem, problem).toBe(problem);
      } finally {
        again.cleanup();
      }
    }
  });

  it("the build step stops the run before the generalist when a specialist's KB coverage < 1 or its HANDOFF.md cannot be used (F3)", async () => {
    const step = (x: StepWorld) => defaultStepFns().build({ ...x.ctx, guardCheck: () => [] });
    // No HANDOFF.md: invalid, stopped, nothing of the generalist run, the specialist kept.
    w.fake.reply = readsKb();
    const missing = step(w);
    await expect(missing).rejects.toBeInstanceOf(BuildInvalidError);
    await expect(missing).rejects.toThrow(
      /build invalid: performance: HANDOFF\.md is missing\. .*results are kept in .*start a new run/,
    );
    expect(w.calls.map((c) => c.role)).toEqual(["specialist"]);
    expect(loadState(w.l.files.state)?.specialists.performance?.handoffWords).toBe(0);
    expect(w.ctx.state.generalist.sessionId).toBeNull();
    // A rerun stops again at once: nothing is sent.
    const before = w.fake.calls.length;
    await expect(step(w)).rejects.toBeInstanceOf(BuildInvalidError);
    expect(w.fake.calls.length).toBe(before);

    // KB coverage short of 1 even after the catch-up, with a good handoff.
    const short = stepWorld("pilot");
    try {
      const skipped = [short.ctx.corpus.kbFiles.performance[4]];
      short.fake.reply = (method, o) => {
        const turn = readsKb(skipped)(method, o) ?? {};
        if (o.prompt !== HANDOFF_PROMPT) return turn;
        return {
          ...turn,
          effect: ({ cwd }) => writeFileSync(join(cwd, "HANDOFF.md"), "# Handoff\n\nUse it.\n"),
        };
      };
      await expect(step(short)).rejects.toThrow(/build invalid: performance: KB coverage 0\.\d\d/);
      expect(short.calls.map((c) => c.role)).toEqual(["specialist"]);
    } finally {
      short.cleanup();
    }
  });

  it("records the generalist's KB coverage; the build step stops the run when it is < 1 (F3)", async () => {
    const step = (x: StepWorld) => defaultStepFns().build({ ...x.ctx, guardCheck: () => [] });
    builtSpecialist(w, "performance");
    w.fake.reply = (method, o) => {
      const turn = readsKb()(method, o) ?? {};
      return { ...turn, lines: [...(turn.lines ?? []), COMPACT_LINE] };
    };
    await step(w);
    expect(w.ctx.state.generalist.coverage).toBe(1);
    expect(loadState(w.l.files.state)?.generalist.coverage).toBe(1);

    const short = stepWorld("pilot");
    try {
      builtSpecialist(short, "performance");
      const skipped = [short.ctx.corpus.kbFiles.performance[2]];
      short.fake.reply = readsKb(skipped);
      await expect(step(short)).rejects.toThrow(/build invalid: generalist: KB coverage 0\.\d\d/);
      expect(short.ctx.state.generalist.coverage).toBeLessThan(1);
    } finally {
      short.cleanup();
    }
  });

  it("no turn finds a .git an earlier turn left in the workspace (R2)", async () => {
    const seen: boolean[] = [];
    w.fake.reply = (method, o) => ({
      ...readsKb()(method, o),
      effect: ({ cwd }) => {
        seen.push(existsSync(join(cwd, ".git")));
        mkdirSync(join(cwd, "notes", ".git"), { recursive: true });
        mkdirSync(join(cwd, ".git"), { recursive: true });
      },
    });
    await buildSpecialists(w.ctx);
    expect(seen).toHaveLength(25);
    expect(seen.every((present) => !present)).toBe(true);
  });
});

describe("the generalist", () => {
  it("the generalist runs 24 prompts per script in specialist order (pilot: performance only)", async () => {
    w.fake.reply = (method, o) => {
      const turn = readsKb()(method, o) ?? {};
      return o.prompt === script()[20]
        ? { ...turn, lines: [...(turn.lines ?? []), COMPACT_LINE] }
        : turn;
    };
    await buildGeneralist(w.ctx);
    expect([...w.fake.prompts("start"), ...w.fake.prompts("resume")]).toEqual(
      script().slice(0, 24),
    );
    const g = w.ctx.state.generalist;
    expect(g).toMatchObject({ done: 24, compactions: 1, window: 250_000, catchUps: [] });
    expect(g.invalid).toBeUndefined();
    expect(w.calls).toEqual([
      { role: "generalist", cwd: w.l.ws.generalist, o: { compactWindow: 250_000 } },
    ]);
    const copied = join(w.l.dirs.transcripts, "generalist.jsonl");
    expect(readFileSync(copied, "utf8")).toBe(
      readFileSync(w.fake.transcript(g.sessionId ?? ""), "utf8"),
    );
    const roles = new Set(readJsonl<MeterEntry>(w.l.files.usage).map((e) => `${e.id}/${e.role}`));
    expect([...roles]).toEqual(["generalist/generalist"]);
    // The scope's KBs under kb/: in the pilot, performance only.
    expect(existsSync(join(w.l.ws.generalist, "kb/performance/README.md"))).toBe(true);
    expect(existsSync(join(w.l.ws.generalist, "kb/data"))).toBe(false);
  });

  it("the full run runs every script in SPECIALISTS order, with a catch-up per script", async () => {
    const full = stepWorld("full");
    try {
      const kb = full.ctx.corpus.kbFiles;
      full.fake.reply = (method, o) =>
        o.prompt.startsWith("You have not yet read")
          ? readsKb()(method, o)
          : readsKb([kb.reliability[2]])(method, o);
      for (const s of full.ctx.scope.specialists) {
        full.ctx.state.specialists[s] = {
          sessionId: s,
          done: 25,
          catchUp: false,
          contextTokens: 300_000,
          handoffWords: 1,
        };
      }
      await buildGeneralist(full.ctx);
      const expected = (["performance", "reliability", "data", "integrations"] as const).flatMap(
        (s) => [
          ...full.ctx.corpus.scripts[s].slice(0, 15),
          ...(s === "reliability" ? [catchUpPrompt([kb.reliability[2]])] : []),
          ...full.ctx.corpus.scripts[s].slice(15, 24),
        ],
      );
      expect([...full.fake.prompts("start"), ...full.fake.prompts("resume")]).toEqual(expected);
      expect(full.ctx.state.generalist.catchUps).toEqual(["reliability"]);
      // The full run's window: 0.8 × the specialists' context sizes, at most 1,000,000.
      expect(full.ctx.state.generalist.window).toBe(960_000);
    } finally {
      full.cleanup();
    }
  });

  it("snapshots the generalist's workspace when it is collected: B's resets keep what it left", async () => {
    w.fake.reply = (method, o) => {
      const turn = readsKb()(method, o) ?? {};
      if (o.prompt !== script()[23]) return turn;
      return {
        ...turn,
        lines: [...(turn.lines ?? []), COMPACT_LINE],
        effect: ({ cwd }) => writeFileSync(join(cwd, "superseded.md"), "old values\n"),
      };
    };
    await buildGeneralist(w.ctx);
    const ws = w.l.ws.generalist;
    writeFileSync(join(ws, "scratch.md"), "a B question's file\n");
    resetWorkspace(ws, runnerGitDir(w.l, ws));
    expect(readFileSync(join(ws, "superseded.md"), "utf8")).toBe("old values\n");
    expect(existsSync(join(ws, "scratch.md"))).toBe(false);
  });

  it("marks the generalist invalid when its transcript has no compact_boundary", async () => {
    w.fake.reply = readsKb();
    await buildGeneralist(w.ctx);
    expect(w.ctx.state.generalist).toMatchObject({ compactions: 0, invalid: "no compaction" });
    expect(loadState(w.l.files.state)?.generalist.invalid).toBe("no compaction");
  });

  it("bCompactWindow: the pilot's fixed window; the full run's from the specialists, capped", () => {
    expect(bCompactWindow(w.ctx.scope, w.ctx.state)).toBe(250_000);
    const full = stepWorld("full");
    try {
      const st = full.ctx.state;
      expect(() => bCompactWindow(full.ctx.scope, st)).toThrow(/specialists must be built/);
      for (const s of full.ctx.scope.specialists) {
        st.specialists[s] = { sessionId: s, done: 25, catchUp: false, contextTokens: 400_000 };
      }
      expect(bCompactWindow(full.ctx.scope, st)).toBe(1_000_000);
      for (const s of full.ctx.scope.specialists) {
        st.specialists[s] = { sessionId: s, done: 25, catchUp: false, contextTokens: 200_000 };
      }
      expect(bCompactWindow(full.ctx.scope, st)).toBe(640_000);
    } finally {
      full.cleanup();
    }
  });
});

describe("pausing (P7, R1, I2)", () => {
  const usage = { input: 1, cacheRead: 0, cacheCreation: 0, output: 1 };
  const none = { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 };
  const noOutput = { input: 5, cacheRead: 0, cacheCreation: 0, output: 0 };

  it("pauses on a usage limit or a login problem, and on any call that used no tokens but a runner abort", () => {
    for (const message of [
      "Claude AI usage limit reached|1765000000",
      "5-hour limit reached ∙ resets 2pm",
      "Invalid API key · Please run /login",
      "OAuth token has expired",
      'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
      "API Error: 502 Bad gateway",
      "API Error: Connection error.",
    ]) {
      expect(pauseReason({ errorMessage: message, errorKind: "failed", usage }), message).toMatch(
        /usage limit, an API failure or a login problem/,
      );
    }
    expect(pauseReason({ errorMessage: null, errorKind: null, usage: none })).toMatch(/no tokens/);
    for (const kind of ["failed", "sandbox-unavailable"] as const) {
      expect(pauseReason({ errorMessage: "boom", errorKind: kind, usage: none }), kind).toMatch(
        /no tokens/,
      );
    }
    // A full context is deterministic (a rerun hits the same wall): never a pause.
    expect(
      pauseReason({ errorMessage: "Prompt is too long", errorKind: "context-full", usage: none }),
    ).toBeNull();
    // Only an abort the runner signalled (its timeout, its abort) may use nothing unpaused (R1).
    for (const kind of ["timeout", "aborted"] as const) {
      expect(pauseReason({ errorMessage: "x", errorKind: kind, usage: none })).toBeNull();
    }
    // When the runner aborted a coordinator, its server's zero-usage entries are that abort's.
    expect(
      pauseReason({ errorMessage: "x", errorKind: "failed", usage: none }, { runnerAborted: true }),
    ).toBeNull();
    expect(
      pauseReason(
        { errorMessage: "Claude AI usage limit reached|1", errorKind: "failed", usage: none },
        { runnerAborted: true },
      ),
    ).toMatch(/usage limit/);
    expect(pauseReason({ errorMessage: null, errorKind: null, usage })).toBeNull();
  });

  it("a failure looks systemic only with no output, a sub-second run or a limit's words (I2)", () => {
    const failed = { errorKind: "failed" as const, errorMessage: "claude exited with code 1" };
    expect(systemicFailure({ ...failed, usage: noOutput, durationMs: 60_000 })).toBe(true);
    expect(systemicFailure({ ...failed, usage, durationMs: 400 })).toBe(true);
    expect(systemicFailure({ ...failed, usage, durationMs: 60_000 })).toBe(false);
    expect(
      systemicFailure({ ...failed, errorKind: "timeout", usage: noOutput, durationMs: 1 }),
    ).toBe(false);
    expect(
      systemicFailure({ errorKind: null, errorMessage: null, usage: noOutput, durationMs: 1 }),
    ).toBe(false);
  });

  it("three systemic failures in a row pause and un-record the streak; anything else resets it (R1)", () => {
    const file = join(w.tmp, "records.jsonl");
    const rec = (attempt: string) => ({ arm: "C", qid: attempt, attempt });
    const b = new FailureBreaker();
    for (const a of ["keep-1", "keep-2"]) {
      b.note(true, { file, attempt: a });
      appendJsonl(file, rec(a));
    }
    b.note(false);
    appendJsonl(file, rec("ok"));
    for (const a of ["s-1", "s-2"]) {
      b.note(true, { file, attempt: a });
      appendJsonl(file, rec(a));
    }
    expect(() => b.note(true, { file, attempt: "s-3" })).toThrow(PausedError);
    expect(readJsonl<{ attempt: string }>(file).map((r) => r.attempt)).toEqual([
      "keep-1",
      "keep-2",
      "ok",
    ]);
    // The count starts again after a pause; a build turn's failure has no record.
    b.note(true);
    b.note(true);
    expect(() => b.note(true)).toThrow(/3 failed results in a row/);
  });

  it("runTurn pauses on a pausing result; three systemic failures pause, three real ones do not", async () => {
    const rt = w.ctx.rt.forRole("answer-C", w.l.ws.question("C", 1, "perf-K1"));
    const cwd = w.l.ws.question("C", 1, "perf-K1");
    mkdirSync(cwd, { recursive: true });
    const tag = { phase: "answer" as const, arm: "C" as const, rep: 1, id: "perf-K1" };
    w.fake.script("start", { usage: none });
    await expect(runTurn(rt, tag, () => rt.start({ cwd, prompt: "q", tools: [] }))).rejects.toThrow(
      /no tokens/,
    );
    const real = { isError: true, errorKind: "failed" as const, errorMessage: "boom", usage };
    const run = (breaker: FailureBreaker) =>
      runTurn(rt, tag, () => rt.start({ cwd, prompt: "q", tools: [] }), breaker);
    w.fake.script("start", real, real, real);
    const relaxed = new FailureBreaker();
    for (let i = 0; i < 3; i++) expect((await run(relaxed)).errorKind).toBe("failed");
    const systemic = { ...real, usage: noOutput };
    w.fake.script("start", systemic, systemic, systemic);
    const strict = new FailureBreaker();
    await run(strict);
    await run(strict);
    await expect(run(strict)).rejects.toBeInstanceOf(PausedError);
  });
});
