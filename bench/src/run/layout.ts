import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CREDENTIAL_DIRS, CREDENTIAL_FILES } from "../../../src/isolation/rules";
import { realPath } from "../../../src/isolation/settings";
import { realHome } from "../../../tests/helpers/live-home";
import { ARMS, type Arm, SPECIALISTS, type Specialist, type TaskId } from "../core/types";

/** A run id: lowercase, digits and dashes, 3–64 characters, not starting with a dash. */
export const RUN_ID = /^[a-z0-9][a-z0-9-]{2,63}$/;

/** Where run roots live: outside the real home, and kept across reboots. */
export const BENCH_BASE = "/var/tmp/sibyl-bench";

/** The private results dir's parent, in the real home: `~/sibyl-bench-results`. */
export const RESULTS_PARENT = "sibyl-bench-results";

/** The system temp dir: Claude Code's per-user temp roots and the tsx and node caches live here. */
export const SYS_TMP = "/tmp";

/** The runner process's `TMPDIR` under the run root (F1b): `bench/live.ts` sets it. */
export const RUNNER_TMP = "tmp";

/** The arms that get task workspaces (A0 has none). */
const WS_TASK_ARMS = ["A", "B", "C", "D"] as const;

/** This repository: `bench/src/run` is three levels down. */
const THIS_REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

/** The kinds of child a run starts; each gets its own limits and deny list. */
export const ROLES = [
  "specialist",
  "generalist",
  "register",
  "incarnation",
  "coordinator",
  "answer-B",
  "answer-C",
  "answer-D",
  "task-A",
  "task-B",
  "task-C",
  "task-D",
  "judge",
  "extract",
] as const;
export type Role = (typeof ROLES)[number];

/** Every path a run uses. Pure: `runLayout` makes nothing on disk. */
export type RunLayout = {
  runId: string;
  repoRoot: string;
  realHome: string;
  /** Where run roots live (`BENCH_BASE` unless a test gives another). */
  base: string;
  /** `<base>/<runId>`: the persistent run root. */
  root: string;
  /** `root/live`: the persistent live home (`startLiveSession({ root })`). */
  liveRoot: string;
  /** `root/sibyl-home`: the bench's `SIBYL_HOME`. */
  sibylHome: string;
  /** `root/gen`: the generated corpus, answer key included. */
  gen: string;
  /** `root/coord`: arm A's per-answer MCP configs. */
  coord: string;
  /**
   * `root/tmp`: the runner process's `TMPDIR` (F1b), so the tsx cache of the bench's own code (the
   * generator included) lands where every role is denied, never in the system temp dir.
   */
  runnerTmp: string;
  /** The system temp dir (`SYS_TMP` unless a test gives another): see `armDenies`. */
  sysTmp: string;
  /**
   * `root/preflight/sibyl-home`: the preflight's own `SIBYL_HOME`, holding only its throwaway
   * probe window (m2), never the run's windows; removed with the preflight's scratch dir.
   */
  preflightSibylHome: string;
  /** `<realHome>/sibyl-bench-results/<runId>`: the private results. */
  results: string;
  ws: {
    specialist(s: Specialist): string;
    generalist: string;
    question(arm: Arm, rep: number, qid: string): string;
    task(arm: Arm, rep: number, taskId: TaskId): string;
  };
  files: {
    state: string;
    manifest: string;
    answers: string;
    tasks: string;
    grades: string;
    usage: string;
    rTruth: string;
    calibration: string;
    spotcheck: string;
    reportMd: string;
    reportJson: string;
    guardLog: string;
  };
  dirs: { transcripts: string; handoffs: string; cards: string; diffs: string };
};

/** Throws `bad run id` unless `runId` matches `RUN_ID`. */
export function checkRunId(runId: string): void {
  if (!RUN_ID.test(runId)) {
    throw new Error(`bad run id ${JSON.stringify(runId)}: use ${RUN_ID.source}`);
  }
}

function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

/** Both spellings of `path`: resolved, and real (through its deepest existing ancestor). */
function spellings(path: string): string[] {
  return [...new Set([resolve(path), realPath(path)])];
}

function inside(path: string, dir: string): boolean {
  const dirs = spellings(dir);
  return spellings(path).some((p) => dirs.some((d) => within(p, d)));
}

/**
 * The layout of run `runId`. Throws on a bad run id, and on a base that is relative or inside the
 * real home (every live path must lie outside it). Workspace paths refuse ids that would leave
 * their dir.
 */
