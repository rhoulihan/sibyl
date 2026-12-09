import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensurePrivateDir } from "../core/fs";
import { isPlainId, launchStatePath } from "../core/paths";
import type { SessionInfo } from "../core/types";
import { findTranscript, projectsRoot } from "../transcript/transcript";

/**
 * The key a hook records its Claude Code process's current session under. After `/clear`, hooks
 * get the new session id in `CLAUDE_CODE_SESSION_ID` while the MCP server keeps the id it was
 * launched with (verified live, docs/phase1-verification.md), so the key is the Claude Code
 * process: `CLAUDE_PID`, which hooks get and which is the MCP server's parent pid. Without it, the
 * launch session id, as before.
 */
export function launchKey(env: NodeJS.ProcessEnv, sessionId: string): string {
  const pid = env.CLAUDE_PID;
  if (pid && /^\d+$/.test(pid)) return `pid-${pid}`;
  return env.CLAUDE_CODE_SESSION_ID || sessionId;
}

/**
 * Records the session that a Claude Code process is running, under `key` (from `launchKey`).
 * Written to a temporary file and renamed, so readers never see a partial file; readable by this
 * user only.
 */
export function recordLaunch(home: string, key: string, info: SessionInfo): void {
  const path = launchStatePath(home, key);
  ensurePrivateDir(home);
  ensurePrivateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  renameSync(tmp, path);
}

/** Removes the launch state recorded under `key`, if any: its Claude Code process is ending. */
export function forgetLaunch(home: string, key: string): void {
  rmSync(launchStatePath(home, key), { force: true });
}

/**
 * The session this process belongs to: the launch state its parent Claude Code process's hooks
 * recorded (`claudePid`, the MCP server's parent), else the state recorded under
 * `CLAUDE_CODE_SESSION_ID`, else that id with its transcript on disk, else undefined.
 */
export function currentSession(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  claudePid: number = process.ppid,
): SessionInfo | undefined {
  const byProcess = readLaunchState(launchStatePath(home, `pid-${claudePid}`));
  if (byProcess) return byProcess;
  const envSessionId = env.CLAUDE_CODE_SESSION_ID;
  if (!envSessionId || !isPlainId(envSessionId)) return undefined;
  const recorded = readLaunchState(launchStatePath(home, envSessionId));
  if (recorded) return recorded;
  const transcriptPath = findTranscript(envSessionId, projectsRoot(env));
  if (!transcriptPath) return undefined;
  // Claude Code sets CLAUDE_PROJECT_DIR for hooks and MCP servers and starts them in the project
  // directory, so the process's own cwd is the fallback.
  return { sessionId: envSessionId, transcriptPath, cwd: env.CLAUDE_PROJECT_DIR || process.cwd() };
}

function readLaunchState(path: string): SessionInfo | undefined {
  try {
    const state: Partial<Record<keyof SessionInfo, unknown>> = JSON.parse(
      readFileSync(path, "utf8"),
    );
    const { sessionId, transcriptPath, cwd } = state;
    if (
      typeof sessionId === "string" &&
      typeof transcriptPath === "string" &&
      typeof cwd === "string"
    ) {
      return { sessionId, transcriptPath, cwd };
    }
  } catch {
    // Missing, unreadable or invalid state: fall back to the environment.
  }
  return undefined;
}
