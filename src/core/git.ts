import { execFileSync } from "node:child_process";

/** How long registration waits for git before it records no source. */
const GIT_TIMEOUT_MS = 5000;

/** The root of the git repository holding `dir`, or null if there is none. */
export function gitToplevel(dir: string): string | null {
  return git(dir, ["rev-parse", "--show-toplevel"], GIT_TIMEOUT_MS);
}

/** The commit HEAD points at in the repository holding `dir`, or null if there is none. */
export function gitHead(dir: string): string | null {
  return git(dir, ["rev-parse", "--verify", "HEAD"], GIT_TIMEOUT_MS);
}

/**
 * How many commits HEAD has that `commit` does not, or null when git fails or runs past
 * `timeoutMs`. The prompt hook calls this, so the default timeout is short.
 */
export function commitsSince(repo: string, commit: string, timeoutMs = 150): number | null {
  // --end-of-options: a commit such as `--output=<file>` must not reach git as an option.
  const count = git(
    repo,
    ["rev-list", "--count", "--end-of-options", `${commit}..HEAD`],
    timeoutMs,
  );
  return count !== null && /^\d+$/.test(count) ? Number(count) : null;
}

/** Runs git in `dir` and returns its trimmed output, or null on any failure. */
function git(dir: string, args: string[], timeoutMs: number): string | null {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      // git's own messages ("not a git repository") must not reach the hook's output.
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}
