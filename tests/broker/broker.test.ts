import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../../src/broker/broker";
import { ANSWER_SCHEMA, askPrompt, consultInstruction, openPrompt } from "../../src/broker/prompts";
import { DEFAULT_CONFIG } from "../../src/core/config";
import { indexDbPath, windowDir } from "../../src/core/paths";
import type { Card, WindowRecord } from "../../src/core/types";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";
import { READ_TOOLS, type RunOptions } from "../../src/runtime/types";
import { findTranscript } from "../../src/transcript/transcript";
import { FAKE_REPLY, FakeRuntime } from "../helpers/fake-runtime";
import { withTimeZone } from "../helpers/tz";

const MINUTE = 60_000;
const OWNER = "main-1";
const NAME = "billing-payouts";
const TRANSCRIPT = '{"type":"user","message":"saved window"}\n';
// Built from parts so no scanner mistakes this test for a leaked token.
const TOKEN = ["gh", "p_", "FAKEfakeFAKEfake01234567890123456789"].join("");

function makeCard(name: string): Card {
  return {
    name,
    summary: "How the seller payout job credits refunds.",
    covers: ["payout calc", "refund ledger"],
    notCovered: ["tax rules"],
    keyEntities: ["PayoutJob"],
    sources: [{ repo: "/repo", commit: "abc123", paths: ["src/payout.ts"] }],
    tokenSize: 410000,
    model: "claude-window-model",
    compacted: false,
    preCompactionTokens: null,
    checkQuestions: [{ q: "Where are payouts computed?", a: "src/payout.ts" }],
    lineage: { parentId: null, recipe: null, sourceSessionId: "src-1" },
    owner: "rick",
    visibility: "private",
    collection: "default",
  };
}

