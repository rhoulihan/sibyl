import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { indexDbPath } from "../src/core/paths";
import { openDb } from "../src/index/db";
import { IndexStore } from "../src/index/store";
import { killAllChildren, liveChildGroups } from "../src/runtime/claude-cli";
import { type LiveSession, seedEnv, startLiveSession } from "../tests/helpers/live";
import { removeLiveRoot } from "../tests/helpers/live-home";
import { type Corpus, DEFAULT_SEED } from "./src/core/types";
import { corpusDigest, generate, type LoadedCorpus, loadCorpus, writeCorpus } from "./src/generate";
import { groupIsOurs, reapRecorded, recordedGroups, stopGroups } from "./src/harness/groups";
import { DEFAULT_COST_WEIGHTS } from "./src/harness/meter";
import { benchRuntimes, EFFORT, incarnationConfig, LIMITS, MODEL } from "./src/harness/runtimes";
import { ensureResultsDir, ensureRunDirs, type RunLayout, runLayout } from "./src/run/layout";
import { type RunManifest, type RunProcess, readManifest } from "./src/run/manifest";
import { scopeFor } from "./src/run/scope";
import { loadState, newState, saveState, writeJsonAtomic } from "./src/run/state";
import { restoreAccess } from "./src/run/workspace";
import { FailureBreaker } from "./src/steps/context";
import {
  defaultStepFns,
  type LiveArgs,
  parseArgs,
  type RunContext,
  runSteps,
  type StepFns,
} from "./src/steps/orchestrate";

/**
 * The live CLI (stages 2 and 3): `SIBYL_LIVE=1 npm run bench:live -- --run-id <id> --mode
 * pilot|full [--seed S] [--steps a,b] [--arms A,C] [--clean] [--ack-crash]`. It runs real `claude`
 * children on the subscription, every one in the run's throwaway live home inside the guard.
 * `npm run bench:live` runs `bench/live.ts`, which starts this file under tsx with `TMPDIR` set to
 * the run root's `tmp/` (F1b); run as a script any other way, this refuses.
 *
 * Exit codes: 0 done, 3 paused (rerun the same command to resume), 1 error (a failed step or
 * preflight, a guard failure, a leftover in /tmp, a crash, a crashed previous session not yet
 * acknowledged), 2 not opted in or bad arguments; a signal ends it with 128 + the signal's number.
 */

/** The committed corpus lock: the default seed's corpus must match it. */
const LOCK_PATH = fileURLToPath(new URL("corpus.lock.json", import.meta.url));

/** Entries of `/tmp` a live run makes and must remove: the live `TMPDIR` and temp homes. */
const TMP_PREFIXES = ["sbl-", "sibyl-live-"];

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export type RunLiveOptions = {
  /** Where `SIBYL_LIVE` is read; default this process's env. */
  env?: NodeJS.ProcessEnv;
  /** Tests: a fake real home, a temp bench base, a stub repository and a temp system temp dir. */
  realHome?: string;
  base?: string;
  repoRoot?: string;
  sysTmp?: string;
  /** The env the live home finds the real config dir in; default this process's env. */
  liveEnv?: NodeJS.ProcessEnv;
  /** The dir whose `sbl-*` and `sibyl-live-*` entries are compared; default `/tmp`. */
  tmpDir?: string;
  /** The corpus lock file; default `bench/corpus.lock.json`. */
  lockPath?: string;
  /** Tests: steps to run instead of the real ones. */
  fns?: Partial<StepFns>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /**
   * The script sets it (F1b): refuse, making nothing, unless this process's `TMPDIR` is the run's
   * `runnerTmp`, which `npm run bench:live` (`bench/live.ts`) sets before tsx starts.
   */
  requireRunnerTmp?: boolean;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The `sbl-*` and `sibyl-live-*` entries of `dir`. */
function tmpEntries(dir: string): Set<string> {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    // A missing dir has none.
  }
  return new Set(names.filter((n) => TMP_PREFIXES.some((p) => n.startsWith(p))));
}

