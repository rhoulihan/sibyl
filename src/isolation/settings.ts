import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { posix } from "node:path";
import { gitToplevel } from "../core/git";
import { CREDENTIAL_DIRS, CREDENTIAL_FILES, type LintContext, protectedPaths } from "./rules";
import type { IsolationContext } from "./run-env";

/** The parts of a Claude Code settings file a child's isolation reads. */
export interface SettingsFile {
  allow: string[];
  deny: string[];
  ask: string[];
  envKeys: string[];
  hooks: unknown;
  /** `disableAllHooks: true`: no project hook may run while this layer applies. */
  disableAllHooks: boolean;
}

/** The settings file a child runs with (`--settings`); S1 "Recommended mechanism". */
export interface GeneratedSettings {
  permissions: { allow: string[]; deny: string[] };
  autoCompactEnabled: false;
  hooks?: unknown;
  sandbox?: object;
}

/** A rule whose specifier is a path. Other rules (Bash, WebFetch) carry no path to anchor. */
const PATH_RULE = /^(Read|Edit|Write)\((.+)\)$/;
/** Both spellings, but not `$CLAUDE_PROJECT_DIRS` or any longer name. */
const PROJECT_DIR_VAR = /\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR(?!\w)/g;
/** A project dir's settings files, shared first. */
export const SETTINGS_FILES = ["settings.json", "settings.local.json"];

/**
 * A settings file's permission lists, env keys and hooks; undefined when it does not exist. It
 * fails closed: a file that is there but does not parse to an object throws
 * `invalid settings file: <path>`, since skipping it would drop its deny rules.
 */
export function readSettingsFile(path: string): SettingsFile | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed)) throw new Error(`invalid settings file: ${path}`);
  const permissions = isRecord(parsed.permissions) ? parsed.permissions : {};
  return {
    allow: strings(permissions.allow),
    deny: strings(permissions.deny),
    ask: strings(permissions.ask),
    envKeys: isRecord(parsed.env) ? Object.keys(parsed.env) : [],
    hooks: parsed.hooks,
    disableAllHooks: parsed.disableAllHooks === true,
  };
}

/** `CLAUDE_CONFIG_DIR` when set and non-empty, else `<homeDir>/.claude`. */
export function claudeConfigDir(env: NodeJS.ProcessEnv, homeDir: string): string {
  return env.CLAUDE_CONFIG_DIR
    ? posix.resolve(env.CLAUDE_CONFIG_DIR)
    : posix.join(homeDir, ".claude");
}

export function userSettingsPath(env: NodeJS.ProcessEnv, homeDir: string): string {
  return posix.join(claudeConfigDir(env, homeDir), "settings.json");
}

/**
 * The dirs whose `.claude` settings apply to a run in `cwd`: the cwd, then the repository root
 * when it is another dir. git reports the root resolved, so a cwd behind a symlink that is the
 * root itself counts once.
 */
export function projectDirs(cwd: string, top: string | null = gitToplevel(cwd)): string[] {
  if (top === null || top === cwd || top === realPath(cwd)) return [cwd];
  return [cwd, top];
}

/**
 * A project settings rule as the generated settings must hold it: a relative path (`./x`, `x`,
 * `/x`) is anchored at the project `root` that holds the settings file, since the child's cwd may
 * be another dir. A spec with no `/`, or only trailing ones (`secrets/`), matches at any depth,
 * as in gitignore, so it gives two rules and the deny never narrows. `~/…`, `//…` and non-path
 * rules are kept as they are.
 */