export function runLayout(
  runId: string,
  o: { realHome?: string; base?: string; repoRoot?: string; sysTmp?: string } = {},
): RunLayout {
  checkRunId(runId);
  const home = resolve(o.realHome ?? realHome());
  const base = o.base ?? BENCH_BASE;
  if (!isAbsolute(base)) throw new Error(`bench base is not absolute: ${base}`);
  if (inside(base, home)) throw new Error(`bench base is inside the real home: ${base}`);
  const root = join(base, runId);
  const results = join(home, RESULTS_PARENT, runId);
  const at = (...parts: string[]) => join(root, ...parts);
  const res = (name: string) => join(results, name);
  const arm = (a: Arm, allowed: readonly Arm[]) => {
    if (!allowed.includes(a)) throw new Error(`bad arm ${JSON.stringify(a)}`);
    return a;
  };
  const rep = (r: number) => {
    if (!Number.isInteger(r) || r < 1) throw new Error(`bad rep ${r}`);
    return `r${r}`;
  };
  const id = (kind: string, value: string) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(value)) {
      throw new Error(`bad ${kind} id ${JSON.stringify(value)}`);
    }
    return value;
  };
  return {
    runId,
    repoRoot: resolve(o.repoRoot ?? THIS_REPO),
    realHome: home,
    base,
    root,
    liveRoot: at("live"),
    sibylHome: at("sibyl-home"),
    gen: at("gen"),
    coord: at("coord"),
    runnerTmp: at(RUNNER_TMP),
    sysTmp: resolve(o.sysTmp ?? SYS_TMP),
    preflightSibylHome: at("preflight", "sibyl-home"),
    results,
    ws: {
      specialist(s) {
        if (!SPECIALISTS.includes(s)) throw new Error(`bad specialist ${JSON.stringify(s)}`);
        return at("ws", "specialists", s);
      },
      generalist: at("ws", "generalist"),
      question: (a, r, qid) => at("ws", "q", arm(a, ARMS), rep(r), id("question", qid)),
      task: (a, r, taskId) => at("ws", "t", arm(a, WS_TASK_ARMS), rep(r), id("task", taskId)),
    },
    files: {
      state: res("state.json"),
      manifest: res("manifest.json"),
      answers: res("answers.jsonl"),
      tasks: res("tasks.jsonl"),
      grades: res("grades.jsonl"),
      usage: res("usage.jsonl"),
      rTruth: res("r-truth.json"),
      calibration: res("calibration.json"),
      spotcheck: res("spot-check.md"),
      reportMd: res("report.md"),
      reportJson: res("report.json"),
      guardLog: res("guard.log"),
    },
    dirs: {
      transcripts: res("transcripts"),
      handoffs: res("handoffs"),
      cards: res("cards"),
      diffs: res("diffs"),
    },
  };
}

/** `root/git`: the runner's git dirs, one per workspace, outside every workspace (C1/C2). */
function gitStore(l: RunLayout): string {
  return join(l.root, "git");
}

/**
 * The runner's git dir for workspace `ws`: `root/git/<ws relative to root>`. It is outside every
 * workspace and denied to every role, so no arm can read or change it. Throws for a workspace not
 * under the run root, or one inside the git store itself.
 */
export function runnerGitDir(l: RunLayout, ws: string): string {
  const rel = relative(l.root, resolve(ws));
  if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error(`runnerGitDir: ${ws} is not under the run root ${l.root}`);
  }
  if (rel === "git" || rel.startsWith("git/")) {
    throw new Error(`runnerGitDir: ${ws} is inside the runner git store`);
  }
  return join(gitStore(l), rel);
}

/** The run-root dirs a deny names: they exist before any child runs (`ensureRunDirs`). */
function runDirs(l: RunLayout): string[] {
  return [
    join(l.liveRoot, "home", ".claude"),
    l.gen,
    l.coord,
    l.runnerTmp,
    gitStore(l),
    l.sibylHome,
    ...SPECIALISTS.map((s) => l.ws.specialist(s)),
    l.ws.generalist,
    ...ARMS.map((a) => join(l.root, "ws", "q", a)),
    ...WS_TASK_ARMS.map((a) => join(l.root, "ws", "t", a)),
  ];
}

