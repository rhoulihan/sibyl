import { basename } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Question } from "../../bench/src/core/types";
import type { MeterEntry } from "../../bench/src/harness/meter";
import { LIMITS } from "../../bench/src/harness/runtimes";
import { a0Relay } from "../../bench/src/prompts";
import { type AnswerRecord, readJsonl } from "../../bench/src/run/state";
import {
  AnswerBudget,
  answerA0,
  MAX_CANDIDATE_CHARS,
  pendingQuestions,
  recordAnswer,
} from "../../bench/src/steps/answer";
import { PausedError } from "../../bench/src/steps/context";
import type { RunOptions } from "../../src/runtime/types";
import {
  BenchFake,
  type FakeTurn,
  registeredWindow,
  removeTestCorpus,
  type StepWorld,
  stepWorld,
} from "./step-fakes";

afterAll(removeTestCorpus);

let w: StepWorld;
beforeEach(() => {
  w = stepWorld("pilot");
});
afterEach(() => w.cleanup());

/** An `ask` reply in ANSWER_SCHEMA's shape. */
const answer = (text: string): FakeTurn => ({
  structured: { answer: text, citations: [], confidence: "high", outOfScope: false },
});

/** Incarnations reply READY when opened and answer "<workspace> answer" when asked. */
function windowsAnswer(method: string, o: { cwd: string }): FakeTurn | undefined {
  return method === "fork" ? { text: "READY" } : answer(`${basename(o.cwd)} answer`);
}

const answers = () => readJsonl<AnswerRecord>(w.l.files.answers);
const openIncarnations = () => w.ctx.store.listIncarnations({ status: "open" });