/** Whether process `pid` is alive (EPERM: alive, but not ours). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid a lock file holds, or NaN. */
function lockPid(path: string): number {
  try {
    return Number(readFileSync(path, "utf8").trim());
  } catch {
    return Number.NaN;
  }
}

/**
 * Takes the run's lock, `<root>/run.lock` holding this pid, so two processes never share a run
 * root (its live home, credentials copy and workspaces). Race-free (M3): the lock appears with
 * its pid already in it (a temp file hard-linked into place, which fails while a lock exists); a
 * lock whose process is gone is taken over only under a second lock, `run.lock.takeover`, made
 * the same way, after checking the stale lock is still the one read. A takeover lock left behind
 * blocks with its name. Returns the release, which removes the lock only while it is this
 * process's.
 */
function takeRunLock(path: string, runId: string): () => void {
  const mine = String(process.pid);
  const temp = `${path}.${mine}.${Date.now()}`;
  writeFileSync(temp, `${mine}\n`, { mode: 0o600 });
  const release = () => {
    if (lockPid(path) === process.pid) rmSync(path, { force: true });
  };
  try {
    try {
      linkSync(temp, path);
      return release;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = lockPid(path);
    if (Number.isInteger(holder) && holder > 0 && alive(holder)) {
      throw new Error(
        `run ${runId} is in use by process ${holder} (${path}); if that process is not a bench run, remove the lock`,
      );
    }
    const takeover = `${path}.takeover`;
    try {
      linkSync(temp, takeover);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(
        `another process is taking over the stale run lock (${takeover}); if none is, remove that file`,
      );
    }
    try {
      const now = lockPid(path);
      if (!(Number.isNaN(now) && Number.isNaN(holder)) && now !== holder) {
        throw new Error(`the run lock ${path} changed while taking it over; try again`);
      }
      // Atomically replaces the stale lock with ours.
      renameSync(temp, path);
      return release;
    } finally {
      rmSync(takeover, { force: true });
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * This repository's commit, with `+dirty` when its working tree has changes. `status` runs with
 * `--no-optional-locks`, so it never takes the index lock of a checkout someone works in (M8).
 */
export function repoCommit(repo: string): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-optional-locks", "-C", repo, ...args], {
      env,
      encoding: "utf8",
    }).trim();
  return `${git("rev-parse", "HEAD")}${git("status", "--porcelain") === "" ? "" : "+dirty"}`;
}

/** The marker of a live session that has not logged its guard check yet (I1). */
type OpenSession = {
  pid: number;
  startedAt: string;
  /** The real home's top level when the session started: `name -> "type size mtimeMs"`. */
  home: Record<string, string>;
  /** The session's live `TMPDIR`, once it exists. */
  tmpDir?: string;
};

/** The real home's top level, as the guard sees it (lstat: links not followed). */
function snapshotTop(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(home)) {
    try {
      const st = lstatSync(join(home, name));
      const type = st.isSymbolicLink() ? "l" : st.isDirectory() ? "d" : st.isFile() ? "f" : "o";
      out[name] = `${type} ${st.size} ${st.mtimeMs}`;
    } catch {
      // Gone between the listing and the stat.
    }
  }
  return out;
}

/** What changed at the real home's top level between two snapshots, one line per entry. */
function diffTop(before: Record<string, string>, after: Record<string, string>): string[] {
  const lines: string[] = [];
  for (const name of Object.keys(after).sort()) {
    if (!(name in before)) lines.push(`created ${name}`);
    else if (before[name] !== after[name])
      lines.push(`changed ${name} (${before[name]} -> ${after[name]})`);
  }
  for (const name of Object.keys(before).sort()) {
    if (!(name in after)) lines.push(`removed ${name}`);
  }
  return lines;
}

/**
 * Removes what a crashed session left that must not linger: its live `TMPDIR` (only a
 * `/tmp/sbl-…` dir) and the credentials copy in the run's live home (only through real dirs).
 */
