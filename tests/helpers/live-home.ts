import { spawn } from "node:child_process";
import {
  chmodSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { KEPT_VARS } from "../../src/isolation/run-env";
import { readSettingsFile } from "../../src/isolation/settings";
import type { SpawnFn } from "../../src/runtime/claude-cli";

// A throwaway home for every `claude` child a live test, live script or spike starts (incident
// 2026-12-09, S1 C18): a child run against the real home once left
// zero-byte dotfiles there and broke every login shell. No test framework is imported here, so
// scripts use it too.

/** A child's throwaway home: `HOME`, `CLAUDE_CONFIG_DIR` and a short `TMPDIR`. */
export interface LiveHome {
  /** The private (0700) temp dir that holds `home/`. */
  root: string;
  /** The child's `HOME`: `<root>/home`. */
  home: string;
  /** The child's `CLAUDE_CONFIG_DIR`: `<home>/.claude`, holding only the credentials copy. */
  configDir: string;
  /**
   * The child's `TMPDIR`: `/tmp/sbl-XXXXXX`, short enough for the sandbox's socket paths and
   * for run dirs under it (S1 C19).
   */
  tmpDir: string;
  /** The env overrides that point a child at this home. */
  env: { HOME: string; CLAUDE_CONFIG_DIR: string; TMPDIR: string };
  /**
   * The key names the real user settings `env` block sets, less `KEPT_VARS` and the keys of
   * `env`. A child would inherit them from this process (S1 C15); `startLiveSession` removes them
   * from this process's env for the run, as `prepareRun` does for a child of the real home.
   */
  settingsEnvKeys: string[];
  /** Whether the credentials copy changed since it was made: a child refreshed its login. */
  credentialsChanged(): boolean;
  /** Removes `root` and `tmpDir`. Idempotent; also runs on exit, SIGINT, SIGTERM and SIGHUP. */
  cleanup(): void;
}

const CREDENTIALS = ".credentials.json";
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** The account's home dir from the password database: never `$HOME`, which a live run moves. */
export function realHome(): string {
  return userInfo().homedir;
}

/** The parent's Claude config dir: its `CLAUDE_CONFIG_DIR`, else `<real home>/.claude`. */
export function realConfigDir(env: NodeJS.ProcessEnv = process.env, home = realHome()): string {
  return env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(home, ".claude");
}

/**
 * Makes a throwaway home under `/tmp`: `<root>/home` with `.claude/` holding a 0600 copy of the
 * real config dir's credentials file (copied as a file, never read) and nothing else, and a short
 * `TMPDIR`. Reads only the key names of the real user settings `env` block. Throws, leaving
 * nothing behind, when there is no credentials file to copy or the settings file does not parse.
 */
export function makeLiveHome(o: { realHome?: string; env?: NodeJS.ProcessEnv } = {}): LiveHome {
  const configSource = realConfigDir(o.env ?? process.env, o.realHome ?? realHome());
  const source = join(configSource, CREDENTIALS);
  // Fails closed, naming only the path; values are never kept or printed.
  const envKeys = readSettingsFile(join(configSource, "settings.json"))?.envKeys ?? [];
  const overrides = ["HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"];
  const settingsEnvKeys = envKeys.filter(
    (key) => !KEPT_VARS.includes(key) && !overrides.includes(key),
  );
  const root = mkdtempSync("/tmp/sibyl-live-");
  let tmpDir = "";
  let done = false;
  const onExit = () => cleanup();
  const onSignal = (signal: NodeJS.Signals) => {
    cleanup();
    // Re-raised once nothing else listens, so the signal still ends the process.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  const cleanup = () => {
    if (done) return;
    done = true;
    process.off("exit", onExit);
    for (const signal of SIGNALS) process.off(signal, onSignal);
    rmSync(root, { recursive: true, force: true });
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  };
  process.on("exit", onExit);
  for (const signal of SIGNALS) process.on(signal, onSignal);

  const home = join(root, "home");
  const configDir = join(home, ".claude");
  const target = join(configDir, CREDENTIALS);
  let copied: string;
  try {
    tmpDir = mkdtempSync("/tmp/sbl-");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    try {
      copyFileSync(source, target, constants.COPYFILE_EXCL);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(`no credentials file at ${source} to copy into a live home (${code})`);
    }
    chmodSync(target, 0o600);
    copied = fingerprint(target);
  } catch (error) {
    cleanup();
    throw error;
  }
  return {
    root,
    home,
    configDir,
    tmpDir,
    env: { HOME: home, CLAUDE_CONFIG_DIR: configDir, TMPDIR: tmpDir },
    settingsEnvKeys,
    credentialsChanged: () => fingerprint(target) !== copied,
    cleanup,
  };
}

/** The file's size and mtime: enough to see a change, and the credentials are never read. */
function fingerprint(path: string): string {
  try {
    const { size, mtimeMs } = statSync(path);
    return `${size} ${mtimeMs}`;
  } catch {
    return "missing";
  }
}

/** The env vars that place a child's home; each must be set, and outside the real home. */
const HOME_VARS = ["HOME", "CLAUDE_CONFIG_DIR"];
/** Optional, but when set they must lie outside the real home too. */
const XDG_VARS = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"];
/** Never set for a live child: the scrub leaks placeholders, the keys move billing off the plan. */
const FORBIDDEN_VARS = [
  "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
];

/**
 * Throws unless `env` is fit for a live `claude` child: `HOME` and `CLAUDE_CONFIG_DIR` set and
 * outside the real home `home`, no XDG base dir inside it, and none of `FORBIDDEN_VARS`.
 */
export function assertLiveEnv(env: NodeJS.ProcessEnv, home = realHome()): void {
  const refuse = (why: string): never => {
    throw new Error(`refusing to start a live claude child: ${why}`);
  };
  const real = resolve(home);
  const inRealHome = (path: string) => {
    const resolved = resolve(path);
    return resolved === real || resolved.startsWith(`${real}/`);
  };
  for (const name of HOME_VARS) {
    const value = env[name];
    if (!value) refuse(`${name} is not set: make a live home first`);
    else if (inRealHome(value)) refuse(`${name} is in the real home (${value})`);
  }
  for (const name of XDG_VARS) {
    const value = env[name];
    if (value && inRealHome(value)) refuse(`${name} is in the real home (${value})`);
  }
  for (const name of FORBIDDEN_VARS) {
    if (env[name] !== undefined) refuse(`${name} is set`);
  }
}

/** `spawn`, after `assertLiveEnv` on the child's env: the spawn function of every live runtime. */
export const liveSpawn: SpawnFn = (command, args, options) => {
  assertLiveEnv(options.env ?? process.env);
  return spawn(command, args, options);
};
