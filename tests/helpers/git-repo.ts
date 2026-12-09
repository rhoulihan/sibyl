import { execFileSync } from "node:child_process";
import { devNull } from "node:os";

/** Git with the user's and the system's config ignored, so signing and hooks stay out of tests. */
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    env: GIT_ENV,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

/** Makes `dir` an empty git repository. */
export function initRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
}

/** Adds an empty commit to the repository at `dir` and returns its id. */
export function commit(dir: string, message = "commit"): string {
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}