/** Every worktree of the repository at `repo`, the main checkout first. Throws when git fails. */
function worktrees(repo: string): string[] {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  let out: string;
  try {
    out = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(`armDenies: cannot list the worktrees of ${repo}`);
  }
  return out
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

/** Claude Code's project-dir name for `dir`: every character but a letter or digit is `-`. */
function projectSlug(dir: string): string {
  return dir.replaceAll(/[^A-Za-z0-9]/g, "-");
}

/** The entries of `dir`, as paths; none when it is missing. Throws on any other error. */
function entriesOf(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * What other processes left in the system temp dir that a child must not read (F1a): every entry
 * of Claude Code's per-user temp roots (`claude-<uid>`, `claude-host-<uid>`: other sessions' task
 * outputs and scratchpads, which can hold answer-key text) but the child's own project dirs
 * (`own`, by name: Claude Code makes its session dirs there), and the tsx and node compile caches
 * (`tsx-<uid>`, `node-compile-cache`: the bench's own code, generator included). Only what exists
 * now is listed.
 */
function sysTmpDenies(l: RunLayout, own: string[]): string[] {
  const uid = process.getuid?.() ?? 0;
  const ownNames = new Set(own.flatMap((dir) => spellings(dir).map(projectSlug)));
  const claudeRoots = [`claude-${uid}`, `claude-host-${uid}`].map((name) => join(l.sysTmp, name));
  const caches = [`tsx-${uid}`, "node-compile-cache"].map((name) => join(l.sysTmp, name));
  return [
    ...claudeRoots.flatMap(entriesOf).filter((path) => !ownNames.has(basename(path))),
    ...caches.filter((path) => existsSync(path)),
  ];
}

/**
 * The paths a child of `role` running in `cwd` may neither read nor edit (its
 * `extraProtectedPaths`), per the isolation ruling and P5/P10:
 * - this run's `gen` (the answer key: registry, questions, hidden tests), `coord`, the runner's
 *   `TMPDIR` (`runnerTmp`), the runner git store, the bench `SIBYL_HOME` and the live config dir
 *   (the last two are also denied by `src/`; listed so the deny never rests on the process env);
 * - every specialist, generalist, question and task workspace;
 * - the results parent `~/sibyl-bench-results` and this run's results, every other run root
 *   under the base, and every worktree of the Sibyl repository;
 * - the real home's credential paths, `.claude`, `.claude.json` and `.sibyl`;
 * - in the system temp dir (F1a): every entry of Claude Code's per-user temp roots but the child's
 *   own project dirs, and the tsx and node compile caches (`sysTmpDenies`).
 *
 * An entry that contains `cwd` is left out, so a role keeps its own workspace; an incarnation also
 * keeps every specialist workspace (it forks there).
 *
 * Required paths must exist, else this throws (I2): every run-root dir (`ensureRunDirs`), the
 * results parent and this run's results (`ensureResultsDir`, before the guard starts), and the
 * repository. A deny that vanished silently would open the answer key. Only the optional paths,
 * the real home's credential paths, a pruned worktree and the system temp dir's entries, are
 * listed while they exist (P5): a sandbox mask for a missing path may leave a mount point behind,
 * and in the real home that is the 2026-12-09 incident. Throws for an unknown role, an unreadable
 * base or temp root (anything but ENOENT), or when the repository's worktrees cannot be listed.
 */
export function armDenies(l: RunLayout, role: Role, cwd: string): string[] {
  if (!ROLES.includes(role)) throw new Error(`unknown role ${JSON.stringify(role)}`);
  const required = [...runDirs(l), join(l.realHome, RESULTS_PARENT), l.results, l.repoRoot];
  const missing = required.filter((path) => !existsSync(path));
  if (missing.length > 0) {
    throw new Error(
      `armDenies: required deny paths are missing (make them before any arm runs): ${missing.join(", ")}`,
    );
  }
  let siblings: string[] = [];
  try {
    siblings = readdirSync(l.base)
      .filter((name) => name !== l.runId)
      .map((name) => join(l.base, name));
  } catch (error) {
    // Only a base that is not there means no other runs; anything else must not hide them.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const home = (name: string) => join(l.realHome, name);
  const optional = [
    ...worktrees(l.repoRoot),
    ...CREDENTIAL_DIRS.map(home),
    ...CREDENTIAL_FILES.map(home),
    home(".claude"),
    home(".claude.json"),
    home(".sibyl"),
  ].filter((path) => existsSync(path));
  const specialistWs = SPECIALISTS.map((s) => l.ws.specialist(s));
  // An incarnation forks in the specialist workspaces: their project dirs are its own.
  const own = role === "incarnation" ? [cwd, ...specialistWs] : [cwd];
  return [...new Set([...required, ...siblings, ...optional, ...sysTmpDenies(l, own)])].filter(
    (entry) => !inside(cwd, entry) && !(role === "incarnation" && specialistWs.includes(entry)),
  );
}

/** Makes `dir` (0700) when missing, refuses a symlink, and tightens it to 0700. */
function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`run dir is a symlink: ${dir}`);
  chmodSync(dir, 0o700);
}

/**
 * Makes the results parent `~/sibyl-bench-results`, this run's results and their subdirs, each
 * 0700. Call it before the guard starts: a new real-home entry made later fails the guard.
 */
export function ensureResultsDir(l: RunLayout): void {
  privateDir(join(l.realHome, RESULTS_PARENT));
  privateDir(l.results);
  for (const dir of Object.values(l.dirs)) privateDir(dir);
}

/**
 * Makes every run-root dir a deny names (0700), so no deny ever names a missing path, and
 * tightens the run root to 0700. Makes nothing in the real home: the results dir is the caller's,
 * made before the guard starts.
 */
export function ensureRunDirs(l: RunLayout): void {
  privateDir(l.root);
  for (const dir of runDirs(l)) privateDir(dir);
}
