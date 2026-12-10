import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeterEntry, MeterTag } from "../../bench/src/harness/meter";
import { mcpConfigJson, QUESTION_RULES, QUESTION_TOOLS } from "../../bench/src/harness/runtimes";
import { questionPrompt, SMOKE_PROMPT } from "../../bench/src/prompts";
import { runnerGitDir } from "../../bench/src/run/layout";
import { type AnswerRecord, readJsonl } from "../../bench/src/run/state";
import { PausedError } from "../../bench/src/steps/context";
import { answerA, openedSpecialists, smokeCoordinator } from "../../bench/src/steps/coordinator";
import type { WindowRecord } from "../../src/core/types";
import {
  assistantLine,
  type FakeTurn,
  registeredWindow,
  removeTestCorpus,
  type StepWorld,
  stepWorld,
  toolLines,
  userLine,
} from "./step-fakes";

afterAll(removeTestCorpus);

let w: StepWorld;
let perf: WindowRecord;
beforeEach(() => {
  w = stepWorld("pilot");
  perf = registeredWindow(w, "performance");
});
afterEach(() => w.cleanup());

const answers = () => readJsonl<AnswerRecord>(w.l.files.answers);
const firstOnly = () => {
  w.ctx.scope = { ...w.ctx.scope, questions: w.ctx.scope.questions.slice(0, 1) };
  return w.ctx.scope.questions[0];
};
/** The MCP config the coordinator of the last `forRole` call was given, and its meter tag. */
const lastConfig = () => {
  const path = w.calls.at(-1)?.o.mcpConfig ?? "";
  const json = JSON.parse(readFileSync(path, "utf8"));
  return {
    path,
    json,
    tag: JSON.parse(json.mcpServers.sibyl.env.SIBYL_BENCH_METER_TAG) as MeterTag,
  };
};
/** A usage entry the MCP server would meter for an incarnation under `tag`. */
const serverEntry = (tag: MeterTag, errorMessage: string | null): MeterEntry => ({
  ...tag,
  at: new Date().toISOString(),
  method: "resume",
  sessionId: "fork-in-server",
  usage: { input: 1, cacheRead: 1, cacheCreation: 1, output: 1 },
  durationMs: 1,
  isError: errorMessage !== null,
  errorKind: errorMessage === null ? null : "failed",
  errorMessage,
});

