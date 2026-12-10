import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { realConfigDir, realHome } from "./live-home";

// The guard every live test, live script and spike runs around its children (incident
// 2026-12-09, S1 C18): it snapshots the real home's top level and the
// repository's working trees, and fails the run on any change it was not told to expect.

/**
 * Real-home entries that other live Claude Code sessions change on their own. A change to one is
 * noted, not fatal; creating or removing one still fails. (Every changed directory is only noted
 * anyway, so the list matters for regular files.)
 */
export const GUARD_ALLOWLIST: readonly string[] = [
  ".claude",
  ".claude.json",
  ".claude.json.backup",
  ".bash_history",
  ".sibyl",
  ".lesshst",
  ".viminfo",
];

/**
 * The note that real-home directories changed (ruling Q8). The preflight fails on it right after
 * its sandbox probe, so both match on this one text.
 */
export const CHANGED_DIRS_NOTE = "note: changed directories in real HOME (contents not watched)";

/**
 * `GUARD_ALLOWLIST` plus the comma-separated top-level names in `SIBYL_GUARD_ALLOW`: the state
 * dirs of other tools that running sessions change on their own (another plugin's data dir, say).
 * A name with a `/` in it is ignored, since the guard watches only the top level.
 */
export function guardAllowlist(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.SIBYL_GUARD_ALLOW ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "" && !name.includes("/"));
  return [...new Set([...GUARD_ALLOWLIST, ...extra])];
}

/** The repository this file belongs to. */
const THIS_REPO = fileURLToPath(new URL("../..", import.meta.url));

export interface Guard {
  /**
   * Diffs against the snapshot; may be called more than once. Throws `GUARD FAILED` with every
   * failure on any created or removed real-home entry, a changed one outside `guardAllowlist()`
   * that is not a directory both times, any working-tree change, a `git status` that fails now, or
   * a project dir for a live dir in the real Claude config dir. Else returns the report:
   * `GUARD PASS …`, then a note on allowlisted changes and one on changed directories.
   *
   * A changed directory is only noted (ruling Q8): long runs see tools touch their own state
   * dirs (`~/.npm`, `~/.cache`), and the incident class, a new or changed dotfile, stays fatal. A
   * write deep inside an existing directory was never caught by a top-level snapshot.
   */
  check(): string[];
}

export interface GuardOptions {
  /** Default: the account's home dir (`realHome()`), never `$HOME`. */
  realHome?: string;
  /** Any worktree of the repository whose worktrees are watched; default this repository. */
  repo?: string;
  /** The real Claude config dir; default `realConfigDir()` as it is now. */
  realConfigDir?: string;
  /** Dirs a live run's sessions run under: no project dir for them may appear in the real one. */
  liveDirs?: string[];
}

/**
 * Snapshots the real home's top level and every worktree's status. Call before the first child.
 * Fails closed: throws when a worktree's `git status` fails, since the guard would then watch
 * nothing there. A listed worktree whose dir is gone (prunable) is skipped, and the report says so.
 */
