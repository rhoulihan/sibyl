import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { SPECIALISTS } from "../../bench/src/core/types";
import type { MeterEntry } from "../../bench/src/harness/meter";
import { QUESTION_RULES, QUESTION_TOOLS } from "../../bench/src/harness/runtimes";
import { questionPrompt } from "../../bench/src/prompts";
import { runnerGitDir } from "../../bench/src/run/layout";
import { type AnswerRecord, readJsonl } from "../../bench/src/run/state";
import { renderTranscript } from "../../bench/src/run/transcripts";
import { answerB, answerC, answerD, pendingQuestions } from "../../bench/src/steps/answer";
import { ArmInvalidError, PausedError } from "../../bench/src/steps/context";
import {
  builtGeneralist,
  removeTestCorpus,
  type StepWorld,
  stepWorld,
  toolLines,
  writeSession,
} from "./step-fakes";

afterAll(removeTestCorpus);

let w: StepWorld;
beforeEach(() => {
  w = stepWorld("pilot");
  // What the build leaves for arms C and D: the performance handoff and transcript.
  writeFileSync(join(w.l.dirs.handoffs, "performance.md"), "# Handoff\nUse the partial index.\n");
  mkdirSync(join(w.l.dirs.transcripts, "specialists"), { recursive: true });
  copyFileSync(
    writeSession(w.fake, "spec-performance", "Partial wins."),
    join(w.l.dirs.transcripts, "specialists", "performance.jsonl"),
  );
});
afterEach(() => w.cleanup());

const answers = () => readJsonl<AnswerRecord>(w.l.files.answers);
const firstOnly = () => {
  w.ctx.scope = { ...w.ctx.scope, questions: w.ctx.scope.questions.slice(0, 1) };
  return w.ctx.scope.questions[0];
};