function clearCrashed(l: RunLayout, open: OpenSession, log: (line: string) => void): void {
  if (open.tmpDir && /^\/tmp\/sbl-[A-Za-z0-9]+$/.test(open.tmpDir) && existsSync(open.tmpDir)) {
    restoreAccess(open.tmpDir);
    rmSync(open.tmpDir, { recursive: true, force: true });
    log(`removed the crashed session's TMPDIR ${open.tmpDir}`);
  }
  const dirs = [l.liveRoot, join(l.liveRoot, "home"), join(l.liveRoot, "home", ".claude")];
  const copy = join(dirs[2], ".credentials.json");
  const plain = dirs.every((d) => {
    try {
      const st = lstatSync(d);
      return st.isDirectory() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  });
  if (plain && existsSync(copy)) {
    rmSync(copy, { force: true });
    log("removed the crashed session's credentials copy");
  }
}

/**
 * The session marker a previous process left: none, a marker, or one that does not parse (a
 * write torn by a crash: m7), which counts as a crash with no snapshot to compare.
 */
function previousSession(
  path: string,
): { kind: "none" } | { kind: "open"; open: OpenSession } | { kind: "torn" } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
    throw error;
  }
  try {
    const open = JSON.parse(text) as OpenSession;
    if (open && typeof open === "object" && typeof open.pid === "number") {
      return { kind: "open", open };
    }
  } catch {
    // Torn: below.
  }
  return { kind: "torn" };
}

/** The first line of every `guard.log` entry: `<ISO time> <run id> pid <pid>`. */
const GUARD_ENTRY = /^\d{4}-\d\d-\d\dT\S+ \S+ pid \d+$/m;

/** Whether the last entry of the guard log at `path` says `GUARD FAILED` (m6); false with none. */
function lastGuardFailed(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  const entries = text.split(new RegExp(GUARD_ENTRY.source, "m"));
  return (entries.at(-1) ?? "").includes("GUARD FAILED");
}

/** Throws unless the default seed's corpus matches the committed lock. */
function checkLock(seed: string, digest: string, lockPath: string): void {
  if (seed !== DEFAULT_SEED) return;
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { digest: string };
  if (lock.digest !== digest) {
    throw new Error(
      `corpus digest ${digest} for seed ${seed} differs from the lock's ${lock.digest}: run npm run bench:gen -- --check-lock`,
    );
  }
}

/**
 * The gen step: `c` written into `l.gen` unless the corpus there already has its digest. A partly
 * written or stale `gen/` is emptied first (its dir stays: every deny list names it).
 */
function ensureCorpus(l: RunLayout, c: Corpus, log: (line: string) => void): LoadedCorpus {
  const want = corpusDigest(c);
  try {
    const loaded = loadCorpus(l.gen);
    if (loaded.digest === want) return loaded;
    log("gen: the corpus there is another one; writing it again");
  } catch {
    log("gen: no complete corpus there; writing it");
  }
  restoreAccess(l.gen);
  for (const entry of readdirSync(l.gen))
    rmSync(join(l.gen, entry), { recursive: true, force: true });
  writeCorpus(c, l.gen);
  return loadCorpus(l.gen);
}

/**
 * Writes the manifest: a new one on the run's first process; later processes must have the same
 * mode, seed and corpus, and are appended to `processes`.
 */