export function absoluteProjectRule(rule: string, root: string): string[] {
  const match = PATH_RULE.exec(rule);
  if (!match) return [rule];
  const [, tool, spec] = match;
  if (spec.startsWith("//") || spec === "~" || spec.startsWith("~/")) return [rule];
  const relative = spec.replace(/^\.?\//, "");
  const anchored = (path: string) => `${tool}(${absolute(posix.join(root, path))})`;
  const anyDepth = !spec.replace(/\/+$/, "").includes("/");
  return anyDepth ? [anchored(relative), anchored(`**/${relative}`)] : [anchored(relative)];
}

/**
 * Read and Edit denies for every protected path (S1 "Recommended mechanism", plus the rulings:
 * credentials are uneditable too, and so is any nested `.claude/settings*.json`). Deny beats
 * allow (S1 C1), so these hold even for a cwd of `$HOME` with `Edit(**)`. A path behind a
 * symlink is denied by its real path too, which a rule may also spell.
 */
export function protectedDenies(p: {
  homeDir: string;
  sibylHome: string;
  claudeConfigDir: string;
  projectDirs: string[];
  extra: string[];
}): string[] {
  const rules: string[] = [];
  /** `tool(spelling + tail)` for each pair, then the same at `path`'s real path if it differs. */
  const deny = (path: string, spelling: string, pairs: [tool: string, tail: string][]) => {
    const real = realPath(path);
    for (const [tool, tail] of pairs) {
      rules.push(`${tool}(${spelling}${tail})`);
      if (real !== path) rules.push(`${tool}(${absolute(real)}${tail})`);
    }
  };
  const both = (tail: string): [string, string][] => [
    ["Read", tail],
    ["Edit", tail],
  ];
  const inHome = (name: string) => posix.join(p.homeDir, name);
  deny(inHome(".sibyl"), "~/.sibyl", both("/**"));
  deny(inHome(".claude"), "~/.claude", both("/**"));
  deny(inHome(".claude.json"), "~/.claude.json", both(""));
  for (const dir of CREDENTIAL_DIRS) deny(inHome(dir), `~/${dir}`, both("/**"));
  for (const file of CREDENTIAL_FILES) deny(inHome(file), `~/${file}`, both(""));
  for (const dir of p.projectDirs) {
    const claude = posix.join(dir, ".claude");
    deny(claude, absolute(claude), [
      ["Read", "/settings*.json"],
      ["Edit", "/**"],
    ]);
    deny(dir, absolute(dir), [["Edit", "/**/.claude/settings*.json"]]);
  }
  const sibylHome = posix.resolve(p.sibylHome);
  if (sibylHome !== inHome(".sibyl")) deny(sibylHome, absolute(sibylHome), both("/**"));
  const configDir = posix.resolve(p.claudeConfigDir);
  if (configDir !== inHome(".claude")) deny(configDir, absolute(configDir), both("/**"));
  for (const entry of p.extra) {
    const path = posix.resolve(p.homeDir, expandHome(entry, p.homeDir));
    deny(path, absolute(path), [
      ["Read", ""],
      ["Read", "/**"],
      ["Edit", ""],
      ["Edit", "/**"],
    ]);
  }
  return dedupe(rules);
}

/** How many dirs `nestedClaudeDirs` reads before it stops and keeps what it found. */
export const MAX_WALK_DIRS = 10_000;

/** Dirs the walk never enters: no project's settings live there, and they can be huge. */
const PRUNED_DIRS = new Set([".git", "node_modules"]);

/**
 * Every `.claude` dir (or link to a dir) below the `roots`, shallowest first: breadth-first,
 * each dir read once, `.git` and `node_modules` pruned, symlinked dirs not entered, and no more
 * than `maxDirs` dirs read. The sandbox does not apply a mid-path `**` Edit deny to writes (S1
 * live probe), so each of these gets a concrete deny.
 */
export function nestedClaudeDirs(roots: string[], maxDirs = MAX_WALK_DIRS): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const queue = roots.map((root) => posix.resolve(root));
  let read = 0;
  for (let next = 0; next < queue.length && read < maxDirs; next++) {
    const dir = queue[next];
    if (seen.has(dir)) continue;
    seen.add(dir);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // missing or unreadable
    }
    read++;
    for (const entry of entries) {
      const path = posix.join(dir, entry.name);
      if (entry.name === ".claude") {
        if (entry.isDirectory() || (entry.isSymbolicLink() && isDir(path))) {
          if (!found.includes(path)) found.push(path);
        }
      } else if (entry.isDirectory() && !PRUNED_DIRS.has(entry.name)) {
        queue.push(path);
      }
    }
  }
  return found;
}

/**
 * The project hooks a run in `cwd` gets: the `hooks` of `<d>/.claude/settings.json` for each
 * project dir, the repository root first, merged per event. The CLI sets `CLAUDE_PROJECT_DIR` to
 * the child's cwd (S1 C6), so a hook from another dir gets that dir's path in its place.
 * `settings.local.json` hooks are not copied. None at all when any loaded layer (the `user`
 * settings, or either settings file of a project dir) sets `disableAllHooks`. Undefined when
 * there are none.
 */
