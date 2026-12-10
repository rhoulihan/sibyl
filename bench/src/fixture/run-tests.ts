import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";

/** The flags every fixture test file runs with: Node's type stripping and its test runner. */
export const NODE_TEST_ARGS = [
  "--experimental-strip-types",
  "--disable-warning=ExperimentalWarning",
  "--test",
] as const;

export type TestFileResult = { pass: boolean; summary: string };

/**
 * The install prefix of the node binary at `node` (default this process's): the parent of the
 * `bin` dir that holds its real file. A grading wrap exposes it read-only. Resolved through
 * symlinks first (ruling P8): here `node` on PATH is `~/.local/bin/node`, a link into nvm, and
 * the link's own prefix would expose `~/.local` and hide node.
 */
export function nodePrefix(node: string = process.execPath): string {
  return dirname(dirname(realpathSync(node)));
}

/** The default per-file limit, as for hidden-test grading. */
const DEFAULT_TIMEOUT_MS = 120_000;

/** Variables a child must not inherit: they would change how node or the fixture behaves. */
const DROPPED_VARS = ["NODE_OPTIONS", "NODE_TEST_CONTEXT", "QM_RUN", "QM_DEBUG"];

/**
 * One line per test from node's TAP output: `pass: <name>` or `FAIL: <name>` (`skip: <name>` for
 * a skipped or todo test), indented by nesting. Only names and verdicts: diagnostics, stack traces
 * and the test's own output are dropped, because they can hold the values a test checks.
 */
function tapSummary(tap: string): string {
  const lines: string[] = [];
  for (const line of tap.split("\n")) {
    const m = /^(\s*)(not ok|ok) \d+ - (.*?)(\s+#\s*(SKIP|TODO)\b.*)?$/.exec(line);
    if (!m) continue;
    const verdict = m[4] ? "skip" : m[2] === "ok" ? "pass" : "FAIL";
    lines.push(`${m[1]}${verdict}: ${m[3]}`);
  }
  return lines.join("\n");
}

/**
 * Runs each of `files` (relative to `dir`) once, as
 * `[...wrap] <node> --experimental-strip-types --disable-warning=ExperimentalWarning --test <file>`,
 * with the TAP reporter, in `env` (default this process's). `node` is this process's own binary,
 * by absolute path, so a sandbox wrap only has to expose its prefix. A file passes when node exits
 * 0 within `timeoutMs`.
 */
export function runNodeTests(
  dir: string,
  files: string[],
  o: { wrap?: string[]; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Record<string, TestFileResult> {
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env) };
  for (const k of DROPPED_VARS) delete env[k];
  const out: Record<string, TestFileResult> = {};
  for (const file of files) {
    const argv = [
      ...(o.wrap ?? []),
      process.execPath,
      ...NODE_TEST_ARGS,
      "--test-reporter=tap",
      file,
    ];
    const r = spawnSync(argv[0], argv.slice(1), {
      cwd: dir,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    });
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    out[file] = timedOut
      ? { pass: false, summary: `timed out after ${timeoutMs} ms` }
      : { pass: r.status === 0 && !r.error, summary: tapSummary(r.stdout ?? "") };
  }
  return out;
}
