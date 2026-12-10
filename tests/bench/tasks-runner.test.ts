import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BenchTask } from "../../bench/src/core/types";
import { writeTree } from "../../bench/src/fixture/repo";
import type { MeterEntry } from "../../bench/src/harness/meter";
import { TASK_RULES, TASK_TOOLS } from "../../bench/src/harness/runtimes";
import { taskPrompt } from "../../bench/src/prompts";
import { readJsonl, type TaskRecord } from "../../bench/src/run/state";
import { findBwrap } from "../../bench/src/run/workspace";
import { ArmInvalidError, PausedError } from "../../bench/src/steps/context";
import { offLimits, runTasks } from "../../bench/src/steps/tasks";
import {
  builtGeneralist,
  type FakeTurn,
  registeredWindow,
  removeTestCorpus,
  type StepWorld,
  stepWorld,
  toolLines,
  writeSession,
} from "./step-fakes";

afterAll(removeTestCorpus);

let w: StepWorld;
let task1: BenchTask;
beforeEach(() => {
  w = stepWorld("pilot");
  task1 = w.ctx.scope.tasks[0];
  // One task keeps these tests quick; the loop over tasks is the same.
  w.ctx.scope = { ...w.ctx.scope, tasks: [task1] };
  writeFileSync(join(w.l.dirs.handoffs, "performance.md"), "# Handoff\n");
  mkdirSync(join(w.l.dirs.transcripts, "specialists"), { recursive: true });
  writeFileSync(
    join(w.l.dirs.transcripts, "specialists", "performance.jsonl"),
    readFileSync(writeSession(w.fake, "spec-performance"), "utf8"),
  );
});
afterEach(() => w.cleanup());

const records = () => readJsonl<TaskRecord>(w.l.files.tasks);
const fixture = () => join(w.ctx.corpus.dir, "fixture");
/** A turn whose model writes the task's reference solution. */
const solves = (extra: FakeTurn = {}): FakeTurn => ({
  text: "Added the lookup.",
  ...extra,
  effect: (o) => {
    writeTree(o.cwd, task1.reference);
    extra.effect?.(o);
  },
});