describe("arm A", () => {
  it("starts the coordinator with the A prompt and an MCP config naming the bench server and this answer's tag", async () => {
    const q = firstOnly();
    const ws = w.l.ws.question("A", 1, q.id);
    let seen: { files: string[]; config: ReturnType<typeof lastConfig> } | undefined;
    w.fake.reply = (_m, o): FakeTurn => ({
      text: "Use the partial index.",
      effect: () => {
        seen = {
          files: readdirSync(o.cwd, { recursive: true, encoding: "utf8" }),
          config: lastConfig(),
        };
      },
      lines: toolLines("o1", "mcp__sibyl__open", { window: "performance-specialist" }, "ok"),
    });
    await answerA(w.ctx, 1);

    expect(w.calls.filter((c) => c.role === "coordinator").map((c) => c.cwd)).toEqual([ws]);
    const config = seen?.config;
    expect(config?.path).toBe(join(w.l.coord, `r1-${q.id}.mcp.json`));
    expect(config?.tag).toMatchObject({ phase: "answer", arm: "A", rep: 1, id: q.id });
    expect(config?.tag.attempt).toMatch(/^[0-9a-f-]{36}$/);
    expect(config?.json).toEqual(mcpConfigJson(w.l, config?.tag as MeterTag));
    expect(w.calls.find((c) => c.role === "coordinator")?.o.tag).toEqual(config?.tag);
    // The workspace holds the fixture only: no KB, no handoff, no transcript.
    expect(seen?.files).toContain("src/db/queries.ts");
    expect(seen?.files.some((p) => p.startsWith("kb") || p.startsWith("context"))).toBe(false);
    const start = w.fake.calls.find((c) => c.method === "start");
    expect(start?.method === "start" && start.options).toMatchObject({
      cwd: ws,
      prompt: questionPrompt("A", w.ctx.scope.team, q.question),
      tools: QUESTION_TOOLS,
      rules: QUESTION_RULES,
      claudeMd: false,
    });
    const id = start?.method === "start" ? start.options.newSessionId : undefined;
    expect(answers()).toEqual([
      {
        arm: "A",
        rep: 1,
        qid: q.id,
        candidate: "Use the partial index.",
        error: null,
        errorKind: null,
        durationMs: expect.any(Number),
        opened: ["performance"],
        leftovers: 0,
        attempt: config?.tag.attempt,
      },
    ]);
    expect(existsSync(join(w.l.dirs.transcripts, "A", "r1", `${q.id}.jsonl`))).toBe(true);
    expect(w.fake.discarded).toEqual([id]);
    expect(existsSync(ws)).toBe(false);
    expect(existsSync(runnerGitDir(w.l, ws))).toBe(false);
    expect(existsSync(config?.path ?? "")).toBe(false);
  });

  it("parses opened windows from the transcript, in order, once each, as specialists", () => {
    const data = registeredWindow(w, "data");
    const path = join(w.tmp, "coordinator.jsonl");
    const lines = [
      userLine("q"),
      ...toolLines("a", "mcp__sibyl__list", {}),
      ...toolLines("b", "mcp__sibyl__open", { window: "data-specialist" }),
      ...toolLines("c", "mcp__sibyl__open", { window: "nobody-specialist" }),
      ...toolLines("d", "mcp__sibyl__open", { window: perf.id }),
      ...toolLines("e", "mcp__sibyl__open", { window: data.card.name }),
      ...toolLines("f", "mcp__sibyl__open", { window: 7 }),
    ];
    appendFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    expect(openedSpecialists(path, w.ctx.state.windows)).toEqual(["data", "performance"]);
    expect(openedSpecialists(path, {})).toEqual([]);
  });

  it("counts only the opens that succeeded: a refused or failed open is not routing (m3)", () => {
    const data = registeredWindow(w, "data");
    const path = join(w.tmp, "coordinator-failed.jsonl");
    const lines = [
      userLine("q"),
      ...toolLines("a", "mcp__sibyl__open", { window: data.card.name }, "too many open", true),
      ...toolLines("b", "mcp__sibyl__open", { window: perf.id }, '{"handle":"h1"}'),
      // An open whose call never came back (cut off) has no result: not counted either.
      assistantLine("m-c", {
        type: "tool_use",
        id: "c",
        name: "mcp__sibyl__open",
        input: { window: data.card.name },
      }),
    ];
    appendFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    expect(openedSpecialists(path, w.ctx.state.windows)).toEqual(["performance"]);
  });

  it("releases incarnations the coordinator left open and discards their forks", async () => {
    const q = firstOnly();
    w.fake.reply = (): FakeTurn => ({
      text: "answered",
      // The coordinator's MCP server opened a copy and the coordinator never released it.
      effect: () =>
        w.ctx.store.addIncarnation({
          handle: "inc_left",
          windowId: perf.id,
          forkSessionId: "fork-left",
          ownerSessionId: "coordinator-session",
          cwd: perf.cwd,
          status: "open",
          openedAt: 1,
          lastUsedAt: 1,
        }),
    });
    await answerA(w.ctx, 1);
    expect(w.ctx.store.getIncarnation("inc_left")?.status).toBe("released");
    expect(w.fake.discarded).toContain("fork-left");
    expect(answers()).toMatchObject([{ qid: q.id, leftovers: 1, candidate: "answered" }]);
    expect(w.calls.some((c) => c.role === "incarnation")).toBe(true);
  });

  it("pauses without a record when the server metered a usage-limit error for this answer", async () => {
    const q = firstOnly();
    // An earlier, paused try's entry (another attempt) does not pause this one (P6).
    appendFileSync(
      w.l.files.usage,
      `${JSON.stringify(serverEntry({ phase: "answer", arm: "A", rep: 1, id: q.id, attempt: "old" }, "usage limit reached"))}\n`,
    );
    w.fake.reply = (): FakeTurn => ({
      text: "answered without the window",
      effect: () => {
        const { tag } = lastConfig();
        appendFileSync(
          w.l.files.usage,
          `${JSON.stringify(serverEntry(tag, "Claude AI usage limit reached|1765000000"))}\n`,
        );
        w.ctx.store.addIncarnation({
          handle: "inc_paused",
          windowId: perf.id,
          forkSessionId: "fork-paused",
          ownerSessionId: "coordinator-session",
          cwd: perf.cwd,
          status: "open",
          openedAt: 1,
          lastUsedAt: 1,
        });
      },
    });
    await expect(answerA(w.ctx, 1)).rejects.toBeInstanceOf(PausedError);
    expect(answers()).toEqual([]);
    // The pause path still releases, discards and removes (P9).
    expect(w.ctx.store.getIncarnation("inc_paused")?.status).toBe("released");
    const start = w.fake.calls.find((c) => c.method === "start");
    const id = start?.method === "start" ? start.options.newSessionId : "";
    expect(w.fake.discarded).toEqual(expect.arrayContaining(["fork-paused", id]));
    expect(existsSync(w.l.ws.question("A", 1, q.id))).toBe(false);
    expect(readdirSync(w.l.coord)).toEqual([]);
    expect(existsSync(join(w.l.dirs.transcripts, "A", "r1", `${q.id}.jsonl`))).toBe(false);

    // The rerun answers it: the old attempts' entries are not this one's.
    w.fake.reply = () => ({ text: "answered" });
    await answerA(w.ctx, 1);
    expect(answers()).toMatchObject([{ qid: q.id, candidate: "answered" }]);
  });

  it("a coordinator the runner timed out is recorded, its server's zero-usage entries no pause (R1)", async () => {
    const q = firstOnly();
    w.fake.reply = (): FakeTurn => ({
      isError: true,
      errorKind: "timeout",
      errorMessage: "timed out after 1800000 ms",
      usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
      effect: () => {
        // An incarnation cut off as the runner killed the coordinator: no usage reported.
        const entry = serverEntry(lastConfig().tag, "claude exited with signal SIGTERM");
        appendFileSync(
          w.l.files.usage,
          `${JSON.stringify({ ...entry, usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 } })}\n`,
        );
      },
    });
    await answerA(w.ctx, 1);
    expect(answers()).toMatchObject([{ qid: q.id, candidate: null, errorKind: "timeout" }]);
  });

  it("A's duration is its coordinator's session alone, as B's, C's and D's are (u1)", async () => {
    firstOnly();
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const store = w.ctx.store;
    // Work before the coordinator starts (releasing a killed run's copies) takes 10 s here.
    const list = store.listIncarnations.bind(store);
    store.listIncarnations = (filter) => {
      clock += 10_000;
      return list(filter);
    };
    w.fake.reply = (): FakeTurn => ({
      text: "answered",
      effect: () => {
        clock += 3_000;
      },
    });
    try {
      await answerA(w.ctx, 1);
    } finally {
      now.mockRestore();
    }
    expect(answers()[0].durationMs).toBe(3_000);
  });

  it("smoke passes when the reply names every window, and throws otherwise", async () => {
    w.fake.script("start", { text: "performance-specialist\n" });
    await smokeCoordinator(w.ctx);
    const [start] = w.fake.calls;
    expect(start.method === "start" && start.options.prompt).toBe(SMOKE_PROMPT);
    expect(w.calls[0]).toMatchObject({ role: "coordinator", o: { tag: { phase: "smoke" } } });
    expect(readdirSync(w.l.coord)).toEqual([]);

    w.fake.script("start", { text: "I could not find any sibyl tools." });
    await expect(smokeCoordinator(w.ctx)).rejects.toThrow(
      "arm A smoke failed: the coordinator could not reach the sibyl tools: I could not find any sibyl tools.",
    );
    w.fake.script("start", { isError: true, errorKind: "failed", errorMessage: "MCP error" });
    await expect(smokeCoordinator(w.ctx)).rejects.toThrow(/arm A smoke failed: .*MCP error/);
    expect(answers()).toEqual([]);
  });
});
