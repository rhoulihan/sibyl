import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// `npm run bench:live` (ruling F1b): starts the live runner, `bench/run-live.ts` under tsx, with
// `TMPDIR` set to the run's `<run root>/tmp`, so tsx's cache of the bench's own code (the
// generator, which can rebuild the answer key, included) lands under the run root, which every
// role is denied, and never in /tmp. Node runs this file itself (its own type stripping, no
// tsx), so it caches nothing first; it imports node's modules only.

/** As `BENCH_BASE`, `RUN_ID` and `RUNNER_TMP` in `bench/src/run/layout.ts` (a test pins them). */
export const BENCH_BASE = "/var/tmp/sibyl-bench";
export const RUN_ID = /^[a-z0-9][a-z0-9-]{2,63}$/;
export const RUNNER_TMP = "tmp";

const RUN_LIVE = fileURLToPath(new URL("run-live.ts", import.meta.url));
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** The node arguments that run `bench/run-live.ts` under this repository's tsx loader. */
export function runLiveCommand(): string[] {
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return ["--disable-warning=ExperimentalWarning", "--import", tsx, RUN_LIVE];
}

/**
 * The runner's `TMPDIR` for `argv`: `<base>/<run id>/tmp`, only when `env` opts in
 * (`SIBYL_LIVE=1`) and `--run-id` names a valid run id; else undefined, and the runner refuses
 * with nothing made.
 */
export function runnerTmpFor(
  argv: string[],
  env: NodeJS.ProcessEnv,
  base = BENCH_BASE,
): string | undefined {
  if (env.SIBYL_LIVE !== "1") return undefined;
  const at = argv.indexOf("--run-id");
  const runId = at === -1 ? undefined : argv[at + 1];
  return runId !== undefined && RUN_ID.test(runId) ? join(base, runId, RUNNER_TMP) : undefined;
}

/** Makes `dir` (0700) when missing; refuses a symlink; tightens it to 0700. */
function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`run dir is a symlink: ${dir}`);
  chmodSync(dir, 0o700);
}

export type LaunchOptions = {
  /** The env to start from; default this process's. */
  env?: NodeJS.ProcessEnv;
  /** Tests: a temp bench base. */
  base?: string;
  /** Tests: the node arguments before `argv`; default `runLiveCommand()`. */
  command?: string[];
};

/**
 * Runs the runner on `argv` with its `TMPDIR` (`runnerTmpFor`), made 0700 with the run root and
 * the base first, and resolves with its exit code (128 + n when a signal ended it). SIGINT,
 * SIGTERM and SIGHUP are passed on to it, so it shuts down its children and its session. When it
 * refused before making anything (exit 2), the dirs this launch made go again.
 */
export function launch(argv: string[], o: LaunchOptions = {}): Promise<number> {
  const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env) };
  const base = o.base ?? BENCH_BASE;
  const tmp = runnerTmpFor(argv, env, base);
  let madeRoot: string | undefined;
  let madeBase = false;
  if (tmp) {
    const root = dirname(tmp);
    madeBase = !existsSync(base);
    if (!existsSync(root)) madeRoot = root;
    mkdirSync(base, { recursive: true, mode: 0o700 });
    privateDir(root);
    privateDir(tmp);
    env.TMPDIR = tmp;
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...(o.command ?? runLiveCommand()), ...argv], {
      stdio: "inherit",
      env,
    });
    const forward = (signal: NodeJS.Signals) => {
      child.kill(signal);
    };
    for (const signal of SIGNALS) process.on(signal, forward);
    const done = (code: number) => {
      for (const signal of SIGNALS) process.off(signal, forward);
      if (code === 2 && madeRoot) {
        rmSync(madeRoot, { recursive: true, force: true });
        if (madeBase) {
          try {
            rmdirSync(base);
          } catch {
            // Not empty: another run made something there meanwhile.
          }
        }
      }
      resolve(code);
    };
    child.on("error", (error) => {
      process.stderr.write(`sibyl-bench: could not start the runner: ${error.message}\n`);
      done(1);
    });
    child.on("exit", (code, signal) => {
      done(code ?? 128 + (signal ? constants.signals[signal] : 0));
    });
  });
}

// Only as a script: importing this module (as the tests do) runs nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  launch(process.argv.slice(2)).then((code) => process.exit(code));
}
