import { chmodSync, mkdirSync, statSync } from "node:fs";

/**
 * Creates `dir` and any missing parents readable by this user only (0700), and tightens `dir` if
 * it already exists open to others. The data home holds every card, with check answers, repo
 * paths and session ids, so it is kept as private as Claude Code keeps its transcripts.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  makePrivate(dir, 0o700);
}

/** Sets `path` to `mode` if it has any group or other bit; best effort (it may not be ours). */
export function makePrivate(path: string, mode: 0o700 | 0o600): void {
  try {
    if (statSync(path).mode & 0o077) chmodSync(path, mode);
  } catch {
    // Missing, or owned by someone else: leave it.
  }
}
