import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/config";
import { indexDbPath, launchStatePath } from "../../src/core/paths";
import type { Card, Incarnation } from "../../src/core/types";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";
import { commit, initRepo } from "../helpers/git-repo";
import { fixtureCards, makeWindow } from "../helpers/windows";

/** Built from the current source before every run by tests/global-setup.ts. */
const HOOK = fileURLToPath(new URL("../../dist/hook.js", import.meta.url));
const SESSION = "main-1";
const PAYOUT_PROMPT = "Why does the seller payout job double-count refunds?";
const PAYOUT_CARD: Partial<Card> = {
  name: "seller-payouts",
  summary: "How the nightly seller payout job computes commissions and credits refunds.",
  covers: ["payout calculation", "refund ledger", "Stripe webhooks"],
  keyEntities: ["PayoutJob", "seller", "payout"],
};
/** The hook's whole budget per prompt (global constraints). */
const BUDGET_MS = 200;

interface HookRun {
  status: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

describe("hook (dist/hook.js)", () => {
  let tmp: string;
  let home: string;
  let claudeDir: string;
  let repo: string;
  let snapshot: string;
  let db: DatabaseSync;
  let store: IndexStore;

  /** An env with a temporary data home and Claude config dir, and no session of its own. */
  const hookEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SIBYL_HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      ...extra,
    };
    for (const name of [
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_PID",
      "CLAUDE_PROJECT_DIR",
      "SIBYL_INCARNATION",
    ]) {
      if (!(name in extra)) delete env[name];
    }
    return env;
  };

  const runHook = (event: string, input: object | string, env = hookEnv()): HookRun => {
    const started = performance.now();
    const result = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", HOOK, event],
      {
        input: typeof input === "string" ? input : JSON.stringify(input),
        env,
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      ms: performance.now() - started,
    };
  };

  const promptInput = (prompt: string, sessionId = SESSION) => ({
    session_id: sessionId,
    transcript_path: join(claudeDir, "projects", "-repo", `${sessionId}.jsonl`),
    cwd: repo,
    hook_event_name: "UserPromptSubmit",
    prompt,
  });

  /** Adds a window whose source is the temporary repo at its first commit. */
  const addWindow = (id: string, card: Partial<Card>) =>
    store.addWindow(
      makeWindow(id, { ...card, sources: [{ repo, commit: snapshot, paths: [] }] }, { cwd: repo }),
    );

  /** The additionalContext of a UserPromptSubmit reply. */
  const contextOf = (run: HookRun): string => {
    const output = JSON.parse(run.stdout);
    expect(output.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    return output.hookSpecificOutput.additionalContext;
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "sibyl-hook-"));
    home = join(tmp, "sibyl-home");
    claudeDir = join(tmp, "claude");
    repo = join(tmp, "repo");
    mkdirSync(repo);
    initRepo(repo);
    snapshot = commit(repo, "snapshot");
    commit(repo, "later 1");
    commit(repo, "later 2");
    db = openDb(indexDbPath(home));
    store = new IndexStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("user-prompt-submit", () => {
    beforeEach(() => addWindow("win_pay", PAYOUT_CARD));

    it("suggests a matching window with its staleness and puts it on cooldown", () => {
      const run = runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT));
      expect(run.status).toBe(0);
      const context = contextOf(run);
      expect(context).toContain("- seller-payouts (captured, refreshed 2026-12-08, 410K tokens");
      expect(context).toContain("repo moved 2 commits since snapshot");
      // Injected at prompt 1, held for the next cooldownPrompts prompts (2-6).
      expect(store.getSessionStates(SESSION).get("win_pay")).toEqual({
        state: "cooldown",
        untilPrompt: 1 + DEFAULT_CONFIG.cooldownPrompts + 1,
      });
    });

