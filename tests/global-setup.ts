import { execFileSync } from "node:child_process";

/**
 * Builds `dist/` once before any test file runs, so the tests that spawn the built hook run the
 * current source, never a stale bundle. The build's output is captured; a failed build fails the
 * run with its stderr.
 */
export function setup(): void {
  execFileSync("npm", ["run", "build"], { stdio: "pipe" });
}
