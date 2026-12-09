import { describe, expect, it } from "vitest";
import type { RunOptions } from "../../src/runtime/types";
import { FAKE_REPLY, FakeRuntime } from "./fake-runtime";

const options = (sessionId: string): RunOptions => ({
  sessionId,
  cwd: "/repo/a",
  prompt: "Hi",
  tools: [],
});

describe("FakeRuntime", () => {
  it("numbers forks fork-1, fork-2, … and resumes keep the session id", async () => {
    const runtime = new FakeRuntime();
    expect((await runtime.fork(options("win-1"))).sessionId).toBe("fork-1");
    expect((await runtime.fork(options("win-1"))).sessionId).toBe("fork-2");
    const resumed = await runtime.resume(options("fork-1"));
    expect(resumed).toMatchObject({ sessionId: "fork-1", isError: false, errorMessage: null });
  });

  it("records fork, resume and discard calls in order", async () => {
    const runtime = new FakeRuntime();
    await runtime.fork(options("win-1"));
    await runtime.resume(options("fork-1"));
    await runtime.discard("fork-1");
    expect(runtime.calls).toEqual([
      { method: "fork", options: options("win-1") },
      { method: "resume", options: options("fork-1") },
      { method: "discard", sessionId: "fork-1" },
    ]);
  });

  it("returns scripted results per method, in order, then the default", async () => {
    const runtime = new FakeRuntime()
      .script("resume", { structured: { answer: "first" } }, { text: "second" })
      .script("fork", { text: "READY" });
    expect((await runtime.fork(options("win-1"))).text).toBe("READY");
    expect((await runtime.resume(options("fork-1"))).structured).toEqual({ answer: "first" });
    expect((await runtime.resume(options("fork-1"))).text).toBe("second");
    expect(await runtime.resume(options("fork-1"))).toMatchObject({
      text: FAKE_REPLY,
      structured: null,
    });
  });

  it("injects a failure into the next call of a method", async () => {
    const runtime = new FakeRuntime().fail("fork", "timed out after 10 ms");
    const failed = await runtime.fork(options("win-1"));
    expect(failed).toMatchObject({ isError: true, errorMessage: "timed out after 10 ms" });
    expect((await runtime.fork(options("win-1"))).isError).toBe(false);
  });

  it("delays each run by delayMs", async () => {
    const runtime = new FakeRuntime({ delayMs: 30 });
    let settled = false;
    const pending = runtime.resume(options("fork-1")).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    expect(runtime.calls).toHaveLength(1);
    await pending;
    expect(settled).toBe(true);
  });
});

describe("FakeRuntime, Phase 2", () => {
  it("numbers starts start-1, start-2, … unless newSessionId is given", async () => {
    const runtime = new FakeRuntime();
    const start = { cwd: "/repo/a", prompt: "Hi", tools: [] };
    expect((await runtime.start(start)).sessionId).toBe("start-1");
    expect((await runtime.start({ ...start, newSessionId: "s-new" })).sessionId).toBe("s-new");
    expect((await runtime.start(start)).sessionId).toBe("start-3");
  });

  it("honours newSessionId on fork", async () => {
    const runtime = new FakeRuntime();
    expect((await runtime.fork({ ...options("win-1"), newSessionId: "f-new" })).sessionId).toBe(
      "f-new",
    );
  });

  it("judges with an empty session id, and scripts start and judge", async () => {
    const runtime = new FakeRuntime()
      .script("start", { text: "BUILT" })
      .script("judge", { structured: { grades: [] } });
    const judge = { systemPrompt: "s", prompt: "p", jsonSchema: {} };
    expect((await runtime.start({ cwd: "/r", prompt: "Hi", tools: [] })).text).toBe("BUILT");
    const judged = await runtime.judge(judge);
    expect(judged).toMatchObject({ sessionId: "", structured: { grades: [] } });
    expect(runtime.calls.map((call) => call.method)).toEqual(["start", "judge"]);
    expect(runtime.calls[1]).toEqual({ method: "judge", options: judge });
  });

  it("gives default results with no error kind and no denials", async () => {
    const runtime = new FakeRuntime();
    expect(await runtime.resume(options("fork-1"))).toMatchObject({
      errorKind: null,
      permissionDenials: [],
    });
    const failed = await new FakeRuntime().fail("resume").resume(options("fork-1"));
    expect(failed).toMatchObject({ isError: true, errorKind: "failed" });
  });

  it("a hanging call resolves as aborted once its signal aborts, and records the signal", async () => {
    const runtime = new FakeRuntime().script("fork", { hang: true });
    const controller = new AbortController();
    let settled = false;
    const pending = runtime.fork({ ...options("win-1"), signal: controller.signal }).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(runtime.calls[0]).toMatchObject({
      method: "fork",
      options: { signal: controller.signal },
    });
    controller.abort();
    expect(await pending).toMatchObject({
      isError: true,
      errorKind: "aborted",
      sessionId: "fork-1",
    });
  });

  it("a hanging call whose signal is already aborted resolves at once", async () => {
    const runtime = new FakeRuntime().script("judge", { hang: true });
    const controller = new AbortController();
    controller.abort();
    const judged = await runtime.judge({
      systemPrompt: "s",
      prompt: "p",
      jsonSchema: {},
      signal: controller.signal,
    });
    expect(judged).toMatchObject({ isError: true, errorKind: "aborted" });
  });
});
