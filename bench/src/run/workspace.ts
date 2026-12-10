import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { realHome } from "../../../tests/helpers/live-home";
import type { Specialist } from "../core/types";
import { renderTranscript } from "./transcripts";

// Workspaces are plain dirs a model may write. The runner tracks each one with git, and that git
// runs outside every Claude sandbox, so (ruling C1/C2, all three layers):
// (a) the repository lives in a runner-owned git dir outside the workspace (`runnerGitDir`, under
//     the run root and denied to every arm), and every call names it with --git-dir/--work-tree;
// (b) before every call, every `.git` entry in the workspace, at any depth, is removed (lstat
//     walk, links never followed), so git never reads a model's repository or nested repo;
// (c) every call runs inside bwrap: the real home, /tmp and /var/tmp hidden, / read-only, only the
//     workspace and its git dir writable, no network; with no user, system or env git config, and
//     hooks, fsmonitor, attribute and exclude files and reflogs off. The runner's config names no
//     filter, diff or merge driver.

/** What a workspace holds besides the fixture. Every `from` is a dir on disk. */
export type WorkspaceSpec = {
  /** The fixture dir (`gen/fixture`), copied to the workspace root. */
  fixture: string;
  /** `<from>/<s>/` → `<under>/<s>/` for each specialist (`from` is `gen/kb`). */
  kb?: { from: string; specialists: Specialist[]; under: "kb" | "context/kb" };
  /** `<from>/<s>.md` → `context/handoff/<s>.md`. */
  handoffs?: { from: string; specialists: Specialist[] };
  /** `<from>/<s>.jsonl`, rendered by `renderTranscript`, → `context/transcripts/<s>.txt`. */
  transcripts?: { from: string; specialists: Specialist[] };
};

/** The runner git dir's whole config: no driver of any kind. */
const SAFE_GIT_CONFIG =
  "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = false\n";

/** On every runner git command: no hooks, no fsmonitor, no attribute or exclude file, no reflog. */
export const SAFE_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.excludesFile=/dev/null",
  "-c",
  "core.logAllRefUpdates=false",
];

const COMMIT_FLAGS = [
  "-c",
  "user.name=bench",
  "-c",
  "user.email=bench@invalid",
  "-c",
  "commit.gpgsign=false",
];

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

/** The bwrap binary on PATH, or undefined when there is none. */
export function findBwrap(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(dir, "bwrap");
    if (dir && existsSync(path)) return path;
  }
  return undefined;
}

/** The bwrap binary; throws when there is none: runner git never runs unwrapped. */
function bwrap(): string {
  const path = findBwrap();
  if (!path) throw new Error("bwrap not found: runner git cannot run safely");
  return path;
}

/**
 * The bwrap prefix every runner git call runs under: `/` read-only; the real home, `/tmp` and
 * `/var/tmp` hidden behind empty tmpfs mounts; only `ws` and `gitDir` bound writable; every
 * namespace unshared (no network); `HOME` the git dir. Throws when bwrap is missing.
 */
export function runnerGitWrap(ws: string, gitDir: string): string[] {
  return [
    bwrap(),
    "--ro-bind",
    "/",
    "/",
    "--tmpfs",
    realHome(),
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/var/tmp",
    "--bind",
    ws,
    ws,
    "--bind",
    gitDir,
    gitDir,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--unshare-all",
    "--die-with-parent",
    "--setenv",
    "HOME",
    gitDir,
    "--chdir",
    ws,
    "--",
  ];
}

/**
 * Removes every `.git` entry (file, dir or link; the name in any case) anywhere in `ws`, walking
 * with lstat and never into a link, and returns the removed paths. A link is removed, never its
 * target.
 */
export function removeGitEntries(ws: string): string[] {
  const removed: string[] = [];
  const queue = [ws];
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.name.toLowerCase() === ".git") {
        rmSync(path, { recursive: true, force: true });
        removed.push(path);
      } else if (entry.isDirectory()) {
        queue.push(path);
      }
    }
  }
  return removed;
}

/**
 * Layer (c)'s env for every runner git call: this process's env without any `GIT_*` key (no
 * `GIT_DIR`, no `GIT_CONFIG_*` that could define a filter), and no user or system git config.
 */
export function runnerGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return { ...env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
}

/** Throws unless `gitDir` lies outside `ws` and neither holds the other, nor is a link. */
function checkPair(ws: string, gitDir: string): void {
  const [w, g] = [resolve(ws), resolve(gitDir)];
  if (within(g, w) || within(w, g)) {
    throw new Error(`the runner git dir ${gitDir} must lie outside the workspace ${ws}`);
  }
  for (const path of [w, g]) {
    if (lstatOrUndefined(path)?.isSymbolicLink()) throw new Error(`${path} is a symlink`);
  }
}

/**
 * One runner git call on workspace `ws` with the runner's git dir `gitDir`: the workspace's `.git`
 * entries go first (each one named on stderr), then git runs inside `runnerGitWrap`.
 */
function git(ws: string, gitDir: string, args: string[]): string {
  checkPair(ws, gitDir);
  if (!lstatOrUndefined(join(gitDir, "config"))?.isFile()) {
    throw new Error(`no runner git repository at ${gitDir}`);
  }
  const wrap = runnerGitWrap(ws, gitDir);
  for (const path of removeGitEntries(ws)) {
    process.stderr.write(`sibyl-bench: removed a .git a model left in its workspace: ${path}\n`);
  }
  return execFileSync(
    wrap[0],
    [
      ...wrap.slice(1),
      "git",
      `--git-dir=${gitDir}`,
      `--work-tree=${ws}`,
      ...SAFE_GIT_FLAGS,
      ...args,
    ],
    {
      cwd: ws,
      env: runnerGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    },
  );
}