export function startGuard(o: GuardOptions = {}): Guard {
  const home = o.realHome ?? realHome();
  const configDir = o.realConfigDir ?? realConfigDir(process.env, home);
  const repo = o.repo ?? THIS_REPO;
  const liveDirs = o.liveDirs ?? [];
  const allowlist = guardAllowlist();
  // Git reads the real home's config both times, whatever HOME a live run sets meanwhile.
  const gitEnv = { ...process.env, HOME: home };
  const listed = worktrees(repo, gitEnv);
  const trees = listed.filter((tree) => existsSync(tree));
  const missing = listed.filter((tree) => !trees.includes(tree));
  const skipped = missing.length
    ? [`skipped ${missing.length} missing worktree(s): ${missing.join(", ")}`]
    : [];
  const homeBefore = snapshotHome(home);
  const treesBefore = new Map<string, string[]>();
  for (const tree of trees) {
    try {
      treesBefore.set(tree, treeStatus(tree, gitEnv));
    } catch (error) {
      throw new Error(`guard cannot start: ${statusFailure(tree, error)}`);
    }
  }
  return {
    check() {
      const failures: string[] = [];
      const notes: string[] = [];
      const homeAfter = snapshotHome(home);
      const created = [...homeAfter.keys()].sort().filter((name) => !homeBefore.has(name));
      const removed = [...homeBefore.keys()].sort().filter((name) => !homeAfter.has(name));
      const changed = [...homeAfter.keys()]
        .sort()
        .filter((name) => homeBefore.has(name) && homeBefore.get(name) !== homeAfter.get(name));
      const typeOf = (snapshot: Map<string, string>, name: string) =>
        snapshot.get(name)?.split(" ")[0];
      // An allowlisted entry may change, but never change type (a file become a dir, say: m4).
      const allowed = changed.filter(
        (name) => allowlist.includes(name) && typeOf(homeBefore, name) === typeOf(homeAfter, name),
      );
      const isDir = (snapshot: Map<string, string>, name: string) => typeOf(snapshot, name) === "d";
      const dirs = changed.filter(
        (name) => !allowlist.includes(name) && isDir(homeBefore, name) && isDir(homeAfter, name),
      );
      const hard = changed.filter((name) => !allowed.includes(name) && !dirs.includes(name));
      if (created.length) failures.push(`created in real HOME: ${created.join(", ")}`);
      if (removed.length) failures.push(`removed from real HOME: ${removed.join(", ")}`);
      if (hard.length) failures.push(`changed in real HOME: ${hard.join(", ")}`);
      if (allowed.length) {
        notes.push(`note: changed by other live sessions (allowlisted): ${allowed.join(", ")}`);
      }
      if (dirs.length) {
        notes.push(`${CHANGED_DIRS_NOTE}: ${dirs.join(", ")}`);
      }
      for (const [tree, before] of treesBefore) {
        let after: string[];
        try {
          after = treeStatus(tree, gitEnv);
        } catch (error) {
          failures.push(statusFailure(tree, error));
          continue;
        }
        const diff = [
          ...after.filter((line) => !before.includes(line)).map((line) => `  + ${line}`),
          ...before.filter((line) => !after.includes(line)).map((line) => `  - ${line}`),
        ];
        if (diff.length) failures.push(`repo working tree changed: ${tree}\n${diff.join("\n")}`);
      }
      const leaked = projectLeaks(configDir, liveDirs);
      if (leaked.length) {
        failures.push(`project dirs in the real Claude config dir: ${leaked.join(", ")}`);
      }
      if (failures.length) {
        throw new Error(["GUARD FAILED", ...failures, ...skipped, ...notes].join("\n"));
      }
      return [
        `GUARD PASS: real HOME ${home} (${homeAfter.size} entries) and ${trees.length} worktrees ` +
          `unchanged; no project dir for ${liveDirs.length} live dirs in ${configDir}` +
          (skipped.length ? `; ${skipped[0]}` : ""),
        ...notes,
      ];
    },
  };
}

/** Each top-level entry of `home` as `name -> "type size mtimeMs"` (lstat: links not followed). */
function snapshotHome(home: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const name of readdirSync(home)) {
    try {
      const stat = lstatSync(join(home, name));
      const type = stat.isSymbolicLink()
        ? "l"
        : stat.isDirectory()
          ? "d"
          : stat.isFile()
            ? "f"
            : "o";
      entries.set(name, `${type} ${stat.size} ${stat.mtimeMs}`);
    } catch {
      // Gone between the listing and the stat: not there.
    }
  }
  return entries;
}

/** The paths of every worktree of `repo`'s repository (`git worktree list --porcelain`). */
function worktrees(repo: string, env: NodeJS.ProcessEnv): string[] {
  return git(["-C", repo, "worktree", "list", "--porcelain"], env)
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

/**
 * The controller's scratch dir at a worktree's top (ruling m8): its ledger may be written while a
 * live run is under way, and is never a run's change. Only this top-level dir is passed over.
 */
const SCRATCH_DIR = /^\.superpowers(\/|$)/;

/**
 * `git status --porcelain --ignored --untracked-files=all` without node_modules entries and the
 * controller's top-level `.superpowers/` (`SCRATCH_DIR`), read without taking the index lock
 * (`--no-optional-locks`), so the guard itself writes nothing. Throws when git fails.
 */
function treeStatus(tree: string, env: NodeJS.ProcessEnv): string[] {
  const out = git(
    [
      "--no-optional-locks",
      "-C",
      tree,
      "status",
      "--porcelain",
      "--ignored",
      "--untracked-files=all",
    ],
    env,
  );
  return out.split("\n").filter((line) => {
    if (line === "") return false;
    const path = line.slice(3).replace(/^"/, "");
    return !/(^|\/)node_modules(\/|$)/.test(path) && !SCRATCH_DIR.test(path);
  });
}

/** `git status failed in <tree>: <git's first stderr line>`. */
function statusFailure(tree: string, error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const why = typeof stderr === "string" && stderr.trim() ? stderr : String(error);
  return `git status failed in ${tree}: ${why.trim().split("\n")[0]}`;
}

/** Project dirs in `<configDir>/projects` named after a path inside one of `liveDirs`. */
function projectLeaks(configDir: string, liveDirs: string[]): string[] {
  if (liveDirs.length === 0) return [];
  const slugs = liveDirs.map((dir) => dir.replaceAll(/[^A-Za-z0-9]/g, "-"));
  let names: string[];
  try {
    names = readdirSync(join(configDir, "projects"));
  } catch {
    return [];
  }
  return names.filter((name) => slugs.some((slug) => name.startsWith(slug)));
}

function git(args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
}