    it("stays quiet when the same prompt comes again during the cooldown", () => {
      expect(contextOf(runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT)))).toContain(
        "seller-payouts",
      );
      const again = runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT));
      expect(again).toMatchObject({ status: 0, stdout: "" });
      expect(store.promptCount(SESSION)).toBe(2);
    });

    it("suggests the window again only after the next cooldownPrompts prompts", () => {
      expect(contextOf(runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT)))).toContain(
        "seller-payouts",
      );
      for (let held = 0; held < DEFAULT_CONFIG.cooldownPrompts; held++) {
        const run = runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT));
        expect(run).toMatchObject({ status: 0, stdout: "" });
      }
      expect(contextOf(runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT)))).toContain(
        "seller-payouts",
      );
    });

    it("counts but never matches a slash command", () => {
      const run = runHook("user-prompt-submit", promptInput("/ctx list seller payout refunds"));
      expect(run).toMatchObject({ status: 0, stdout: "" });
      expect(store.promptCount(SESSION)).toBe(1);
      expect(store.getSessionStates(SESSION).size).toBe(0);
    });

    it("stays quiet for an unrelated prompt", () => {
      const run = runHook("user-prompt-submit", promptInput("fix the css on my blog header"));
      expect(run).toMatchObject({ status: 0, stdout: "" });
    });

    it("records the session under its Claude Code process (CLAUDE_PID), which /clear keeps", () => {
      const input = promptInput(PAYOUT_PROMPT, "after-clear");
      runHook(
        "user-prompt-submit",
        input,
        hookEnv({ CLAUDE_PID: "4242", CLAUDE_CODE_SESSION_ID: "after-clear" }),
      );
      expect(JSON.parse(readFileSync(launchStatePath(home, "pid-4242"), "utf8"))).toEqual({
        sessionId: "after-clear",
        transcriptPath: input.transcript_path,
        cwd: repo,
      });
    });

    it("still suggests when the launch state cannot be written", () => {
      writeFileSync(join(home, "state"), "a file where the state directory should be");
      const run = runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT));
      expect(run.status).toBe(0);
      expect(contextOf(run)).toContain("seller-payouts");
    });

    it("records the launch session, keyed by CLAUDE_CODE_SESSION_ID when set", () => {
      const input = promptInput(PAYOUT_PROMPT);
      runHook("user-prompt-submit", input, hookEnv({ CLAUDE_CODE_SESSION_ID: "launch-1" }));
      expect(JSON.parse(readFileSync(launchStatePath(home, "launch-1"), "utf8"))).toEqual({
        sessionId: SESSION,
        transcriptPath: input.transcript_path,
        cwd: repo,
      });
    });

    it("exits 0 with no output inside an incarnation, touching nothing", () => {
      const run = runHook(
        "user-prompt-submit",
        promptInput(PAYOUT_PROMPT),
        hookEnv({ SIBYL_INCARNATION: "1" }),
      );
      expect(run).toMatchObject({ status: 0, stdout: "" });
      expect(store.promptCount(SESSION)).toBe(0);
      expect(existsSync(launchStatePath(home, SESSION))).toBe(false);
    });

    it("answers a 100 KB prompt with valid output or none, within the budget", () => {
      const filler = Array.from({ length: 12_000 }, (_, i) => `word${i}`).join(" ");
      const prompt = `${PAYOUT_PROMPT} ${filler}`.slice(0, 100 * 1024);
      const run = runHook("user-prompt-submit", promptInput(prompt));
      expect(run.status).toBe(0);
      if (run.stdout !== "") expect(contextOf(run)).toContain("seller-payouts");
      expect(run.ms).toBeLessThan(BUDGET_MS);
    });
  });

  describe("session-start", () => {
    it("records the launch session under session_id and prints nothing", () => {
      const input = promptInput("", "main-2");
      const run = runHook("session-start", input);
      expect(run).toMatchObject({ status: 0, stdout: "" });
      expect(JSON.parse(readFileSync(launchStatePath(home, "main-2"), "utf8"))).toEqual({
        sessionId: "main-2",
        transcriptPath: input.transcript_path,
        cwd: repo,
      });
    });
  });

  describe("session-end", () => {
    const forkTranscript = (forkSessionId: string) =>
      join(claudeDir, "projects", "-repo", `${forkSessionId}.jsonl`);

    const addIncarnation = (
      handle: string,
      ownerSessionId: string,
      status: Incarnation["status"],
    ) => {
      const forkSessionId = `fork-${handle}`;
      mkdirSync(join(claudeDir, "projects", "-repo"), { recursive: true });
      writeFileSync(forkTranscript(forkSessionId), '{"type":"user"}\n');
      store.addIncarnation({
        handle,
        windowId: "win_pay",
        forkSessionId,
        ownerSessionId,
        cwd: repo,
        status,
        openedAt: 1000,
        lastUsedAt: 1000,
      });
    };

    it("releases the window's opened state, so the session (or its resume) is offered it again", () => {
      addWindow("win_pay", PAYOUT_CARD);
      for (let i = 0; i < 3; i++) store.bumpPrompt(SESSION);
      addIncarnation("inc_open", SESSION, "open");
      store.setSessionState(SESSION, "win_pay", "opened", null);

      runHook("session-end", { ...promptInput(""), reason: "prompt_input_exit" });

      // Released after prompt 3: on the hook cooldown for the next cooldownPrompts prompts.
      expect(store.getSessionStates(SESSION).get("win_pay")).toEqual({
        state: "cooldown",
        untilPrompt: 3 + DEFAULT_CONFIG.cooldownPrompts + 1,
      });
      for (let held = 0; held < DEFAULT_CONFIG.cooldownPrompts; held++) {
        expect(runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT)).stdout).toBe("");
      }
      expect(contextOf(runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT)))).toContain(
        "seller-payouts",
      );
    });

    it("forgets the launch state when Claude Code exits, and keeps it across /clear", () => {
      const env = hookEnv({ CLAUDE_PID: "4242" });
      runHook("session-start", promptInput(""), env);
      runHook("session-end", { ...promptInput(""), reason: "clear" }, env);
      expect(existsSync(launchStatePath(home, "pid-4242"))).toBe(true);
      runHook("session-end", { ...promptInput(""), reason: "prompt_input_exit" }, env);
      expect(existsSync(launchStatePath(home, "pid-4242"))).toBe(false);
    });

    it("discards and releases the session's open incarnations, and only those", () => {
      addIncarnation("inc_open", SESSION, "open");
      addIncarnation("inc_attached", SESSION, "attached");
      addIncarnation("inc_other", "main-2", "open");
      const run = runHook("session-end", promptInput(""));
      expect(run).toMatchObject({ status: 0, stdout: "" });
      expect(store.getIncarnation("inc_open")?.status).toBe("released");
      expect(existsSync(forkTranscript("fork-inc_open"))).toBe(false);
      expect(store.getIncarnation("inc_attached")?.status).toBe("attached");
      expect(existsSync(forkTranscript("fork-inc_attached"))).toBe(true);
      expect(store.getIncarnation("inc_other")?.status).toBe("open");
      expect(existsSync(forkTranscript("fork-inc_other"))).toBe(true);
    });
  });

  describe("fails open", () => {
    it("exits 0 with no output on malformed stdin", () => {
      for (const event of ["session-start", "user-prompt-submit", "session-end"]) {
        expect(runHook(event, "{not json")).toEqual(
          expect.objectContaining({ status: 0, stdout: "", stderr: "" }),
        );
      }
    });

    it("exits 0 with no output when the data home does not exist, and creates no index", () => {
      const missing = join(tmp, "missing", "sibyl-home");
      const run = runHook(
        "user-prompt-submit",
        promptInput(PAYOUT_PROMPT),
        hookEnv({ SIBYL_HOME: missing }),
      );
      expect(run).toMatchObject({ status: 0, stdout: "", stderr: "" });
      expect(existsSync(indexDbPath(missing))).toBe(false);
    });

    it("exits 0 with no output for an unknown event", () => {
      expect(runHook("pre-tool-use", promptInput(PAYOUT_PROMPT))).toMatchObject({
        status: 0,
        stdout: "",
      });
    });
  });

  it("takes under 200 ms (median of 20 runs) over 50 windows", { timeout: 30_000 }, () => {
    const cards = fixtureCards();
    for (let copy = 0; copy < 10; copy++) {
      cards.forEach((card, i) => {
        addWindow(`win_${copy}_${i}`, { ...card, name: `${card.name}-${copy}` });
      });
    }
    expect(store.listWindows()).toHaveLength(50);
    const times: number[] = [];
    for (let run = 0; run < 20; run++) {
      // A fresh session each run, so every run matches, renders and checks staleness.
      const result = runHook("user-prompt-submit", promptInput(PAYOUT_PROMPT, `latency-${run}`));
      expect(contextOf(result)).toContain("seller-payouts-");
      times.push(result.ms);
    }
    times.sort((a, b) => a - b);
    const median = (times[9] + times[10]) / 2;
    expect(median).toBeLessThan(BUDGET_MS);
  });
});