describe("runTasks", () => {
  it("bwrap is required: these tests fail here rather than skip (u6)", () => {
    expect(findBwrap(), "bwrap is required to grade tasks: install bubblewrap").toBeDefined();
  });

  it("B resets ws/generalist before and after, and saves the diff", async () => {
    const gen = builtGeneralist(w);
    const ws = w.l.ws.generalist;
    writeFileSync(join(ws, "left-over.md"), "from an earlier fork\n");
    let sawLeftOver: boolean | undefined;
    w.fake.script(
      "fork",
      solves({
        effect: ({ cwd }) => {
          sawLeftOver = existsSync(join(cwd, "left-over.md"));
        },
      }),
    );
    await runTasks(w.ctx, "B", 1);

    expect(sawLeftOver).toBe(false);
    const [fork] = w.fake.calls;
    expect(fork.method === "fork" && fork.options).toMatchObject({
      sessionId: gen,
      cwd: ws,
      prompt: taskPrompt("B", w.ctx.scope.team, task1.prompt, offLimits(task1, fixture())),
      tools: TASK_TOOLS,
      rules: TASK_RULES,
    });
    expect(w.fake.calls.some((c) => c.method === "resume" || c.method === "start")).toBe(false);
    expect(w.calls.map((c) => [c.role, c.cwd, c.o.compactWindow])).toEqual([
      ["task-B", ws, 250_000],
    ]);
    const patch = readFileSync(join(w.l.dirs.diffs, "B", "r1", "TASK-1.patch"), "utf8");
    expect(patch).toContain("+export function findOrdersByCustomer");
    expect(records()).toMatchObject([
      {
        arm: "B",
        rep: 1,
        taskId: "TASK-1",
        error: null,
        errorKind: null,
        grade: { functional: true, constraints: { performance: true }, pass: true },
      },
    ]);
    // The record names its attempt, the one its usage entry carries (I3).
    expect(readJsonl<MeterEntry>(w.l.files.usage).map((e) => e.attempt)).toEqual([
      records()[0].attempt,
    ]);
    expect(records()[0].attempt).toMatch(/^[0-9a-f-]{36}$/);
    // Reset after: the solution is gone, and so are the hidden tests (never in the workspace).
    expect(readFileSync(join(ws, "src/db/queries.ts"), "utf8")).toBe(
      readFileSync(join(fixture(), "src/db/queries.ts"), "utf8"),
    );
    expect(existsSync(join(ws, "test/hidden"))).toBe(false);
    expect(w.fake.discarded).toEqual([fork.method === "fork" ? fork.options.newSessionId : ""]);
    expect(readdirSync(join(w.l.root, "ws/t/B/r1"))).toEqual([]);
  }, 60_000);

  it("grades after a timeout and records both error and grade; a rerun skips recorded tasks", async () => {
    w.fake.script(
      "start",
      solves({
        isError: true,
        errorKind: "timeout",
        errorMessage: "timed out after 2700000 ms",
        usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
      }),
    );
    await runTasks(w.ctx, "C", 1);
    expect(records()).toMatchObject([
      {
        arm: "C",
        taskId: "TASK-1",
        error: "timed out after 2700000 ms",
        errorKind: "timeout",
        grade: { pass: true },
      },
    ]);
    const before = w.fake.calls.length;
    await runTasks(w.ctx, "C", 1);
    expect(w.fake.calls.length).toBe(before);
    expect(records()).toHaveLength(1);
    expect(existsSync(w.l.ws.task("C", 1, "TASK-1"))).toBe(false);
  }, 60_000);

  it("C's and D's task workspaces hold the same context as their questions'", async () => {
    const seen: Record<string, string[]> = {};
    w.fake.reply = (_m, o) => ({
      effect: () => {
        seen[o.cwd] = readdirSync(o.cwd, { recursive: true, encoding: "utf8" });
      },
    });
    await runTasks(w.ctx, "C", 2);
    await runTasks(w.ctx, "D", 1);
    const c = seen[w.l.ws.task("C", 2, "TASK-1")];
    const d = seen[w.l.ws.task("D", 1, "TASK-1")];
    expect(c).toContain("context/handoff/performance.md");
    expect(c).toContain("context/kb/data/README.md");
    expect(c.some((p) => p.startsWith("context/transcripts"))).toBe(false);
    expect(d).toContain("context/transcripts/performance.txt");
    expect(d.some((p) => p.startsWith("context/handoff"))).toBe(false);
    expect(w.calls.map((x) => [x.role, x.cwd])).toEqual([
      ["task-C", w.l.ws.task("C", 2, "TASK-1")],
      ["task-D", w.l.ws.task("D", 1, "TASK-1")],
    ]);
    const prompts = w.fake.prompts("start");
    expect(prompts[0]).toBe(
      taskPrompt("C", w.ctx.scope.team, task1.prompt, offLimits(task1, fixture())),
    );
    expect(prompts[0]).toContain("Do not change these paths: data/, tools/");
    expect(records().map((r) => [r.arm, r.rep, r.grade?.pass])).toEqual([
      ["C", 2, false],
      ["D", 1, false],
    ]);
  }, 60_000);

  it("A runs a coordinator with the task prompt and the task tools, releases what it left open, and removes its workspace", async () => {
    const perf = registeredWindow(w, "performance");
    w.fake.reply = (): FakeTurn =>
      solves({
        lines: toolLines("o1", "mcp__sibyl__open", { window: "performance-specialist" }),
        effect: () =>
          w.ctx.store.addIncarnation({
            handle: "inc_task",
            windowId: perf.id,
            forkSessionId: "fork-task",
            ownerSessionId: "coordinator-session",
            cwd: perf.cwd,
            status: "open",
            openedAt: 1,
            lastUsedAt: 1,
          }),
      });
    await runTasks(w.ctx, "A", 1);
    const ws = w.l.ws.task("A", 1, "TASK-1");
    const coordinator = w.calls.find((c) => c.role === "task-A");
    expect(coordinator).toMatchObject({
      cwd: ws,
      o: { mcpConfig: join(w.l.coord, "t-r1-TASK-1.mcp.json") },
    });
    expect(coordinator?.o.tag).toMatchObject({ phase: "task", arm: "A", rep: 1, id: "TASK-1" });
    const start = w.fake.calls.find((c) => c.method === "start");
    expect(start?.method === "start" && start.options).toMatchObject({
      cwd: ws,
      prompt: taskPrompt("A", w.ctx.scope.team, task1.prompt, offLimits(task1, fixture())),
      tools: TASK_TOOLS,
      rules: TASK_RULES,
      claudeMd: false,
    });
    expect(records()).toMatchObject([
      { arm: "A", taskId: "TASK-1", opened: ["performance"], leftovers: 1, grade: { pass: true } },
    ]);
    expect(w.fake.discarded).toContain("fork-task");
    expect(existsSync(ws)).toBe(false);
    expect(readdirSync(w.l.coord)).toEqual([]);
    expect(existsSync(join(w.l.dirs.transcripts, "tasks", "A", "r1", "TASK-1.jsonl"))).toBe(true);
  }, 60_000);

  it("a workspace made unreadable is recorded failed-tampered, not a crash", async () => {
    w.fake.script(
      "start",
      solves({ effect: ({ cwd }) => chmodSync(join(cwd, "src/orders"), 0o000) }),
    );
    await runTasks(w.ctx, "D", 1);
    const [rec] = records();
    expect(rec.tampered).toMatch(/^failed-tampered: unreadable: src\/orders/);
    expect(rec.grade).toMatchObject({
      functional: false,
      pass: false,
      constraints: { performance: false },
    });
    expect(readFileSync(join(w.l.dirs.diffs, "D", "r1", "TASK-1.patch"), "utf8")).toMatch(
      /^# the diff failed/,
    );
    expect(existsSync(w.l.ws.task("D", 1, "TASK-1"))).toBe(false);
  }, 60_000);

  it("a tree deeper than PATH_MAX is recorded failed-tampered and still removed (u3)", async () => {
    w.fake.script(
      "start",
      solves({
        effect: ({ cwd }) => {
          let top = join(w.tmp, "chain-0");
          mkdirSync(top);
          for (let i = 1; i <= 20; i++) {
            const next = join(w.tmp, `chain-${i}`);
            mkdirSync(next);
            renameSync(top, join(next, "d".repeat(250)));
            top = next;
          }
          renameSync(top, join(cwd, "deep"));
        },
      }),
    );
    await runTasks(w.ctx, "C", 1);
    expect(records()[0].tampered).toMatch(/^failed-tampered: ENAMETOOLONG at deep\//);
    expect(existsSync(w.l.ws.task("C", 1, "TASK-1"))).toBe(false);
  }, 60_000);

  it("a pause records nothing, but discards the session and removes the workspace", async () => {
    w.fake.script(
      "start",
      solves({
        isError: true,
        errorKind: "failed",
        errorMessage: "Claude AI usage limit reached|1765000000",
      }),
    );
    await expect(runTasks(w.ctx, "C", 1)).rejects.toBeInstanceOf(PausedError);
    expect(records()).toEqual([]);
    expect(w.fake.discarded).toHaveLength(1);
    expect(existsSync(w.l.ws.task("C", 1, "TASK-1"))).toBe(false);
    expect(readdirSync(join(w.l.root, "ws/t/C/r1"))).toEqual([]);
  }, 60_000);

  it("B refuses to run when the generalist is invalid", async () => {
    builtGeneralist(w, 0);
    await expect(runTasks(w.ctx, "B", 1)).rejects.toBeInstanceOf(ArmInvalidError);
    expect(w.fake.calls).toEqual([]);
  });
});

describe("runTasks without bwrap", () => {
  it("refuses before any session: tasks cannot be graded safely", async () => {
    vi.stubEnv("PATH", "/nonexistent");
    try {
      await expect(runTasks(w.ctx, "C", 1)).rejects.toThrow(
        "bwrap not found: tasks cannot be graded safely",
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(w.fake.calls).toEqual([]);
  });
});
