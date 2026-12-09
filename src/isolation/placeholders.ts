import { lstatSync, rmdirSync, type Stats, unlinkSync } from "node:fs";
import { posix } from "node:path";

/**
 * The paths Claude Code's sandbox leaves behind as zero-byte files and empty dirs in the home dir
 * when `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` is set: mount points for the dotfiles it masks, created
 * when missing and never removed (S1 C18, cases 1 and 3). Sibyl strips that
 * variable from every child; the net below removes what slips through anyway.
 */
export const HOME_PLACEHOLDER_PATHS: readonly string[] = [
  ".bash_profile",
  ".bashrc",
  ".profile",
  ".zshrc",
  ".bash_aliases",
  ".gitconfig",
  ".netrc",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".bunfig.toml",
  ".pip",
  ".config/pip",
  ".config/gh",
  ".config/glab-cli",
];

/**
 * The same in the run's cwd (S1 C18, cases 1 and 3). `.claude/.cc-writes`,
 * which a sandboxed run leaves even without the variable, is not here: `prepareRun`'s cleanup
 * owns it.
 */
export const CWD_PLACEHOLDER_PATHS: readonly string[] = [
  ".env",
  ".env.development",
  ".env.development.local",
  ".env.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "bunfig.toml",
  ".gitmodules",
  "node_modules/.bin",
  ".claude/agents",
  ".claude/commands",
];

/**
 * Notes which placeholder paths under each root, and which of their parent dirs, exist now. The
 * returned sweep, called once the run has ended, removes each placeholder path that did not exist
 * and now is a zero-byte regular file or an empty dir, then each parent dir that did not exist and
 * now is empty, deepest first. It uses lstat, so a symlink at one of those paths is never followed
 * or removed, and it never removes anything that existed before or holds anything. Returns
 * `removed sandbox placeholder <path>` for each removal.
 */
export function placeholderNet(
  roots: Array<{ root: string; paths: readonly string[] }>,
): () => string[] {
  const paths = dedupe(roots.flatMap(({ root, paths }) => paths.map((p) => posix.join(root, p))));
  const parents = dedupe(
    roots.flatMap(({ root, paths }) =>
      paths.flatMap((p) => {
        const parts = p.split("/").slice(0, -1);
        return parts.map((_, i) => posix.join(root, ...parts.slice(0, i + 1)));
      }),
    ),
  ).sort((a, b) => b.split("/").length - a.split("/").length);
  const existed = new Set([...paths, ...parents].filter((path) => lstatOrUndefined(path)));
  return () => {
    const warnings: string[] = [];
    const removed = (path: string) => warnings.push(`removed sandbox placeholder ${path}`);
    for (const path of paths) {
      if (existed.has(path)) continue;
      const stat = lstatOrUndefined(path);
      if (stat?.isFile() && stat.size === 0) {
        if (attempt(() => unlinkSync(path))) removed(path);
      } else if (stat?.isDirectory()) {
        if (attempt(() => rmdirSync(path))) removed(path); // only while empty
      }
    }
    for (const path of parents) {
      if (existed.has(path) || !lstatOrUndefined(path)?.isDirectory()) continue;
      if (attempt(() => rmdirSync(path))) removed(path);
    }
    return warnings;
  };
}

/** Runs `action`; false when it threw (gone, not empty, not ours to remove). */
function attempt(action: () => void): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function dedupe<T>(items: T[]): T[] {
  return [...new Set(items)];
}