function writeManifest(
  l: RunLayout,
  args: LiveArgs,
  digest: string,
  proc: RunProcess,
  window: number,
): void {
  const existing = readManifest(l.files.manifest);
  if (existing) {
    if (existing.mode !== args.mode || existing.seed !== args.seed) {
      throw new Error(
        `run ${args.runId} was started as ${existing.mode} with seed ${existing.seed}; use another run id`,
      );
    }
    if (existing.corpusDigest !== digest) {
      throw new Error(
        `run ${args.runId} was started on corpus ${existing.corpusDigest}, not ${digest}: the generator changed`,
      );
    }
  }
  const manifest: RunManifest = existing
    ? { ...existing, processes: [...existing.processes, proc] }
    : {
        runId: args.runId,
        mode: args.mode,
        seed: args.seed,
        corpusDigest: digest,
        repoCommit: proc.repoCommit,
        claudeVersion: proc.claudeVersion,
        model: MODEL,
        effort: EFFORT,
        limits: LIMITS,
        autoCompactWindow: window,
        costWeights: DEFAULT_COST_WEIGHTS,
        startedAt: proc.at,
        processes: [proc],
      };
  writeFileSync(l.files.manifest, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Runs the live bench on `argv`; returns the exit code. The order is safety-critical:
 * 1. without `SIBYL_LIVE=1`, or with bad arguments, it returns 2 having made nothing;
 * 2. the private results dir (0700) and the bench base are made BEFORE the guard starts (a new
 *    real-home entry made later would fail it), then every run-root dir a deny names;
 * 3. the run lock is taken (race-free), so no two processes share the run root;
 * 4. every child group a previous process left recorded is stopped, once verified as the run's
 *    (I4); a previous session that never logged its guard check (a crash or a kill) refuses the
 *    start, showing what changed at the real home's top level since it began (nothing to show when
 *    its marker is torn: m7), and so does one whose guard check logged GUARD FAILED (m6), until
 *    the operator passes `--ack-crash` (I1), which is logged in `guard.log`: a new snapshot never
 *    silently absorbs a crashed or failed run's damage;
 * 5. the bench's exit, signal and crash handlers are registered BEFORE the live home's, so on
 *    any exit children are stopped first and the session ends after (guard, credentials copy);
 * 6. the `sbl-*` and `sibyl-live-*` entries of /tmp are listed; the session marker is written
 *    (temp + rename);
 * 7. the live session starts (a throwaway home, the credentials copied in, the guard);
 * 8. `SIBYL_HOME` and its `config.json`, the corpus lock check, the manifest, the corpus;
 * 9. the steps (`runSteps`; the preflight and the calibration gate every later step);
 * 10. however it ends (a return, an error, a signal, an uncaught exception or rejection, any
 *     `exit`): children stopped (SIGTERM, up to 2 s, SIGKILL; recorded groups too), the session
 *     ended (env restored, credentials copy deleted, the guard checked, its lines printed and
 *     appended to `guard.log`, then the marker removed), /tmp compared, `--clean` if due, the
 *     lock released. A guard failure or a leftover in /tmp exits 1, results kept.
 * On SIGINT, SIGTERM or SIGHUP: exit 128 + n; on a crash: exit 1.
 * `--clean` removes the run root (still under the lock) only when the report step is done and
 * its verdict is not INCOMPLETE (I5); the results dir stays.
 */
export async function runLive(argv: string[], o: RunLiveOptions = {}): Promise<number> {
  const out = o.out ?? ((line: string) => console.log(line));
  const err = o.err ?? ((line: string) => console.error(line));
  if ((o.env ?? process.env).SIBYL_LIVE !== "1") {
    err("sibyl-bench: refusing to run live claude children: set SIBYL_LIVE=1 to opt in");
    return 2;
  }
  let args: LiveArgs;
  let l: RunLayout;
  try {
    args = parseArgs(argv);
    l = runLayout(args.runId, {
      realHome: o.realHome,
      base: o.base,
      repoRoot: o.repoRoot,
      sysTmp: o.sysTmp,
    });
  } catch (error) {
    err(`sibyl-bench: ${message(error)}`);
    err(
      "usage: SIBYL_LIVE=1 npm run bench:live -- --run-id <id> --mode pilot|full [--seed S] [--steps a,b] [--arms A,C] [--clean] [--ack-crash]",
    );
    return 2;
  }
  // F1b: tsx cached the bench's own code (the generator included) under this process's TMPDIR
  // before any of this ran; only the run root, which every role is denied, may hold it.
  if (o.requireRunnerTmp && resolve(process.env.TMPDIR ?? "/tmp") !== l.runnerTmp) {
    err(
      `sibyl-bench: TMPDIR ${process.env.TMPDIR ?? "(unset)"} must be the run's ${l.runnerTmp}, so tsx's cache of the bench stays where no arm can read it: start it with npm run bench:live`,
    );
    return 2;
  }
  const log = (line: string) => {
    err(`sibyl-bench: ${line}`);
    try {
      appendFileSync(join(l.results, "run.log"), `${new Date().toISOString()} ${line}\n`, {
        mode: 0o600,
      });
    } catch {
      // The log is a convenience; stderr has the line.
    }
  };

  // 2. The results dir and the base before the guard; the run-root dirs every deny names.
  // 3. One process per run root.
  let releaseLock: () => void;
  try {
    ensureResultsDir(l);
    mkdirSync(l.base, { recursive: true, mode: 0o700 });
    ensureRunDirs(l);
    releaseLock = takeRunLock(join(l.root, "run.lock"), args.runId);
  } catch (error) {
    err(`sibyl-bench: ${message(error)}`);
    return 1;
  }
  const liveHome = join(l.liveRoot, "home");
  const marker = `HOME=${liveHome}`;
  const markerPath = join(l.results, "session-open.json");

  // 4. What a previous process left: its children's groups, a session it never ended (its marker
  // whole or torn: m7), and a guard check that failed (m6). Each needs the operator's --ack-crash.
  try {
    reapRecorded(l.coord, marker, log);
    const previous = previousSession(markerPath);
    const failed = lastGuardFailed(l.files.guardLog);
    if (previous.kind === "open") {
      const open = previous.open;
      err(
        `sibyl-bench: the previous session of run ${args.runId} (pid ${open.pid}, started ${open.startedAt}) ended without its guard check: it crashed or was killed`,
      );
      const diff = diffTop(open.home ?? {}, snapshotTop(l.realHome));
      err(
        `sibyl-bench: the real home's top level since that session started: ${diff.length === 0 ? "no change" : ""}`,
      );
      for (const line of diff) err(`sibyl-bench:   ${line}`);
      clearCrashed(l, open, log);
    } else if (previous.kind === "torn") {
      err(
        `sibyl-bench: the previous session of run ${args.runId} ended without its guard check, and its session marker ${markerPath} does not parse (a write torn by a crash): there is no snapshot of the real home to compare, and its TMPDIR is unknown (look for /tmp/sbl-* it left)`,
      );
      clearCrashed(l, { pid: 0, startedAt: "", home: {} }, log);
    }
    if (failed) {
      err(
        `sibyl-bench: the previous session of run ${args.runId} ended, but its guard check logged GUARD FAILED (see ${l.files.guardLog})`,
      );
    }
    if (previous.kind !== "none" || failed) {
      err("sibyl-bench: worktrees are not compared here: check git status in every sibyl worktree");
      if (!args.ackCrash) {
        err(
          "sibyl-bench: inspect the real home and the worktrees, then rerun with --ack-crash to start a new guard snapshot",
        );
        releaseLock();
        return 1;
      }
      const what = [
        ...(previous.kind !== "none" ? ["a session that ended without its guard check"] : []),
        ...(failed ? ["a guard check that failed"] : []),
      ].join(" and ");
      log(`--ack-crash: the operator acknowledged ${what}; a new guard snapshot starts now`);
      // Logged, so the next start sees the acknowledgement as the last entry, not the failure.
      appendFileSync(
        l.files.guardLog,
        `${new Date().toISOString()} ${args.runId} pid ${process.pid}\n--ack-crash: the operator acknowledged ${what}\n`,
        { mode: 0o600 },
      );
      rmSync(markerPath, { force: true });
    } else if (args.ackCrash) {
      log("--ack-crash: no crashed session or failed guard check to acknowledge");
    }
  } catch (error) {
    err(`sibyl-bench: ${message(error)}`);
    releaseLock();
    return 1;
  }

  let session: LiveSession | undefined;
  let sessionStarted = false;
  let markerWritten = false;
  let guardFailed = false;
  let released = false;
  const savedSibylHome = process.env.SIBYL_HOME;

  /**
   * Stops every child: this process's own groups and every group recorded under coord/ that is
   * verified as the run's (an MCP server's incarnations), SIGTERM then SIGKILL after up to 2 s;
   * then the group files go.
   */
  const stopChildren = () => {
    const recorded = recordedGroups(l.coord);
    const ours = recorded.groups.filter((g) => groupIsOurs(g, marker));
    stopGroups([...liveChildGroups(), ...ours]);
    killAllChildren();
    for (const file of recorded.files) rmSync(file, { force: true });
  };
  /** Ends the live session once, logs its guard check, then removes the session marker. */
  const endSession = () => {
    if (!session) {
      if (markerWritten && !sessionStarted) rmSync(markerPath, { force: true });
      return;
    }
    const s = session;
    session = undefined;
    let lines: string[];
    try {
      lines = s.end();
    } catch (error) {
      // Logged as GUARD FAILED whatever failed, so the next start refuses until --ack-crash (m6).
      const why = message(error);
      lines = [
        why.includes("GUARD FAILED")
          ? why
          : `GUARD FAILED: the session did not end cleanly: ${why}`,
      ];
      guardFailed = true;
    }
    if (savedSibylHome === undefined) delete process.env.SIBYL_HOME;
    else process.env.SIBYL_HOME = savedSibylHome;
    for (const line of lines) (guardFailed ? err : out)(line);
    try {
      appendFileSync(
        l.files.guardLog,
        `${new Date().toISOString()} ${args.runId} pid ${process.pid}\n${lines.join("\n")}\n`,
        { mode: 0o600 },
      );
      // Logged: the session is accounted for. Unlogged, the marker stays and the next start asks.
      rmSync(markerPath, { force: true });
    } catch (error) {
      err(`sibyl-bench: could not append to ${l.files.guardLog}: ${message(error)}`);
    }
  };
  /** Children first, then the session, then the lock: synchronous and idempotent. */
  const shutDown = () => {
    stopChildren();
    endSession();
    if (!released) {
      released = true;
      releaseLock();
    }
  };
  // 5. Registered before the live home's handlers.
  const killChildrenFirst = () => {
    shutDown();
    if (guardFailed) process.exitCode = 1;
  };
  const onBenchSignal = (signal: NodeJS.Signals) => {
    err(`sibyl-bench: ${signal}: stopping children and ending the session (rerun to resume)`);
    shutDown();
    process.exit(128 + constants.signals[signal]);
  };
  const onBenchCrash = (error: unknown) => {
    log(`crashed: ${message(error)}`);
    shutDown();
    process.exit(1);
  };
  process.on("exit", killChildrenFirst);
  for (const signal of SIGNALS) process.on(signal, onBenchSignal);
  process.on("uncaughtException", onBenchCrash);
  process.on("unhandledRejection", onBenchCrash);

  let code = 1;
  let db: ReturnType<typeof openDb> | undefined;
  // 6. What /tmp held before the live home made its TMPDIR; the marker, before the snapshot.
  const tmpDir = o.tmpDir ?? "/tmp";
  const tmpBefore = tmpEntries(tmpDir);
  try {
    const open: OpenSession = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      home: snapshotTop(l.realHome),
    };
    // Temp + rename (m7): a crash mid-write leaves no torn marker.
    writeJsonAtomic(markerPath, open);
    markerWritten = true;
    // 7. The live session.
    session = startLiveSession({
      root: l.liveRoot,
      extraLiveDirs: [l.root],
      realHome: o.realHome,
      env: o.liveEnv,
      repo: o.repoRoot,
    });
    sessionStarted = true;
    writeJsonAtomic(markerPath, { ...open, tmpDir: session.live.tmpDir });
    // 8. The bench's Sibyl home and config; the corpus, checked against the lock first.
    process.env.SIBYL_HOME = l.sibylHome;
    writeFileSync(
      join(l.sibylHome, "config.json"),
      `${JSON.stringify(incarnationConfig(l), null, 2)}\n`,
      { mode: 0o600 },
    );
    const c = generate(args.seed);
    const digest = corpusDigest(c);
    checkLock(args.seed, digest, o.lockPath ?? LOCK_PATH);
    const config = incarnationConfig(l);
    const proc: RunProcess = {
      at: new Date().toISOString(),
      pid: process.pid,
      claudeVersion: execFileSync(config.claudeBin, ["--version"], {
        env: seedEnv(),
        encoding: "utf8",
        timeout: 60_000,
      }).trim(),
      repoCommit: repoCommit(l.repoRoot),
      steps: args.steps,
      arms: args.arms,
    };
    writeManifest(l, args, digest, proc, scopeFor(args.mode, c).autoCompactWindow);
    const corpus = ensureCorpus(l, c, log);
    const scope = scopeFor(args.mode, corpus);
    const state = loadState(l.files.state) ?? newState(args.runId, args.mode, args.seed);
    if (state.mode !== args.mode || state.seed !== args.seed) {
      throw new Error(`run ${args.runId}'s state is ${state.mode} with seed ${state.seed}`);
    }
    db = openDb(indexDbPath(l.sibylHome));
    const store = new IndexStore(db);
    const live = session;
    const ctx: RunContext = {
      layout: l,
      scope,
      corpus,
      state,
      saveState: () => saveState(l.files.state, state),
      rt: benchRuntimes(l, scope),
      store,
      log,
      breaker: new FailureBreaker(),
      guardCheck: () => live.check(),
      claudeVersion: proc.claudeVersion,
    };
    // 9. The steps.
    const result = await runSteps(ctx, args.steps, args.arms, { ...defaultStepFns(), ...o.fns });
    code = result === "done" ? 0 : 3;
  } catch (error) {
    log(`stopped: ${message(error)}`);
    code = 1;
  } finally {
    // 10. Children first, then the session (the credentials copy and the guard), then the rest.
    stopChildren();
    try {
      db?.close();
    } catch {
      // Already closed.
    }
    endSession();
    if (guardFailed) {
      err("sibyl-bench: GUARD FAILED: the results are kept; see guard.log");
      code = 1;
    }
    const left = [...tmpEntries(tmpDir)].filter((name) => !tmpBefore.has(name));
    if (left.length > 0) {
      err(`sibyl-bench: the run left entries in ${tmpDir}: ${left.join(", ")}`);
      code = 1;
    }
    // --clean, still under the lock, once the report step is done with a verdict (I5).
    if (args.clean) {
      if (code === 0 && reportFinished(l)) {
        try {
          restoreAccess(l.root);
          removeLiveRoot(l.root, l.realHome);
          log(`--clean: removed the run root ${l.root}; the results stay in ${l.results}`);
        } catch (error) {
          log(`--clean failed: ${message(error)}`);
          code = 1;
        }
      } else {
        log("--clean: not cleaning: the report step is not done with a verdict (not INCOMPLETE)");
      }
    }
    if (!released) {
      released = true;
      releaseLock();
    }
    process.off("exit", killChildrenFirst);
    for (const signal of SIGNALS) process.off(signal, onBenchSignal);
    process.off("uncaughtException", onBenchCrash);
    process.off("unhandledRejection", onBenchCrash);
  }
  return code;
}

/** Whether the report step is done and its verdict is not INCOMPLETE (I5). */
function reportFinished(l: RunLayout): boolean {
  try {
    const state = loadState(l.files.state);
    const report = JSON.parse(readFileSync(l.files.reportJson, "utf8")) as {
      verdict?: { label?: string };
    };
    return (
      state?.steps.report === "done" &&
      typeof report.verdict?.label === "string" &&
      report.verdict.label !== "INCOMPLETE"
    );
  } catch {
    return false;
  }
}

// Only as a script: importing this module (as the tests do) runs nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLive(process.argv.slice(2), { requireRunnerTmp: true }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`sibyl-bench: ${message(error)}`);
      process.exit(1);
    },
  );
}