/** Every path under `dir`, relative, sorted. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

describe("arms C and D", () => {
  it("C's workspace has context/handoff/<scope>.md and context/kb/<all 4>, and no transcripts or gen files", async () => {
    const q = firstOnly();
    let seen: string[] = [];
    w.fake.reply = (_m, o) => ({
      text: "C answer",
      effect: () => {
        seen = tree(o.cwd);
      },
    });
    await answerC(w.ctx, 1);
    const ws = w.l.ws.question("C", 1, q.id);
    expect(w.calls.map((c) => [c.role, c.cwd])).toEqual([["answer-C", ws]]);
    expect(seen).toContain("context/handoff/performance.md");
    expect(seen.filter((p) => /^context\/handoff\/[^/]+$/.test(p))).toEqual([
      "context/handoff/performance.md",
    ]);
    for (const s of SPECIALISTS) expect(seen).toContain(`context/kb/${s}/README.md`);
    expect(seen.some((p) => p.startsWith("context/transcripts"))).toBe(false);
    expect(seen.some((p) => p.startsWith("kb/"))).toBe(false);
    for (const name of ["registry.json", "questions.json", "scripts.json", "manifest.json"]) {
      expect(
        seen.some((p) => p.endsWith(name)),
        name,
      ).toBe(false);
    }
    expect(seen.some((p) => p.includes("hidden"))).toBe(false);
    expect(seen).toContain("src/db/queries.ts");
    const [start] = w.fake.calls;
    expect(start.method === "start" && start.options).toMatchObject({
      cwd: ws,
      prompt: questionPrompt("C", w.ctx.scope.team, q.question),
      tools: QUESTION_TOOLS,
      rules: QUESTION_RULES,
      claudeMd: false,
    });
    expect(answers()).toEqual([
      {
        arm: "C",
        rep: 1,
        qid: q.id,
        candidate: "C answer",
        error: null,
        errorKind: null,
        durationMs: expect.any(Number),
        attempt: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ]);
    // The record's attempt is its usage entry's (I3).
    expect(readJsonl<MeterEntry>(w.l.files.usage).map((e) => e.attempt)).toEqual([
      answers()[0].attempt,
    ]);
    expect(existsSync(join(w.l.dirs.transcripts, "C", "r1", `${q.id}.jsonl`))).toBe(true);
    expect(existsSync(ws)).toBe(false);
    expect(existsSync(runnerGitDir(w.l, ws))).toBe(false);
  });

  it("D's workspace has the rendered transcripts and the KBs, and no handoffs", async () => {
    const q = firstOnly();
    let seen: string[] = [];
    let rendered = "";
    w.fake.reply = (_m, o) => ({
      effect: () => {
        seen = tree(o.cwd);
        rendered = readFileSync(join(o.cwd, "context/transcripts/performance.txt"), "utf8");
      },
    });
    await answerD(w.ctx, 1);
    expect(seen.filter((p) => p.startsWith("context/transcripts/"))).toEqual([
      "context/transcripts/performance.txt",
    ]);
    expect(rendered).toBe(
      renderTranscript(join(w.l.dirs.transcripts, "specialists", "performance.jsonl")),
    );
    expect(rendered).toContain("Partial wins.");
    for (const s of SPECIALISTS) expect(seen).toContain(`context/kb/${s}/README.md`);
    expect(seen.some((p) => p.startsWith("context/handoff"))).toBe(false);
    const [start] = w.fake.calls;
    expect(start.method === "start" && start.options.prompt).toBe(
      questionPrompt("D", w.ctx.scope.team, q.question),
    );
    expect(existsSync(w.l.ws.question("D", 1, q.id))).toBe(false);
  });

  it("a timed-out answer is recorded with errorKind timeout and candidate null; sessions are discarded and workspaces removed", async () => {
    const q = firstOnly();
    w.fake.script("start", {
      isError: true,
      errorKind: "timeout",
      errorMessage: "timed out after 1800000 ms",
      usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
    });
    await answerC(w.ctx, 1);
    expect(answers()).toMatchObject([
      {
        arm: "C",
        qid: q.id,
        candidate: null,
        error: "timed out after 1800000 ms",
        errorKind: "timeout",
      },
    ]);
    const [start] = w.fake.calls;
    const id = start.method === "start" ? start.options.newSessionId : "";
    expect(w.fake.discarded).toEqual([id]);
    expect(existsSync(w.l.ws.question("C", 1, q.id))).toBe(false);
  });

  it("a pause records nothing but still discards the session and removes the workspace (P9)", async () => {
    const q = firstOnly();
    w.fake.script("start", {
      isError: true,
      errorKind: "failed",
      errorMessage: "Claude AI usage limit reached|1765000000",
    });
    await expect(answerD(w.ctx, 1)).rejects.toBeInstanceOf(PausedError);
    expect(answers()).toEqual([]);
    expect(w.fake.discarded).toHaveLength(1);
    expect(existsSync(w.l.ws.question("D", 1, q.id))).toBe(false);
    expect(existsSync(join(w.l.dirs.transcripts, "D", "r1", `${q.id}.jsonl`))).toBe(false);
  });

  it("three systemic failures in a row pause, and the two recorded first are un-recorded (R1)", async () => {
    const qs = w.ctx.scope.questions.slice(0, 4);
    w.ctx.scope = { ...w.ctx.scope, questions: qs };
    const systemic = {
      isError: true,
      errorKind: "failed" as const,
      errorMessage: "claude exited with code 1",
      usage: { input: 3, cacheRead: 0, cacheCreation: 0, output: 0 },
    };
    w.fake.script("start", {}, systemic, systemic, systemic);
    await expect(answerC(w.ctx, 1)).rejects.toThrow(/look systemic/);
    // The answer before the streak stays; the streak is not kept as misses.
    expect(answers().map((r) => r.qid)).toEqual([qs[0].id]);
    expect(pendingQuestions(w.ctx, "C", 1).map((q) => q.id)).toEqual(qs.slice(1).map((q) => q.id));
    expect(w.fake.discarded).toHaveLength(4);
    expect(readdirSync(join(w.l.root, "ws/q/C/r1"))).toEqual([]);
  });

  it("failures after real work are the arm's misses: three in a row are recorded, not paused (I2)", async () => {
    const qs = w.ctx.scope.questions.slice(0, 3);
    w.ctx.scope = { ...w.ctx.scope, questions: qs };
    const real = {
      isError: true,
      errorKind: "failed" as const,
      errorMessage: "claude exited with code 1",
      durationMs: 90_000,
    };
    w.fake.script("start", real, real, real);
    await answerD(w.ctx, 1);
    expect(answers().map((r) => [r.qid, r.candidate, r.errorKind])).toEqual(
      qs.map((q) => [q.id, null, "failed"]),
    );
  });

  it("a full context with no usage is the arm's miss: recorded, no pause, no breaker count", async () => {
    const qs = w.ctx.scope.questions.slice(0, 4);
    w.ctx.scope = { ...w.ctx.scope, questions: qs };
    const systemic = {
      isError: true,
      errorKind: "failed" as const,
      errorMessage: "claude exited with code 1",
      usage: { input: 3, cacheRead: 0, cacheCreation: 0, output: 0 },
    };
    const full = {
      isError: true,
      errorKind: "context-full" as const,
      errorMessage: "Prompt is too long",
      usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
    };
    // Two systemic failures, the full context, a third systemic failure: no streak of three.
    w.fake.script("start", systemic, systemic, full, systemic);
    await answerC(w.ctx, 1);
    expect(answers().map((r) => r.qid)).toEqual(qs.map((q) => q.id));
    expect(answers()[2]).toMatchObject({
      candidate: null,
      errorKind: "context-full",
      reason: "context full",
    });
  });

  it("a turn cap is recorded as the arm's miss, with its reason (I2)", async () => {
    const [q] = w.ctx.scope.questions;
    w.ctx.scope = { ...w.ctx.scope, questions: [q] };
    w.fake.script("start", {
      isError: true,
      errorKind: "failed",
      errorMessage: "claude exited with code 1",
      durationMs: 90_000,
      // Forty model turns after the prompt: the role's cap.
      lines: Array.from({ length: 40 }, (_, i) =>
        toolLines(`g${i}`, "Grep", { pattern: "index" }, "src/db/queries.ts"),
      ).flat(),
    });
    await answerC(w.ctx, 1);
    expect(answers()).toMatchObject([
      { qid: q.id, candidate: null, errorKind: "failed", reason: "turn cap" },
    ]);
  });

  it("clears what a killed run left in the arm's question workspaces, an unreadable dir included", async () => {
    const stale = join(w.l.root, "ws/q/C/r1/perf-K9");
    mkdirSync(join(stale, "locked"), { recursive: true });
    writeFileSync(join(stale, "locked", "answer.md"), "an earlier answer\n");
    chmodSync(join(stale, "locked"), 0o000);
    firstOnly();
    await answerC(w.ctx, 1);
    expect(existsSync(stale)).toBe(false);
    expect(readdirSync(join(w.l.root, "ws/q/C/r1"))).toEqual([]);
    expect(existsSync(join(w.l.root, "ws/q/C"))).toBe(true);
  });
});

describe("arm B", () => {
  it("B forks the generalist session per question, never resumes it, and discards each fork", async () => {
    const gen = builtGeneralist(w);
    const before = readFileSync(w.fake.transcript(gen), "utf8");
    const questions = w.ctx.scope.questions.slice(0, 3);
    w.ctx.scope = { ...w.ctx.scope, questions };
    const leftBehind: boolean[] = [];
    w.fake.reply = (_m, o) => ({
      text: `B answer ${o.prompt.length}`,
      effect: ({ cwd }) => {
        leftBehind.push(existsSync(join(cwd, "notes.md")));
        writeFileSync(join(cwd, "notes.md"), "what this question found\n");
      },
    });
    await answerB(w.ctx, 1);
    const forks = w.fake.calls.flatMap((c) => (c.method === "fork" ? [c.options] : []));
    expect(forks).toHaveLength(3);
    for (const [i, f] of forks.entries()) {
      expect(f).toMatchObject({
        sessionId: gen,
        cwd: w.l.ws.generalist,
        prompt: questionPrompt("B", w.ctx.scope.team, questions[i].question),
        tools: QUESTION_TOOLS,
        rules: QUESTION_RULES,
      });
    }
    expect(new Set(forks.map((f) => f.newSessionId)).size).toBe(3);
    expect(w.fake.calls.some((c) => c.method === "resume" || c.method === "start")).toBe(false);
    expect(w.fake.discarded).toEqual(forks.map((f) => f.newSessionId));
    expect(readFileSync(w.fake.transcript(gen), "utf8")).toBe(before);
    // No fork sees what an earlier one wrote: the workspace is reset around each.
    expect(leftBehind).toEqual([false, false, false]);
    expect(existsSync(join(w.l.ws.generalist, "notes.md"))).toBe(false);
    for (const q of questions) {
      expect(existsSync(join(w.l.dirs.transcripts, "B", "r1", `${q.id}.jsonl`))).toBe(true);
    }
    expect(answers().map((r) => [r.arm, r.qid, r.error])).toEqual(
      questions.map((q) => ["B", q.id, null]),
    );
  });

  it("each arm asks forRole for its own role and workspace", async () => {
    const q = firstOnly();
    builtGeneralist(w);
    await answerB(w.ctx, 1);
    await answerC(w.ctx, 2);
    await answerD(w.ctx, 1);
    expect(w.calls.map((c) => [c.role, c.cwd, c.o.compactWindow])).toEqual([
      ["answer-B", w.l.ws.generalist, 250_000],
      ["answer-C", w.l.ws.question("C", 2, q.id), undefined],
      ["answer-D", w.l.ws.question("D", 1, q.id), undefined],
    ]);
    expect(w.calls.map((c) => [c.o.tag?.arm, c.o.tag?.rep, c.o.tag?.id])).toEqual([
      ["B", 1, q.id],
      ["C", 2, q.id],
      ["D", 1, q.id],
    ]);
  });

  it("B refuses to run when the generalist is invalid", async () => {
    builtGeneralist(w, 0);
    await expect(answerB(w.ctx, 1)).rejects.toBeInstanceOf(ArmInvalidError);
    await expect(answerB(w.ctx, 1)).rejects.toThrow("arm B invalid: no compaction");
    expect(w.fake.calls).toEqual([]);
    expect(answers()).toEqual([]);
  });

  it("B refuses to run before the generalist is built", async () => {
    await expect(answerB(w.ctx, 1)).rejects.toThrow(/generalist is not built/);
  });
});
