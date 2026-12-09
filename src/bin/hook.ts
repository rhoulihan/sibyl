/**
 * Claude Code hook entry: `node dist/hook.js <session-start|user-prompt-submit|session-end>`,
 * with the hook's JSON input on stdin. It must never break a prompt: on any error it exits 0
 * and prints nothing.
 */

import { existsSync } from "node:fs";
import { releaseIncarnation } from "../broker/release";
import { type Config, loadConfig } from "../core/config";
import { commitsSince } from "../core/git";
import { indexDbPath, sibylHome } from "../core/paths";
import type { SessionInfo } from "../core/types";
import { openDb } from "../index/db";
import { IndexStore } from "../index/store";
import { type Candidate, findCandidates, holdUntil, renderContext } from "../match/matcher";
import { ClaudeCliRuntime } from "../runtime/claude-cli";
import { forgetLaunch, launchKey, recordLaunch } from "../session/current";

const EVENTS = ["session-start", "user-prompt-submit", "session-end"] as const;
type HookEvent = (typeof EVENTS)[number];

/** How long the staleness checks of one prompt may take together, so the hook stays < 200 ms. */
const STALENESS_BUDGET_MS = 100;

interface HookInput extends SessionInfo {
  prompt: string;
  /** Why the session ended (SessionEnd only), e.g. `clear` or `prompt_input_exit`. */
  reason: string;
}

async function main(): Promise<void> {
  // An incarnation's own hooks must not suggest windows or record it as a session.
  if (process.env.SIBYL_INCARNATION === "1") return;
  const event = process.argv[2];
  if (!isEvent(event)) return;
  const input = parseInput(await readStdin());
  const home = sibylHome();

  // Its own try: a failed state write must not stop the suggestions or the releases below.
  try {
    const key = launchKey(process.env, input.sessionId);
    if (event !== "session-end") {
      const { sessionId, transcriptPath, cwd } = input;
      recordLaunch(home, key, { sessionId, transcriptPath, cwd });
    } else if (input.reason !== "clear") {
      // Claude Code is exiting. After /clear it goes on, and the next SessionStart records anew.
      forgetLaunch(home, key);
    }
  } catch {
    // Fail open.
  }
  if (event === "session-start") return;

  // No index means nothing is registered yet: nothing to suggest or release, and a hook must
  // not create the index.
  const dbPath = indexDbPath(home);
  if (!existsSync(dbPath)) return;
  const db = openDb(dbPath);
  try {
    const store = new IndexStore(db);
    const config = loadConfig(home);
    if (event === "user-prompt-submit") {
      suggest(store, input, config);
    } else {
      await releaseSession(store, input.sessionId, config);
    }
  } finally {
    db.close();
  }
}

/** Counts the prompt and prints the windows worth suggesting for it, cooling each one down. */
function suggest(store: IndexStore, input: HookInput, config: Config): void {
  const promptNo = store.bumpPrompt(input.sessionId);
  if (input.prompt.startsWith("/")) return;
  const candidates = findCandidates(store, input.sessionId, input.prompt, config, promptNo);
  if (candidates.length === 0) return;
  // Cooled down whether or not the model asks, so a poor fit is not injected every prompt.
  for (const { window } of candidates) {
    store.setSessionState(
      input.sessionId,
      window.id,
      "cooldown",
      holdUntil(promptNo, config.cooldownPrompts),
    );
  }
  const output = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: renderContext(candidates, staleness(candidates)),
    },
  };
  process.stdout.write(JSON.stringify(output));
}

/**
 * Commits each candidate's first source repo has moved since its snapshot. The checks share
 * one time budget; any left unchecked when it runs out are unknown (null).
 */
function staleness(candidates: Candidate[]): Map<string, number | null> {
  const deadline = performance.now() + STALENESS_BUDGET_MS;
  const moved = new Map<string, number | null>();
  for (const { window } of candidates) {
    const source = window.card.sources[0];
    const left = Math.floor(deadline - performance.now());
    moved.set(
      window.id,
      source && left > 0 ? commitsSince(source.repo, source.commit, left) : null,
    );
  }
  return moved;
}

/**
 * Releases the session's open incarnations as `release` does: discarded, and their windows on
 * the cooldown instead of `opened`, so a resumed session is offered them again. Attached ones
 * belong to the user now. One that fails is skipped; the idle sweep gets it later.
 */
async function releaseSession(store: IndexStore, sessionId: string, config: Config): Promise<void> {
  const runtime = new ClaudeCliRuntime(config);
  for (const { handle } of store.listIncarnations({ ownerSessionId: sessionId, status: "open" })) {
    try {
      await releaseIncarnation({ store, runtime, config }, handle);
    } catch {
      // Fail open.
    }
  }
}

function isEvent(value: string | undefined): value is HookEvent {
  return EVENTS.includes(value as HookEvent);
}

async function readStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  return text;
}

/** The fields the hook uses from Claude Code's hook input; throws when one is missing. */
function parseInput(text: string): HookInput {
  const raw: Record<string, unknown> = JSON.parse(text);
  const { session_id, transcript_path, cwd, prompt, reason } = raw;
  if (
    typeof session_id !== "string" ||
    typeof transcript_path !== "string" ||
    typeof cwd !== "string"
  ) {
    throw new Error("hook input lacks session_id, transcript_path or cwd");
  }
  return {
    sessionId: session_id,
    transcriptPath: transcript_path,
    cwd,
    prompt: typeof prompt === "string" ? prompt : "",
    reason: typeof reason === "string" ? reason : "",
  };
}

main().catch(() => {
  // Fail open: an error must never block or alter the user's prompt, so it is swallowed.
});