describe("arm A0", () => {
  it("A0 opens, asks and releases the right window, and records the capped answer", async () => {
    const window = registeredWindow(w, "performance");
    w.fake.reply = (method) => (method === "fork" ? { text: "READY" } : answer("x".repeat(9000)));
    await answerA0(w.ctx, 1);

    const questions = w.ctx.scope.questions;
    const recs = answers();
    expect(recs.map((r) => r.qid)).toEqual(questions.map((q) => q.id));
    for (const r of recs) {
      expect(r).toMatchObject({ arm: "A0", rep: 1, error: null, errorKind: null });
      expect(r.candidate).toHaveLength(MAX_CANDIDATE_CHARS);
    }
    // Per question: one fresh fork of the window, one ask, then its release discards the fork.
    const forks = w.fake.calls.filter((c) => c.method === "fork");
    expect(forks).toHaveLength(questions.length);
    for (const f of forks) {
      expect(f.method === "fork" && f.options).toMatchObject({
        sessionId: window.sessionId,
        cwd: window.cwd,
      });
    }
    expect(w.fake.prompts("resume")).toEqual(questions.map((q) => `Question: ${q.question}`));
    expect(w.fake.discarded).toHaveLength(questions.length);
    expect(openIncarnations()).toEqual([]);
    expect(w.calls.every((c) => c.role === "incarnation")).toBe(true);
    const tags = readJsonl<MeterEntry>(w.l.files.usage);
    expect(new Set(tags.map((e) => `${e.phase}/${e.arm}/${e.rep}`))).toEqual(
      new Set(["answer/A0/1"]),
    );
    expect(tags.map((e) => e.id)).toEqual(questions.flatMap((q) => [q.id, q.id]));
    expect(new Set(tags.map((e) => e.attempt)).size).toBe(questions.length);
    // Each record names its attempt, the one its usage entries carry (I3).
    for (const r of recs) {
      expect(tags.filter((e) => e.id === r.qid).map((e) => e.attempt)).toEqual([
        r.attempt,
        r.attempt,
      ]);
    }
  });

  it("A0 relays X: the second ask carries the first answer", async () => {
    const full = stepWorld("full");
    try {
      registeredWindow(full, "performance");
      registeredWindow(full, "data");
      const x = full.ctx.scope.questions.find((q) => q.id === "X01") as Question;
      full.ctx.scope = { ...full.ctx.scope, questions: [x] };
      full.fake.reply = windowsAnswer;
      await answerA0(full.ctx, 1);
      expect(x.specialists).toEqual(["performance", "data"]);
      const forks = full.fake.calls.flatMap((c) => (c.method === "fork" ? [c.options.cwd] : []));
      expect(forks).toEqual([full.l.ws.specialist("performance"), full.l.ws.specialist("data")]);
      expect(full.fake.prompts("resume")).toEqual([
        `Question: ${x.question}`,
        `Question: ${a0Relay("performance", "performance answer", x.question)}`,
      ]);
      expect(readJsonl<AnswerRecord>(full.l.files.answers)).toMatchObject([
        { arm: "A0", qid: "X01", candidate: "data answer", error: null },
      ]);
      expect(full.fake.discarded).toHaveLength(2);
      expect(full.ctx.store.listIncarnations({ status: "open" })).toEqual([]);
    } finally {
      full.cleanup();
    }
  });

  it("an ask failure is recorded as an error; a usage limit pauses and records nothing", async () => {
    registeredWindow(w, "performance");
    const [q1, q2] = w.ctx.scope.questions;
    let n = 0;
    w.fake.reply = (method) => {
      if (method === "fork") return { text: "READY" };
      n += 1;
      if (n === 1) {
        return {
          isError: true,
          errorKind: "timeout",
          errorMessage: "timed out after 1200000 ms",
          usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
        };
      }
      return {
        isError: true,
        errorKind: "failed",
        errorMessage: "Claude AI usage limit reached|1765000000",
      };
    };
    await expect(answerA0(w.ctx, 1)).rejects.toBeInstanceOf(PausedError);
    expect(answers()).toEqual([
      {
        arm: "A0",
        rep: 1,
        qid: q1.id,
        candidate: null,
        error: "ask failed: timed out after 1200000 ms",
        errorKind: "timeout",
        durationMs: expect.any(Number),
        attempt: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ]);
    // The paused question's incarnation is released and its fork discarded all the same.
    expect(openIncarnations()).toEqual([]);
    expect(w.fake.discarded).toHaveLength(2);
    expect(pendingQuestions(w.ctx, "A0", 1)[0].id).toBe(q2.id);
  });

  it("a window too big for its copy is A0's miss: recorded with its reason, never a pause", async () => {
    registeredWindow(w, "performance");
    const [q] = w.ctx.scope.questions;
    w.ctx.scope = { ...w.ctx.scope, questions: [q] };
    w.fake.script("fork", {
      isError: true,
      errorKind: "context-full",
      errorMessage: "Prompt is too long",
      usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
    });
    await answerA0(w.ctx, 1);
    expect(answers()).toMatchObject([
      { qid: q.id, candidate: null, errorKind: "context-full", reason: "context full" },
    ]);
    expect(answers()[0].error).toMatch(/^open failed: .*context full/);
  });

  it("a rerun skips recorded questions", async () => {
    registeredWindow(w, "performance");
    const qs = w.ctx.scope.questions;
    for (const q of qs.slice(0, 3)) {
      recordAnswer(w.ctx, {
        arm: "A0",
        rep: 1,
        qid: q.id,
        candidate: "earlier",
        error: null,
        errorKind: null,
        durationMs: 1,
        attempt: "earlier",
      });
    }
    // Another arm's or rep's records do not count.
    recordAnswer(w.ctx, {
      arm: "C",
      rep: 1,
      qid: qs[3].id,
      candidate: "c",
      error: null,
      errorKind: null,
      durationMs: 1,
      attempt: "c",
    });
    w.fake.reply = windowsAnswer;
    await answerA0(w.ctx, 1);
    expect(w.fake.prompts("resume")).toEqual(qs.slice(3).map((q) => `Question: ${q.question}`));
    const a0 = answers().filter((r) => r.arm === "A0");
    expect(a0.map((r) => r.qid)).toEqual(qs.map((q) => q.id));
    expect(pendingQuestions(w.ctx, "A0", 1)).toEqual([]);
    expect(pendingQuestions(w.ctx, "A0", 2)).toHaveLength(qs.length);
  });

  it("never reuses a copy a killed run left open: it is released before the question", async () => {
    const window = registeredWindow(w, "performance");
    w.ctx.store.addIncarnation({
      handle: "inc_stale",
      windowId: window.id,
      forkSessionId: "fork-stale",
      ownerSessionId: "bench-a0",
      cwd: window.cwd,
      status: "open",
      openedAt: 1,
      lastUsedAt: 1,
    });
    w.ctx.scope = { ...w.ctx.scope, questions: w.ctx.scope.questions.slice(0, 1) };
    w.fake.reply = windowsAnswer;
    await answerA0(w.ctx, 1);
    expect(w.fake.discarded[0]).toBe("fork-stale");
    expect(w.fake.calls.filter((c) => c.method === "fork")).toHaveLength(1);
    expect(w.ctx.store.getIncarnation("inc_stale")?.status).toBe("released");
  });

  it("holds every turn of an answer to the per-answer limit (P19), then times out without running", async () => {
    const inner = new BenchFake(w.tmp);
    const seen: Array<number | undefined> = [];
    inner.reply = (_m, o) => {
      seen.push((o as RunOptions).timeoutMs);
      return {};
    };
    const now = Date.now();
    const budget = new AnswerBudget(inner, now + 5 * 60_000, LIMITS.incarnation.timeoutMs);
    await budget.resume({ sessionId: "s", cwd: w.tmp, prompt: "p", tools: [] });
    const roomy = new AnswerBudget(inner, now + 60 * 60_000, LIMITS.incarnation.timeoutMs);
    await roomy.resume({ sessionId: "s", cwd: w.tmp, prompt: "p", tools: [] });
    expect(seen[0]).toBeLessThanOrEqual(5 * 60_000);
    expect(seen[0]).toBeGreaterThan(4 * 60_000);
    expect(seen[1]).toBe(LIMITS.incarnation.timeoutMs);
    const spent = new AnswerBudget(inner, now - 1, LIMITS.incarnation.timeoutMs);
    const r = await spent.fork({ sessionId: "s", cwd: w.tmp, prompt: "p", tools: [] });
    expect(r).toMatchObject({ isError: true, errorKind: "timeout", sessionId: "" });
    expect(r.errorMessage).toMatch(/per-answer limit/);
    expect(spent.lastErrorKind).toBe("timeout");
    expect(inner.calls).toHaveLength(2);
  });
});
