import { execFileSync } from "node:child_process";
import type { Config } from "../../src/core/config";
import { SCRUBBED_VARS } from "../../src/isolation/run-env";
import { type Guard, startGuard } from "./live-guard";
import { assertLiveEnv, type LiveHome, makeLiveHome, realConfigDir } from "./live-home";

// Shared by the live tests and scripts/e2e-live.ts, which run the real `claude` CLI on the Claude
// subscription. Opt in with SIBYL_LIVE=1; each run deletes every session it creates. Every child
// runs in a throwaway home inside a guard (`startLiveSession`), never against the real home.
export const LIVE = process.env.SIBYL_LIVE === "1";

/**
 * Printed to stderr when a live child refreshed the login in its temp credentials copy: the
 * refresh may have rotated the token the real login still holds. The copy is never copied back.
 */
export const LOGIN_REFRESH_WARNING =
  "WARNING: a live child refreshed the Claude login in its temp copy. Your real login may now be " +
  "stale; if other Claude sessions report authentication errors, run /login.";

/** A live run's throwaway home, active in this process's env, and the guard around it. */
export interface LiveSession {
  live: LiveHome;
  /**
   * Restores this process's env, removes the live home (for a kept root: its `TMPDIR` and the
   * credentials copy) and checks the guard: returns its report, and throws on any change to the
   * real home or the repository's working trees. Prints `LOGIN_REFRESH_WARNING` to stderr first
   * when a child refreshed the login in its temp copy.
   */
  end(): string[];
  /**
   * Checks the guard now, mid-run, and leaves the session running: returns its report, or throws
   * `GUARD FAILED`. For a probe child that must be checked at once (the bench preflight).
   */
  check(): string[];
}

/**
 * Starts a live run before its first child: a throwaway home (`makeLiveHome`) that this process's
 * `HOME`, `CLAUDE_CONFIG_DIR` and `TMPDIR` then point at, so every child, transcript, project dir
 * and `session-env` entry lands there, and a guard (`startGuard`) over the real home and the
 * repository's working trees. The keys the real user settings `env` block sets are removed from
 * this process's env meanwhile (`settingsEnvKeys`). Call `end()` after the last child
 * (`afterAll`, a `finally`); it restores every key.
 * With `root`, the live home is persistent (`makeLiveHome`). The guard watches the real config
 * dir for project dirs named after the live root, its `TMPDIR` and each of `extraLiveDirs` (a
 * bench run root, whose workspaces children run in).
 * Tests pass a fake `realHome`, an `env` without `CLAUDE_CONFIG_DIR`, and a temp `repo`.
 */
export function startLiveSession(
  o: {
    realHome?: string;
    env?: NodeJS.ProcessEnv;
    repo?: string;
    root?: string;
    extraLiveDirs?: string[];
  } = {},
): LiveSession {
  const live = makeLiveHome({ realHome: o.realHome, env: o.env, root: o.root });
  let guard: Guard;
  try {
    guard = startGuard({
      realHome: o.realHome,
      realConfigDir: realConfigDir(o.env, o.realHome),
      repo: o.repo,
      liveDirs: [live.root, live.tmpDir, ...(o.extraLiveDirs ?? [])],
    });
  } catch (error) {
    live.cleanup();
    throw error;
  }
  const saved = [...Object.keys(live.env), ...live.settingsEnvKeys].map(
    (key) => [key, process.env[key]] as const,
  );
  // What the real user settings env block set (a database URL, say) stays out of every child.
  for (const key of live.settingsEnvKeys) delete process.env[key];
  Object.assign(process.env, live.env);
  let ended = false;
  return {
    live,
    end() {
      if (ended) return [];
      ended = true;
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (live.credentialsChanged()) process.stderr.write(`${LOGIN_REFRESH_WARNING}\n`);
      live.cleanup();
      return guard.check();
    },
    check: () => guard.check(),
  };
}

/**
 * Isolated seed flags: no tools, no user/project/local settings, plugins or hooks (S1 C3), so
 * neither the user's plugins nor the installed Sibyl run against the real `~/.sibyl`.
 */
const SEED_FLAGS = [
  "--tools",
  "",
  "--restricted",
  "--permission-mode",
  "dontAsk",
  "--strict-mcp-config",
];

/**
 * The env for a seed session: no API-key auth, so it bills the subscription, none of the parent
 * session's Claude Code variables, no auto-memory (a tool-less turn told facts can otherwise run
 * until the timeout, docs/phase1-verification.md), and marked as an incarnation, so any Sibyl
 * hook or server that starts anyway exits at once. Throws unless this process is in a live home
 * (`assertLiveEnv`): no seed ever runs against the real home.
 */
export function seedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of SCRUBBED_VARS) delete env[name];
  const seed = { ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", SIBYL_INCARNATION: "1" };
  assertLiveEnv(seed);
  return seed;
}

/** Starts a fresh isolated, tool-less session in `cwd` with the raw CLI; returns its id. */
export function seedSession(
  config: Config,
  cwd: string,
  prompt: string,
  timeoutMs = config.timeoutMs,
): string {
  const result = runJson(
    config,
    ["-p", "--output-format", "json", "--model", config.model, ...SEED_FLAGS],
    { cwd, input: prompt, timeout: timeoutMs, env: seedEnv() },
  );
  if (result.is_error || typeof result.session_id !== "string") {
    throw new Error(`seeding failed: ${result.result}`);
  }
  return result.session_id;
}

/**
 * Compacts `sessionId` by hand (`/compact <instructions>`, S2 E1), with compaction left on.
 * Throws unless the CLI reports the compaction ran (`local_command: "compact"`).
 */
export function compactSession(
  config: Config,
  sessionId: string,
  cwd: string,
  instructions: string,
): void {
  const env = seedEnv();
  delete env.DISABLE_COMPACT;
  const result = runJson(
    config,
    ["-p", "--output-format", "json", "--resume", sessionId, ...SEED_FLAGS],
    { cwd, input: `/compact ${instructions}`, timeout: config.timeoutMs, env },
  );
  if (result.local_command !== "compact") {
    throw new Error(`compaction did not run: ${JSON.stringify(result).slice(0, 300)}`);
  }
}

function runJson(
  config: Config,
  args: string[],
  run: { cwd: string; input: string; timeout: number; env: NodeJS.ProcessEnv },
): Record<string, unknown> {
  const stdout = execFileSync(config.claudeBin, args, { ...run, encoding: "utf8" });
  return JSON.parse(stdout);
}