describe("Broker", () => {
  let tmp: string;
  let home: string;
  let projects: string;
  let repo: string;
  let db: DatabaseSync;
  let store: IndexStore;
  let runtime: FakeRuntime;
  let clock: number;
  /** The main session's current id: tests change it to stand for /clear. */
  let owner: string;
  let broker: Broker;
  let win: WindowRecord;

  const brokerFor = (ownerSessionId: string) =>
    new Broker({
      store,
      runtime,
      config: DEFAULT_CONFIG,
      home,
      ownerSessionId: () => ownerSessionId,
      now: () => clock,
    });
  const resumedIds = () =>
    runtime.calls.flatMap((call) => (call.method === "resume" ? [call.options.sessionId] : []));
  const discarded = () =>
    runtime.calls.flatMap((call) => (call.method === "discard" ? [call.sessionId] : []));
  const statusOf = (handle: string) => store.getIncarnation(handle)?.status;

  beforeEach(() => {
    // A temporary SIBYL_HOME and a temporary Claude projects root: nothing touches the real ones.
    tmp = mkdtempSync(join(tmpdir(), "sibyl-broker-"));
    home = join(tmp, "sibyl-home");
    projects = join(tmp, "claude", "projects");
    repo = join(tmp, "repo");
    mkdirSync(repo);
    db = openDb(indexDbPath(home));
    store = new IndexStore(db);
    runtime = new FakeRuntime();
    clock = Date.parse("2026-12-08T12:00:00.000Z");
    win = {
      id: "win_0a1b2c3d",
      kind: "captured",
      status: "active",
      card: makeCard(NAME),
      sessionId: "win-session",
      transcriptPath: join(projects, "-repo", "win-session.jsonl"),
      cwd: repo,
      createdAt: "2026-12-08T10:00:00.000Z",
      refreshedAt: "2026-12-08T10:00:00.000Z",
    };
    store.addWindow(win);
    // The window's live transcript, and the backup registration keeps in the window store.
    for (const path of [win.transcriptPath, join(windowDir(home, win.id), "session.jsonl")]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, TRANSCRIPT);
    }
    owner = OWNER;
    broker = new Broker({
      store,
      runtime,
      config: DEFAULT_CONFIG,
      home,
      ownerSessionId: () => owner,
      now: () => clock,
    });
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("open", () => {
    it("dates the snapshot in the user's time zone", async () => {
      // The window was refreshed at 10:00 UTC on 8 December: already 9 December at UTC+14.
      await withTimeZone("Pacific/Kiritimati", () => broker.open(NAME));
      expect(runtime.calls[0]).toMatchObject({
        method: "fork",
        options: { prompt: openPrompt(win.card, "2026-12-09") },
      });
    });

    it("forks the window session read-only, on its model, with the consult instruction", async () => {
      const opened = await broker.open(NAME);

      expect(opened).toEqual({
        handle: expect.stringMatching(/^inc_[0-9a-f]{8}$/),
        window: NAME,
        tokens: 410000,
      });
      expect(runtime.calls).toEqual([
        {
          method: "fork",
          options: {
            sessionId: "win-session",
            cwd: repo,
            prompt: openPrompt(win.card, "2026-12-08"),
            tools: READ_TOOLS,
            jsonSchema: ANSWER_SCHEMA,
            model: "claude-window-model",
          },
        },
      ]);
      expect(store.getIncarnation(opened.handle)).toEqual({
        handle: opened.handle,
        windowId: win.id,
        forkSessionId: "fork-1",
        ownerSessionId: OWNER,
        cwd: repo,
        status: "open",
        openedAt: clock,
        lastUsedAt: clock,
      });
      expect(store.getSessionStates(OWNER).get(win.id)).toEqual({
        state: "opened",
        untilPrompt: null,
      });
    });

    it("sends the consult instruction as the first user turn, so every later turn keeps it", () => {
      // --append-system-prompt has no effect with --resume, and is not kept in the transcript.
      const prompt = openPrompt(win.card, "2026-12-08");
      expect(prompt.startsWith(consultInstruction(win.card, "2026-12-08"))).toBe(true);
      expect(prompt).toContain(`saved context window "${NAME}" (snapshot taken 2026-12-08)`);
      expect(prompt).toContain("set outOfScope to true");
      expect(prompt).toContain("Cite where each claim comes from");
      expect(prompt).toContain("You cannot change anything");
      // The open turn replies in ANSWER_SCHEMA too: the same --json-schema as every ask.
      expect(prompt).toContain('answer "READY"');
    });

    it("sends the open turn and every ask with one request configuration", async () => {
      // The tools (and the tool --json-schema adds) start the cached prompt prefix: a turn sent
      // with others misses the cache and writes the whole window again (consult-cache fix).
      const { handle } = await broker.open(NAME);
      await broker.ask(handle, "Why do refunds post twice?");
      await broker.ask(handle, "Where is the ledger?");

      const turns = runtime.calls.flatMap((call) =>
        call.method === "fork" || call.method === "resume" ? [call] : [],
      );
      expect(turns.map((turn) => turn.method)).toEqual(["fork", "resume", "resume"]);
      const configs = turns.map(({ options: { sessionId, prompt, ...rest } }) => rest);
      // Exact on purpose: a tripwire that also fails if a turn adds timeoutMs, signal or any option.
      expect(configs[0]).toEqual({
        cwd: repo,
        tools: READ_TOOLS,
        jsonSchema: ANSWER_SCHEMA,
        model: "claude-window-model",
      });
      for (const config of configs.slice(1)) expect(config).toEqual(configs[0]);
    });

    it("keeps the fork when the open turn gave no structured reply: open has no use for it", async () => {
      runtime.script("fork", {
        isError: true,
        errorKind: "no-structured-output",
        errorMessage: "Failed to provide valid structured output after maximum retries",
        sessionId: "fork-1",
      });

      const opened = await broker.open(NAME);

      expect(store.getIncarnation(opened.handle)).toMatchObject({
        forkSessionId: "fork-1",
        status: "open",
      });
      expect(store.getSessionStates(OWNER).get(win.id)?.state).toBe("opened");
      expect(discarded()).toEqual([]);
    });

    it("rejects an open with no structured reply when the fork reported no id", async () => {
      runtime.script("fork", {
        isError: true,
        errorKind: "no-structured-output",
        errorMessage: "Failed to provide valid structured output after maximum retries",
        sessionId: "",
      });

      await expect(broker.open(NAME)).rejects.toThrow(
        "open failed: Failed to provide valid structured output after maximum retries",
      );
      expect(store.listIncarnations({})).toEqual([]);
      expect(discarded()).toEqual([]);
    });

    it("rejects an open that times out, discards what the fork wrote, and keeps nothing", async () => {
      // The CLI runtime picks the fork's id up front, so a killed fork still reports it.
      runtime.script("fork", {
        isError: true,
        errorMessage: "timed out after 300000 ms",
        sessionId: "fork-1",
      });

      await expect(broker.open(NAME)).rejects.toThrow("open failed: timed out after 300000 ms");
      expect(store.listIncarnations({})).toEqual([]);
      expect(store.getSessionStates(OWNER).size).toBe(0);
      expect(discarded()).toEqual(["fork-1"]);
    });

    it("discards nothing when a failed fork reports no id", async () => {
      runtime.script("fork", { isError: true, errorMessage: "did not fork", sessionId: "" });

      await expect(broker.open(NAME)).rejects.toThrow("open failed: did not fork");
      expect(discarded()).toEqual([]);
    });

    it("never discards or hands out the window's own session as a fork", async () => {
      runtime.script(
        "fork",
        { sessionId: win.sessionId },
        { sessionId: win.sessionId, isError: true, errorMessage: "API error 529" },
      );

      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(broker.open(NAME)).rejects.toThrow(
          `open failed: the fork reported the window's own session id ${win.sessionId}`,
        );
      }
      expect(discarded()).toEqual([]);
      expect(store.listIncarnations({})).toEqual([]);
      expect(readFileSync(win.transcriptPath, "utf8")).toBe(TRANSCRIPT);
    });

    it("returns the open incarnation when this session opens the same window again", async () => {
      const first = await broker.open(NAME);
      const again = await broker.open(win.id);

      expect(again).toEqual(first);
      expect(runtime.calls.filter((call) => call.method === "fork")).toHaveLength(1);
      // Another session gets its own incarnation.
      expect((await brokerFor("main-2").open(NAME)).handle).not.toBe(first.handle);
    });

    it("says the window does not fit when the fork's context is full, and discards the fork", async () => {
      runtime.script("fork", {
        isError: true,
        errorMessage: "Prompt is too long",
        errorKind: "context-full",
        sessionId: "fork-1",
      });

      await expect(broker.open(NAME)).rejects.toThrow(
        "open failed: the window does not fit in a copy with compaction off (context full)",
      );
      expect(discarded()).toEqual(["fork-1"]);
      expect(store.listIncarnations({})).toEqual([]);
    });

    it("discards a failed fork that reported its id", async () => {
      runtime.fail("fork", "API error 529");

      await expect(broker.open(NAME)).rejects.toThrow("open failed: API error 529");
      expect(discarded()).toEqual(["fork-1"]);
      expect(store.listIncarnations({})).toEqual([]);
    });

    it("rejects a window whose working directory is gone, before running anything", async () => {
      rmSync(repo, { recursive: true });

      await expect(broker.open(NAME)).rejects.toThrow(`working directory missing: ${repo}`);
      expect(runtime.calls).toEqual([]);
      expect(store.listIncarnations({})).toEqual([]);
    });

    it("restores a cleaned-up window transcript from the backup before forking", async () => {
      rmSync(dirname(win.transcriptPath), { recursive: true });
      const fork = runtime.fork.bind(runtime);
      let presentAtFork = false;
      runtime.fork = (options: RunOptions) => {
        presentAtFork = existsSync(win.transcriptPath);
        return fork(options);
      };

      await broker.open(NAME);

      expect(presentAtFork).toBe(true);
      expect(findTranscript(win.sessionId, projects)).toBe(win.transcriptPath);
      expect(readFileSync(win.transcriptPath, "utf8")).toBe(TRANSCRIPT);
    });

    it("restores the window transcript from the backup when it changed since registration", async () => {
      // A window is immutable: e.g. the user resumed its session by hand and added a turn.
      appendFileSync(win.transcriptPath, '{"type":"user","message":"later turn"}\n');
      const fork = runtime.fork.bind(runtime);
      let atFork = "";
      runtime.fork = (options: RunOptions) => {
        atFork = readFileSync(win.transcriptPath, "utf8");
        return fork(options);
      };

      await broker.open(NAME);

      expect(atFork).toBe(TRANSCRIPT);
    });

    it("rejects an unknown or inactive window without running anything", async () => {
      store.addWindow({ ...win, id: "win_stale001", status: "stale", card: makeCard("old-one") });

      await expect(broker.open("no-such-window")).rejects.toThrow("unknown window: no-such-window");
      await expect(broker.open("old-one")).rejects.toThrow("window old-one is stale, not active");
      expect(runtime.calls).toEqual([]);
    });
  });

  describe("ask", () => {
    it("resumes the fork, never the window session", async () => {
      const { handle } = await broker.open(NAME);

      await broker.ask(handle, "Why do refunds post twice?");

      expect(runtime.calls[1]).toEqual({
        method: "resume",
        options: {
          sessionId: "fork-1",
          cwd: repo,
          prompt: askPrompt("Why do refunds post twice?"),
          tools: READ_TOOLS,
          jsonSchema: ANSWER_SCHEMA,
          model: "claude-window-model",
        },
      });
      expect(resumedIds()).not.toContain(win.sessionId);
    });

    it("marks the question as one, so a leading / is never run as a slash command", () => {
      expect(askPrompt("/clear everything")).toBe("Question: /clear everything");
    });

    it("maps structured output to an Answer", async () => {
      const { handle } = await broker.open(NAME);
      runtime.script("resume", {
        text: "the same answer as JSON text",
        structured: {
          answer: "The refund ledger is credited twice.",
          citations: ["src/payout.ts", "from session"],
          confidence: "high",
          outOfScope: false,
        },
      });

      expect(await broker.ask(handle, "Why?")).toEqual({
        answer: "The refund ledger is credited twice.",
        citations: ["src/payout.ts", "from session"],
        confidence: "high",
        outOfScope: false,
        truncated: false,
      });
    });

    it("falls back to the reply text at low confidence when structured output is missing or invalid", async () => {
      const { handle } = await broker.open(NAME);
      runtime.script(
        "resume",
        { text: "plain reply" },
        { text: "wrong shape", structured: { answer: "x", citations: [], confidence: "sure" } },
      );
      const fallback = (answer: string) => ({
        answer,
        citations: [],
        confidence: "low",
        outOfScope: false,
        truncated: false,
      });

      expect(await broker.ask(handle, "one")).toEqual(fallback("plain reply"));
      expect(await broker.ask(handle, "two")).toEqual(fallback("wrong shape"));
      expect(await broker.ask(handle, "three")).toEqual(fallback(FAKE_REPLY));
    });

    it("rejects a reply with no answer at all", async () => {
      const { handle } = await broker.open(NAME);
      runtime.script("resume", { text: "  " }, { text: "", structured: { answer: "" } });

      await expect(broker.ask(handle, "one")).rejects.toThrow(
        "ask failed: the incarnation returned no answer",
      );
      await expect(broker.ask(handle, "two")).rejects.toThrow(
        "ask failed: the incarnation returned no answer",
      );
    });

    it("cuts an answer over maxAnswerChars and flags it truncated", async () => {
      const { handle } = await broker.open(NAME);
      runtime.script("resume", {
        structured: {
          answer: "x".repeat(9000),
          citations: [],
          confidence: "medium",
          outOfScope: false,
        },
      });

      const answer = await broker.ask(handle, "Tell me everything.");

      expect(answer.answer).toBe("x".repeat(8000));
      expect(answer.truncated).toBe(true);
    });

    it("caps the citations too: the whole reply stays within maxAnswerChars", async () => {
      const { handle } = await broker.open(NAME);
      const citations = Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(1000, "c"));
      runtime.script(
        "resume",
        { structured: { answer: "short", citations, confidence: "high", outOfScope: false } },
        {
          structured: {
            answer: "a".repeat(7900),
            citations: ["src/payout.ts", "b".repeat(150)],
            confidence: "high",
            outOfScope: false,
          },
        },
        {
          structured: {
            answer: "fits",
            citations: ["src/payout.ts", "from session"],
            confidence: "high",
            outOfScope: false,
          },
        },
      );
      const size = (a: { answer: string; citations: string[] }) =>
        a.answer.length + a.citations.reduce((n, c) => n + c.length, 0);

      const many = await broker.ask(handle, "one");
      expect(many.answer).toBe("short");
      expect(many.citations.length).toBeLessThanOrEqual(20);
      for (const citation of many.citations) expect(citation.length).toBeLessThanOrEqual(200);
      expect(many.truncated).toBe(true);
      expect(size(many)).toBeLessThanOrEqual(DEFAULT_CONFIG.maxAnswerChars);

      // The answer comes first; citations fill what is left of the cap.
      const long = await broker.ask(handle, "two");
      expect(long.answer).toBe("a".repeat(7900));
      expect(long.citations).toEqual(["src/payout.ts"]);
      expect(long.truncated).toBe(true);
      expect(size(long)).toBeLessThanOrEqual(DEFAULT_CONFIG.maxAnswerChars);

      expect(await broker.ask(handle, "three")).toMatchObject({
        citations: ["src/payout.ts", "from session"],
        truncated: false,
      });
    });

    it("redacts any secret the incarnation repeats, in the answer and the citations", async () => {
      const { handle } = await broker.open(NAME);
      runtime.script("resume", {
        structured: {
          answer: `It pushes with ${TOKEN}.`,
          citations: [`deploy.sh: git push https://${TOKEN}@github.com`],
          confidence: "high",
          outOfScope: false,
        },
      });

      const answer = await broker.ask(handle, "How does it push?");

      expect(JSON.stringify(answer)).not.toContain(TOKEN);
      expect(answer.answer).toBe("It pushes with [REDACTED:github-token].");
    });

    it("rejects a question when the window's working directory is gone, before running anything", async () => {
      const { handle } = await broker.open(NAME);
      rmSync(repo, { recursive: true });

      await expect(broker.ask(handle, "q")).rejects.toThrow(`working directory missing: ${repo}`);
      expect(resumedIds()).toEqual([]);
    });

    it("rejects unknown, other-owner and attached handles without running anything", async () => {
      await expect(broker.ask("inc_00000000", "q")).rejects.toThrow("unknown handle");
      const { handle } = await broker.open(NAME);
      await expect(brokerFor("main-2").ask(handle, "q")).rejects.toThrow(
        "handle belongs to another session",
      );
      broker.attach(handle);
      await expect(broker.ask(handle, "q")).rejects.toThrow(
        "attached to a terminal; talk to it there",
      );
      expect(resumedIds()).toEqual([]);
    });

    it("rejects a failed turn", async () => {
      const { handle } = await broker.open(NAME);
      runtime.fail("resume", "timed out after 300000 ms");

      await expect(broker.ask(handle, "q")).rejects.toThrow(
        "ask failed: timed out after 300000 ms",
      );
      expect(store.getIncarnation(handle)?.forkSessionId).toBe("fork-1");
    });

    it("rejects a turn that gave no structured reply, unlike open", async () => {
      const { handle } = await broker.open(NAME);
      runtime.script("resume", {
        isError: true,
        errorKind: "no-structured-output",
        errorMessage: "Failed to provide valid structured output after maximum retries",
      });

      await expect(broker.ask(handle, "q")).rejects.toThrow(
        "ask failed: Failed to provide valid structured output after maximum retries",
      );
      expect(statusOf(handle)).toBe("open");
    });

    it("tells the caller to release a copy whose context is full", async () => {
      const { handle } = await broker.open(NAME);
      runtime.script("resume", {
        isError: true,
        errorMessage: "Prompt is too long",
        errorKind: "context-full",
      });

      await expect(broker.ask(handle, "q")).rejects.toThrow(
        "ask failed: this copy's context is full; release it first",
      );
      expect(statusOf(handle)).toBe("open");
    });

    it("stores a changed fork session id and resumes that id next time", async () => {
      const { handle } = await broker.open(NAME);
      runtime.script("resume", { sessionId: "fork-1-renewed" });

      await broker.ask(handle, "one");
      await broker.ask(handle, "two");

      expect(resumedIds()).toEqual(["fork-1", "fork-1-renewed"]);
      expect(store.getIncarnation(handle)?.forkSessionId).toBe("fork-1-renewed");
    });

    it("runs one turn at a time per handle", async () => {
      const { handle } = await broker.open(NAME);
      runtime.delayMs = 20;
      const events: string[] = [];
      const resume = runtime.resume.bind(runtime);
      runtime.resume = async (options: RunOptions) => {
        events.push(`start ${options.prompt}`);
        const result = await resume(options);
        events.push(`end ${options.prompt}`);
        return result;
      };

      await Promise.all([broker.ask(handle, "one"), broker.ask(handle, "two")]);

      expect(events).toEqual([
        `start ${askPrompt("one")}`,
        `end ${askPrompt("one")}`,
        `start ${askPrompt("two")}`,
        `end ${askPrompt("two")}`,
      ]);
    });
  });

  describe("release, attach and status", () => {
    it("follows the session's current id: /clear changes the owner between calls", async () => {
      const before = await broker.open(NAME);
      owner = "main-cleared";

      expect(broker.status()).toEqual([]);
      const message = `handle ${before.handle} was opened before /clear; reopen with open("${NAME}")`;
      await expect(broker.ask(before.handle, "q")).rejects.toThrow(message);
      await expect(broker.release(before.handle)).rejects.toThrow(message);
      expect(() => broker.attach(before.handle)).toThrow(message);

      const after = await broker.open(NAME);
      expect(after.handle).not.toBe(before.handle);
      expect(store.getIncarnation(after.handle)?.ownerSessionId).toBe("main-cleared");
      expect(store.getSessionStates("main-cleared").get(win.id)?.state).toBe("opened");
      expect(broker.status().map(({ handle }) => handle)).toEqual([after.handle]);
      await broker.ask(after.handle, "q");
      await broker.release(after.handle);
      expect(store.getSessionStates("main-cleared").get(win.id)?.state).toBe("cooldown");
    });

    it("release discards the fork and puts the window on the hook cooldown", async () => {
      store.bumpPrompt(OWNER);
      store.bumpPrompt(OWNER);
      const { handle } = await broker.open(NAME);

      await broker.release(handle);

      expect(discarded()).toEqual(["fork-1"]);
      expect(statusOf(handle)).toBe("released");
      // Released after prompt 2: held for the next cooldownPrompts prompts (3-7).
      expect(store.getSessionStates(OWNER).get(win.id)).toEqual({
        state: "cooldown",
        untilPrompt: 2 + DEFAULT_CONFIG.cooldownPrompts + 1,
      });
    });

    it("attach hands the incarnation to the user; releasing it then keeps the fork", async () => {
      const { handle } = await broker.open(NAME);

      expect(broker.attach(handle)).toBe(`fake-attach fork-1 in ${repo}`);
      expect(statusOf(handle)).toBe("attached");

      await broker.release(handle);
      expect(discarded()).toEqual([]);
      expect(statusOf(handle)).toBe("released");
    });

    it("status lists this session's open and attached incarnations with idle minutes", async () => {
      const released = await broker.open(NAME);
      await broker.release(released.handle);
      const attached = await broker.open(NAME);
      broker.attach(attached.handle);
      clock += 5 * MINUTE;
      // The attached incarnation is the user's now, so opening the window again starts another.
      const open = await broker.open(NAME);
      await brokerFor("main-2").open(NAME);
      clock += 2 * MINUTE + 30_000;

      expect(broker.status()).toEqual([
        { handle: attached.handle, window: NAME, status: "attached", idleMinutes: 7 },
        { handle: open.handle, window: NAME, status: "open", idleMinutes: 2 },
      ]);
    });
  });

  describe("sweep", () => {
    it("releases an incarnation idle over idleMinutes; asking it then says how to reopen", async () => {
      const { handle } = await broker.open(NAME);

      clock += 59 * MINUTE;
      expect(await broker.sweep()).toBe(0);
      expect(statusOf(handle)).toBe("open");

      clock += 2 * MINUTE;
      expect(await broker.sweep()).toBe(1);
      expect(discarded()).toEqual(["fork-1"]);
      await expect(broker.ask(handle, "q")).rejects.toThrow(
        `released (idle); reopen with open("${NAME}")`,
      );
    });

    it("never sweeps a turn in progress and counts idle time from the end of the last turn", async () => {
      const { handle } = await broker.open(NAME);
      clock += 59 * MINUTE;
      const resume = runtime.resume.bind(runtime);
      let sweptMidTurn = -1;
      runtime.resume = async (options: RunOptions) => {
        clock += 10 * MINUTE;
        // Another session's server runs its sweep while this turn is still going.
        sweptMidTurn = await brokerFor("main-2").sweep();
        return resume(options);
      };

      await broker.ask(handle, "a slow question");
      expect(sweptMidTurn).toBe(0);

      clock += 59 * MINUTE;
      expect(await broker.sweep()).toBe(0);
      expect(statusOf(handle)).toBe("open");
    });

    it("releases idle open incarnations of every session, never attached ones", async () => {
      const attached = await broker.open(NAME);
      broker.attach(attached.handle);
      const mine = await broker.open(NAME);
      const theirs = await brokerFor("main-2").open(NAME);
      clock += 61 * MINUTE;

      expect(await broker.sweep()).toBe(2);
      expect([mine, theirs, attached].map(({ handle }) => statusOf(handle))).toEqual([
        "released",
        "released",
        "attached",
      ]);
      expect(store.getSessionStates("main-2").get(win.id)?.state).toBe("cooldown");
    });

    it("goes on past an incarnation whose fork cannot be discarded", async () => {
      const stuck = await broker.open(NAME);
      const other = await brokerFor("main-2").open(NAME);
      const discard = runtime.discard.bind(runtime);
      runtime.discard = async (sessionId: string) => {
        if (sessionId === "fork-1") throw new Error("EACCES");
        return discard(sessionId);
      };
      clock += 61 * MINUTE;

      expect(await broker.sweep()).toBe(1);
      expect(statusOf(other.handle)).toBe("released");
      expect(discarded()).toEqual(["fork-2"]);
      // Still open, so the next sweep tries again rather than leaving its fork behind.
      expect(statusOf(stuck.handle)).toBe("open");
    });

    it("leaves an incarnation that was used after the sweep found it idle", async () => {
      const { handle } = await broker.open(NAME);
      clock += 61 * MINUTE;
      const list = store.listIncarnations.bind(store);
      store.listIncarnations = (filter) => {
        const found = list(filter);
        // Its owner asks it a question between the sweep's look and its release.
        store.touchIncarnation(handle, clock);
        return found;
      };

      expect(await broker.sweep()).toBe(0);
      expect(statusOf(handle)).toBe("open");
      expect(discarded()).toEqual([]);
    });
  });
});
