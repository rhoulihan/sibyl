import { spawn } from "node:child_process";
import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  type Stats,
  statSync,
} from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { KEPT_VARS } from "../../src/isolation/run-env";
import { readSettingsFile, realPath } from "../../src/isolation/settings";
import type { SpawnFn } from "../../src/runtime/claude-cli";

// A throwaway home for every `claude` child a live test, live script or spike starts (incident
// 2026-12-09, S1 C18): a child run against the real home once left
// zero-byte dotfiles there and broke every login shell. No test framework is imported here, so
// scripts use it too.

/** A child's throwaway home: `HOME`, `CLAUDE_CONFIG_DIR` and a short `TMPDIR`. */
export interface LiveHome {
  /** The private (0700) dir that holds `home/`: a fresh temp dir, or the caller's `root`. */
  root: string;
  /**
   * Whether `root` is kept: a persistent root the caller gave, reused across processes so that
   * transcripts and project dirs survive. `cleanup()` then removes only `TMPDIR` and the
   * credentials copy.
   */
  kept: boolean;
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
  /**
   * Removes `root` and `tmpDir`; for a kept root, `tmpDir` and the credentials copy only (ruling
   * Q5: no copy lingers between processes). Idempotent; also runs on exit, SIGINT, SIGTERM and
   * SIGHUP.
   */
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
 * Makes a throwaway home: `<root>/home` with `.claude/` holding a 0600 copy of the real config
 * dir's credentials file (copied as a file, never read), and a fresh short `TMPDIR` under `/tmp`.
 * Reads only the key names of the real user settings `env` block.
 *
 * Without `root`, the root is a fresh temp dir under `/tmp` holding nothing else, and cleanup
 * removes it. With `root` (a persistent per-run home), the root must be absolute, outside the
 * real home (its real path too), not a symlink and ours; it is made 0700 when missing, and an
 * existing `home/.claude` is reused, so its transcripts survive. The credentials copy is replaced
 * every time (unlink, copy, 0600) and deleted again by cleanup and the exit and signal handlers.
 *
 * Throws, leaving nothing behind but a kept root, when there is no credentials file to copy, the
 * settings file does not parse, or the root is refused.
 */
export function makeLiveHome(
  o: { realHome?: string; env?: NodeJS.ProcessEnv; root?: string } = {},
): LiveHome {
  const real = o.realHome ?? realHome();
  const configSource = realConfigDir(o.env ?? process.env, real);
  const source = join(configSource, CREDENTIALS);
  // Fails closed, naming only the path; values are never kept or printed.
  const envKeys = readSettingsFile(join(configSource, "settings.json"))?.envKeys ?? [];
  const overrides = ["HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"];
  const settingsEnvKeys = envKeys.filter(
    (key) => !KEPT_VARS.includes(key) && !overrides.includes(key),
  );
  const kept = o.root !== undefined;
  // Refused before anything is made.
  if (o.root !== undefined) checkLiveRoot(o.root, real);
  const root = o.root ?? mkdtempSync("/tmp/sibyl-live-");
  const home = join(root, "home");
  const configDir = join(home, ".claude");
  const target = join(configDir, CREDENTIALS);
  let tmpDir = "";
  /** Set once this process made the copy: cleanup never unlinks a file it did not make. */
  let copied = false;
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
    if (!kept) rmSync(root, { recursive: true, force: true });
    else if (copied) removeCopy();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  };
  /**
   * Deletes the kept root's credentials copy, only through dirs that are still real dirs of ours
   * (never through a planted link), and never when it resolves to the real credentials (m2).
   * Whatever it leaves, it says so on stderr (m3).
   */
  const removeCopy = () => {
    const leave = (why: string) =>
      process.stderr.write(`WARNING: left the live credentials copy ${target}: ${why}\n`);
    const notOurs = [root, home, configDir].find((dir) => !isOwnDir(dir));
    if (notOurs) leave(`${notOurs} is no longer a plain directory of ours`);
    else if (sameFile(target, source)) leave("it resolves to the real credentials");
    else rmSync(target, { force: true });
  };
  process.on("exit", onExit);
  for (const signal of SIGNALS) process.on(signal, onSignal);