/** The longest dir path the walk below enters; deeper subtrees are moved up first. */
const SHALLOW = 2048;

/**
 * Gives the owner full access again to every directory in `dir`, walking with lstat and never
 * into a link (a link's target is never changed), so the runner can reset or remove a workspace a
 * model made unreadable. A subtree whose path would pass `SHALLOW` characters is first moved up
 * to `dir/.sibyl-shallow-<n>`, so no path the runner handles ever reaches PATH_MAX (a model can
 * build a tree deeper than that one short `cd` at a time). Files keep their modes. A missing
 * `dir` is left alone.
 */
export function restoreAccess(dir: string): void {
  if (!lstatOrUndefined(dir)?.isDirectory()) return;
  let moved = 0;
  const queue = [dir];
  while (queue.length > 0) {
    const path = queue.shift() as string;
    const mode = lstatSync(path).mode & 0o7777;
    if ((mode & 0o700) !== 0o700) chmodSync(path, mode | 0o700);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let child = join(path, entry.name);
      if (child.length > SHALLOW) {
        let up = join(dir, `.sibyl-shallow-${moved++}`);
        while (lstatOrUndefined(up)) up = join(dir, `.sibyl-shallow-${moved++}`);
        renameSync(child, up);
        child = up;
      }
      queue.push(child);
    }
  }
}

/**
 * Makes a workspace in `dir` (missing or empty; made 0700): the fixture, then the KBs, handoffs
 * and rendered transcripts the spec names. Then the runner's repository in `gitDir` (outside the
 * workspace; any old one there is replaced) with one commit, `fixture`, holding all of it. The
 * workspace itself holds no `.git`.
 */
export function makeWorkspace(dir: string, spec: WorkspaceSpec, gitDir: string): void {
  checkPair(dir, gitDir);
  if (lstatOrUndefined(dir) && readdirSync(dir).length > 0) {
    throw new Error(`makeWorkspace: ${dir} is not empty`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const copy = { recursive: true, errorOnExist: true, force: false };
  cpSync(spec.fixture, dir, copy);
  for (const s of spec.kb?.specialists ?? []) {
    cpSync(join(spec.kb?.from ?? "", s), join(dir, spec.kb?.under ?? "kb", s), copy);
  }
  if (spec.handoffs) {
    mkdirSync(join(dir, "context", "handoff"), { recursive: true });
    for (const s of spec.handoffs.specialists) {
      copyFileSync(join(spec.handoffs.from, `${s}.md`), join(dir, "context", "handoff", `${s}.md`));
    }
  }
  if (spec.transcripts) {
    mkdirSync(join(dir, "context", "transcripts"), { recursive: true });
    for (const s of spec.transcripts.specialists) {
      const text = renderTranscript(join(spec.transcripts.from, `${s}.jsonl`));
      writeFileSync(join(dir, "context", "transcripts", `${s}.txt`), text);
    }
  }
  rmSync(gitDir, { recursive: true, force: true });
  mkdirSync(gitDir, { recursive: true, mode: 0o700 });
  const wrap = runnerGitWrap(dir, gitDir);
  execFileSync(
    wrap[0],
    [...wrap.slice(1), "git", `--git-dir=${gitDir}`, "init", "-q", "-b", "main"],
    {
      env: runnerGitEnv(),
      stdio: "pipe",
    },
  );
  rmSync(join(gitDir, "hooks"), { recursive: true, force: true });
  writeFileSync(join(gitDir, "config"), SAFE_GIT_CONFIG);
  git(dir, gitDir, ["add", "-A", "--force"]);
  git(dir, gitDir, [...COMMIT_FLAGS, "commit", "-q", "--no-verify", "-m", "fixture"]);
}

/**
 * Puts the workspace back to its last commit: `git reset --hard && git clean -ffdx`, after the
 * owner's access to every dir in it is restored.
 */
export function resetWorkspace(dir: string, gitDir: string): void {
  checkPair(dir, gitDir);
  restoreAccess(dir);
  git(dir, gitDir, ["reset", "-q", "--hard"]);
  git(dir, gitDir, ["clean", "-q", "-ffdx"]);
}

/**
 * The workspace's changes since its commit, new files included: `git add -A --force`, then the
 * diff. `--force` and `core.excludesFile=/dev/null`: no ignore rule a model wrote can hide a file
 * (n3).
 */
export function workspaceDiff(dir: string, gitDir: string): string {
  git(dir, gitDir, ["add", "-A", "--force"]);
  return git(dir, gitDir, [
    "diff",
    "--cached",
    "--binary",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "HEAD",
  ]);
}

/**
 * Snapshots the workspace as it is now in a new commit (`add -A --force`, then a commit that may
 * be empty), so later resets and diffs start from it: arm B's workspace after the generalist's
 * build.
 */
export function commitWorkspace(dir: string, gitDir: string, message: string): void {
  git(dir, gitDir, ["add", "-A", "--force"]);
  git(dir, gitDir, [
    ...COMMIT_FLAGS,
    "commit",
    "-q",
    "--no-verify",
    "--allow-empty",
    "-m",
    message,
  ]);
}

/** Removes the workspace (unreadable dirs in it included) and its runner git dir. */
export function removeWorkspace(dir: string, gitDir: string): void {
  checkPair(dir, gitDir);
  restoreAccess(dir);
  rmSync(dir, { recursive: true, force: true });
  rmSync(gitDir, { recursive: true, force: true });
}