export function projectHooks(
  cwd: string,
  dirs: string[] = projectDirs(cwd),
  user?: SettingsFile,
): Record<string, unknown[]> | undefined {
  if (user?.disableAllHooks) return undefined;
  const layers = [...dirs].reverse().map((dir) => ({
    dir,
    files: SETTINGS_FILES.map((name) => readSettingsFile(posix.join(dir, ".claude", name))),
  }));
  if (layers.some(({ files }) => files.some((file) => file?.disableAllHooks))) return undefined;
  const merged: Record<string, unknown[]> = {};
  for (const { dir, files } of layers) {
    const hooks = files[0]?.hooks; // settings.json only
    if (!isRecord(hooks)) continue;
    for (const [event, groups] of Object.entries(hooks)) {
      if (!Array.isArray(groups) || groups.length === 0) continue;
      const copied = dir === cwd ? groups : groups.map((group) => withProjectDir(group, dir));
      merged[event] = [...(merged[event] ?? []), ...copied];
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** Every `command` in `projectHooks(cwd, dirs, user)`, in order. */
export function projectHookCommands(
  cwd: string,
  dirs: string[] = projectDirs(cwd),
  user?: SettingsFile,
): string[] {
  return Object.values(projectHooks(cwd, dirs, user) ?? {}).flatMap((groups) =>
    groups.flatMap((group) =>
      hookList(group).flatMap((hook) =>
        isRecord(hook) && typeof hook.command === "string" ? [hook.command] : [],
      ),
    ),
  );
}

export function generateSettings(p: {
  allow: string[];
  deny: string[];
  hooks?: unknown;
  sandbox: boolean;
  domains: string[];
}): GeneratedSettings {
  const settings: GeneratedSettings = {
    permissions: { allow: p.allow, deny: p.deny },
    autoCompactEnabled: false,
  };
  if (p.hooks !== undefined) settings.hooks = p.hooks;
  if (p.sandbox) {
    settings.sandbox = {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: p.domains },
    };
  }
  return settings;
}

/** What `lintRules` needs to check a recipe's rules for a run in `cwd`. */
export function lintContext(cwd: string, ctx: IsolationContext, recipePath?: string): LintContext {
  const dirs = projectDirs(cwd);
  return {
    cwd,
    homeDir: ctx.homeDir,
    protectedPaths: protectedPaths({
      homeDir: ctx.homeDir,
      sibylHome: ctx.home,
      claudeConfigDir: claudeConfigDir(ctx.env, ctx.homeDir),
      projectDirs: dirs,
      extra: ctx.extraProtectedPaths,
    }),
    sandbox: ctx.sandbox(),
    hookCommands: projectHookCommands(
      cwd,
      dirs,
      readSettingsFile(userSettingsPath(ctx.env, ctx.homeDir)),
    ),
    ...(recipePath === undefined ? {} : { recipePath }),
  };
}

/** A matcher group with `$CLAUDE_PROJECT_DIR` in its commands spelled as `dir`. */
function withProjectDir(group: unknown, dir: string): unknown {
  if (!isRecord(group) || !Array.isArray(group.hooks)) return group;
  const hooks = group.hooks.map((hook: unknown) =>
    isRecord(hook) && typeof hook.command === "string"
      ? { ...hook, command: hook.command.replace(PROJECT_DIR_VAR, () => dir) }
      : hook,
  );
  return { ...group, hooks };
}

function hookList(group: unknown): unknown[] {
  return isRecord(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

/** An absolute path as a rule writes it: `//abs/path`. */
function absolute(path: string): string {
  return `/${path}`;
}

/** The real path of `path`, or of its deepest existing ancestor with the rest appended. */
export function realPath(path: string): string {
  const resolved = posix.resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = posix.dirname(resolved);
    return parent === resolved ? resolved : posix.join(realPath(parent), posix.basename(resolved));
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function expandHome(path: string, homeDir: string): string {
  if (path === "~") return homeDir;
  return path.startsWith("~/") ? posix.join(homeDir, path.slice(2)) : path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function dedupe<T>(items: T[]): T[] {
  return [...new Set(items)];
}