  let fresh: string;
  try {
    tmpDir = mkdtempSync("/tmp/sbl-");
    if (kept) {
      for (const dir of [root, home, configDir]) ownDir(dir);
      // The parent's config dir may be this very one: unlinking the copy would delete the source.
      if (sameFile(target, source)) {
        throw new Error(`the credentials copy would replace its own source: ${source}`);
      }
      // A stale copy, or anything planted in its place, goes first: a link is removed, not
      // followed, and the exclusive copy below never writes through one.
      rmSync(target, { force: true });
    } else {
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
    }
    try {
      copyFileSync(source, target, constants.COPYFILE_EXCL);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(`no credentials file at ${source} to copy into a live home (${code})`);
    }
    copied = true;
    chmodSync(target, 0o600);
    fresh = fingerprint(target);
  } catch (error) {
    cleanup();
    throw error;
  }
  return {
    root,
    kept,
    home,
    configDir,
    tmpDir,
    env: { HOME: home, CLAUDE_CONFIG_DIR: configDir, TMPDIR: tmpDir },
    settingsEnvKeys,
    credentialsChanged: () => fingerprint(target) !== fresh,
    cleanup,
  };
}

/** `dir` itself, its spelled path or its real path, is `parent` or inside it. */
function within(dir: string, parent: string): boolean {
  return dir === parent || dir.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

/** Both spellings of `path`: resolved, and real (through its deepest existing ancestor). */
function spellings(path: string): string[] {
  return [...new Set([resolve(path), realPath(path)])];
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Throws unless `root` may hold a persistent live home: absolute, outside the real home `home`
 * (by its spelled and its real path), and, when it exists, a real dir of ours, not a symlink.
 */
function checkLiveRoot(root: string, home: string): void {
  const refuse = (why: string): never => {
    throw new Error(`live root is ${why}: ${root}`);
  };
  if (!isAbsolute(root)) refuse("not absolute");
  const homes = spellings(home);
  if (spellings(root).some((path) => homes.some((h) => within(path, h)))) {
    refuse("inside the real home");
  }
  const stat = lstatOrUndefined(root);
  if (!stat) return;
  if (stat.isSymbolicLink()) refuse("a symlink");
  if (!stat.isDirectory()) refuse("not a directory");
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) refuse(`owned by uid ${stat.uid}`);
}

/**
 * Makes `dir` (0700) when missing; refuses it when it is a symlink, not a dir, or another
 * user's; tightens it to 0700 when others can open it.
 */
function ownDir(dir: string): void {
  let stat = lstatOrUndefined(dir);
  if (!stat) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    stat = lstatSync(dir);
  }
  const unsafe = (why: string) => new Error(`live home path ${dir} is ${why}`);
  if (stat.isSymbolicLink()) throw unsafe("a symlink");
  if (!stat.isDirectory()) throw unsafe("not a directory");
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw unsafe(`owned by uid ${stat.uid}`);
  if (stat.mode & 0o077) chmodSync(dir, 0o700);
}

/** Whether `a` and `b` are one file: the same real path (through links and linked dirs). */
function sameFile(a: string, b: string): boolean {
  return realPath(a) === realPath(b);
}

/** Whether `dir` is, right now, a real dir of ours: lstat, so a symlink to a dir is not one. */
function isOwnDir(dir: string): boolean {
  const stat = lstatOrUndefined(dir);
  const uid = process.getuid?.();
  return stat?.isDirectory() === true && (uid === undefined || stat.uid === uid);
}

/**
 * Deletes a persistent live root and everything in it (`--clean`). Refuses a relative root, a
 * symlink, a root inside the real home `home` and one that holds it, by spelled and by real path.
 * A root that is already gone is fine.
 */
export function removeLiveRoot(root: string, home = realHome()): void {
  const refuse = (why: string): never => {
    throw new Error(`refusing to remove ${root}: ${why}`);
  };
  if (!isAbsolute(root)) refuse("not absolute");
  if (lstatOrUndefined(root)?.isSymbolicLink()) refuse("a symlink");
  const roots = spellings(root);
  const homes = spellings(home);
  if (roots.some((path) => homes.some((h) => within(path, h)))) {
    refuse(`inside the real home ${home}`);
  }
  if (roots.some((path) => homes.some((h) => within(h, path)))) {
    refuse(`it holds the real home ${home}`);
  }
  rmSync(root, { recursive: true, force: true });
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
