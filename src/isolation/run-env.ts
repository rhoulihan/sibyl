import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { gitToplevel } from "../core/git";
import { sibylHome } from "../core/paths";
import { CWD_PLACEHOLDER_PATHS, HOME_PLACEHOLDER_PATHS, placeholderNet } from "./placeholders";
import {
  domainsForRules,
  parseRule,
  protectedPaths,
  type SandboxStatus,
  settingsRule,
  toolsForRules,
} from "./rules";
import { detectSandbox } from "./sandbox";
import {
  absoluteProjectRule,
  claudeConfigDir,
  generateSettings,
  nestedClaudeDirs,
  projectDirs,
  projectHooks,
  protectedDenies,
  readSettingsFile,
  realPath,
  SETTINGS_FILES,
  type SettingsFile,
  userSettingsPath,
} from "./settings";

/** What one child session may do, and where it runs. */
export interface IsolationSpec {
  cwd: string;
  tools: string[];
  rules: string[];
  projectHooks: boolean;
  claudeMd: boolean;
  /** The only Phase 2 value, and the default; Phase 4 adds "auto" for dynamic workers. */
  compaction?: "off";
  /** Phase 4: other workers' owned paths. */
  extraDeny?: string[];
}

export interface IsolationContext {
  /** The Sibyl data home. */
  home: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  sandbox: () => SandboxStatus;
  extraProtectedPaths: string[];
  /** Overrides `privateTmpRoot` for run dirs. */
  tmpRoot?: string;
}

/** A prepared child: its private dir (also its `TMPDIR`), CLI args, env and tools. */
export interface IsolatedRun {
  dir: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  tools: string[];
  /**
   * Removes the run dir and what the run left behind; returns one warning per sandbox
   * placeholder removed, and one if the run dir could not be removed. Never throws: a step that
   * fails does not skip the next. Idempotent: a second call does nothing and returns no warnings.
   */
  cleanup(): string[];
}

/**
 * Removed from every child's env (S1 "Recommended mechanism", the S1 harness, S2, S1 C16, and
 * S1 C18 for `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`).
 */
export const SCRUBBED_VARS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
  "CLAUDE_CODE_TRANSCRIPT_LOCAL_GC",
  "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
  // Ruling: with it set, Claude Code's per-user temp root stays writable (S1 C9, run SM3).
  "CLAUDE_CODE_TMPDIR",
];

/**
 * Kept even when a settings `env` block set them: `--restricted` does not re-apply that block,
 * so a proxy or CA set there would otherwise be lost.
 */
export const KEPT_VARS: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "CLAUDE_CONFIG_DIR",
  "SIBYL_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/** Claude Code's per-user temp roots, which hold every session's scratchpad (S1 C9). */
const CLAUDE_TMP = /^claude(-host)?-\d+$/;

type TmpContext = Pick<IsolationContext, "env" | "homeDir" | "home">;

/**
 * The longest run dir path (`<root>/run-XXXXXX`) Sibyl makes. A run dir is the child's `TMPDIR`,
 * where the sandbox puts its bridge sockets, and a Unix socket path is limited to about 108 bytes:
 * an 85-character `TMPDIR` stopped the sandbox from starting (S1 C19).
 */
export const MAX_RUN_DIR_CHARS = 40;

/** The run dir `mkdtemp` makes from `<root>/run-`: six random characters follow. */
const RUN_DIR_SUFFIX = "/run-XXXXXX";

/**
 * Where run dirs go: `<base>/sibyl-<uid>`, `base` being a safe `TMPDIR` or `/tmp`. `avoid` are
 * dirs the base must not lie in either: a run's cwd and repository root, which it may edit. The
 * base is `/tmp` too when a `TMPDIR` base would make run dirs longer than `MAX_RUN_DIR_CHARS`.
 */
export function privateTmpRoot(ctx: TmpContext, uid = currentUid(), avoid: string[] = []): string {
  const root = posix.join(tmpBase(ctx, avoid), `sibyl-${uid}`);
  if (root.length + RUN_DIR_SUFFIX.length <= MAX_RUN_DIR_CHARS) return root;
  return posix.join("/tmp", `sibyl-${uid}`);
}

/**
 * Where long-lived job data goes (recovery chunks, diff dirs): `<base>/sibyl-data-<uid>`, beside
 * the run root and chosen the same way, except for the run-dir length rule: no child uses a
 * data dir as its `TMPDIR`. Every run is denied it unless its cwd lies inside it.
 */
export function dataRoot(env: NodeJS.ProcessEnv = process.env, uid = currentUid()): string {
  const ctx = { env, homeDir: homedir(), home: sibylHome(env) };
  return posix.join(tmpBase(ctx), `sibyl-data-${uid}`);
}

/** A fresh 0700 dir under the checked run root; `avoid` as for `privateTmpRoot`. */
export function makePrivateDir(
  prefix: string,
  ctx: IsolationContext,
  avoid: string[] = [],
): string {
  return makeDirUnder(ctx.tmpRoot ?? privateTmpRoot(ctx, undefined, avoid), prefix);
}

/** A fresh 0700 dir under the checked data root. */
export function makeDataDir(prefix: string, env: NodeJS.ProcessEnv = process.env): string {
  return makeDirUnder(dataRoot(env), prefix);
}

/** Defaults: `sibylHome(env)`, the OS home dir, and the sandbox detected once, on first use. */
export function isolationContext(
  env: NodeJS.ProcessEnv = process.env,
  extraProtectedPaths: string[] = [],
): IsolationContext {
  let sandbox: SandboxStatus | undefined;
  return {
    home: sibylHome(env),
    env,
    homeDir: homedir(),
    sandbox: () => {
      sandbox ??= detectSandbox(env);
      return sandbox;
    },
    extraProtectedPaths,
  };
}

/**
 * Prepares one isolated child: the tools, a private run dir holding the generated
 * `settings.json` (and `claude-md.txt`), the CLI args and a scrubbed env. Throws before making
 * anything when a rule is invalid, or when the run needs Bash and the sandbox is unavailable.
 */
export function prepareRun(spec: IsolationSpec, ctx: IsolationContext): IsolatedRun {
  const cwd = posix.resolve(spec.cwd);
  const rules = spec.rules.map(parseRule);
  const tools = dedupe([...spec.tools, ...toolsForRules(rules)]);
  const bash = tools.includes("Bash");
  if (bash) {
    const sandbox = ctx.sandbox();
    if (!sandbox.available) {
      const reason = sandbox.reason ?? "unknown reason";
      throw new Error(`sandbox unavailable (${reason}): Bash rules cannot run`);
    }
  }

  // Settings files are read before anything is made: an unparseable one throws (fail closed).
  const top = gitToplevel(cwd);
  const dirs = projectDirs(cwd, top);
  const user = readSettingsFile(userSettingsPath(ctx.env, ctx.homeDir));
  const projects = dirs.flatMap((dir) =>
    SETTINGS_FILES.flatMap((name) => {
      const file = readSettingsFile(posix.join(dir, ".claude", name));
      return file ? [{ dir, file }] : [];
    }),
  );
  const hooks = spec.projectHooks ? projectHooks(cwd, dirs, user) : undefined;
  // Only a run that can write needs the walk's concrete denies: read-only copies and judges
  // skip it.
  const writes = tools.some((tool) => tool === "Bash" || tool === "Edit" || tool === "Write");
  const claudeDirs = writes ? nestedClaudeDirs(dirs) : [];
  const claudeMd = spec.claudeMd ? claudeMdText(top ?? cwd, cwd, ctx) : "";
  // The CLI's Write tool, and a sandboxed Bash run, leave an empty `.claude/.cc-writes` in the
  // cwd (S1 verifier note 3, S1 C18 case 2).
  const leftovers = writes
    ? [posix.join(cwd, ".claude", ".cc-writes"), posix.join(cwd, ".claude")].filter(
        (path) => !lstatOrUndefined(path),
      )
    : [];
  // A sandbox can leave zero-byte dotfiles in the home dir and the cwd (S1 C18). They appear at
  // startup, from the scrub variable alone, whatever the tools, so every run notes which of
  // those paths exist now, and cleanup removes only what the run made.
  const sweep = placeholderNet([
    { root: ctx.homeDir, paths: HOME_PLACEHOLDER_PATHS },
    { root: cwd, paths: CWD_PLACEHOLDER_PATHS },
  ]);

  // The run dir comes before the deny list, which protects the files in it.
  const dir = makePrivateDir("run-", ctx, dirs);
  const settingsPath = posix.join(dir, "settings.json");
  const claudeMdPath = posix.join(dir, "claude-md.txt");
  try {
    const deny = dedupe([
      // In dontAsk an ask is a refusal, so ask rules are passed as deny rules.
      ...(user ? [...user.deny, ...user.ask] : []),
      ...projects.flatMap(({ dir: root, file }) =>
        [...file.deny, ...file.ask].flatMap((rule) => absoluteProjectRule(rule, root)),
      ),
      ...protectedDenies({
        homeDir: ctx.homeDir,
        sibylHome: ctx.home,
        claudeConfigDir: claudeConfigDir(ctx.env, ctx.homeDir),
        projectDirs: dirs,
        extra: ctx.extraProtectedPaths,
      }),
      ...claudeDirDenies(claudeDirs),
      ...runDirDenies(dir),
      ...dataRootDenies(cwd, ctx.env),
      ...(spec.extraDeny ?? []),
    ]);
    const settings = generateSettings({
      allow: rules.map(settingsRule),
      deny,
      hooks,
      sandbox: bash,
      domains: domainsForRules(rules),
    });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    if (claudeMd) writeFileSync(claudeMdPath, claudeMd, { mode: 0o600 });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  const envFiles = [...(user ? [user] : []), ...projects.map(({ file }) => file)];
  let cleaned = false;
  return {
    dir,
    args: [
      "--restricted",
      "--tools",
      tools.join(","),
      "--permission-mode",
      "dontAsk",
      "--strict-mcp-config",
      "--settings",
      settingsPath,
      ...(claudeMd ? ["--append-system-prompt-file", claudeMdPath] : []),
    ],
    env: childEnv(ctx.env, envFiles, dir, spec.compaction ?? "off"),
    tools,
    cleanup() {
      if (cleaned) return [];
      cleaned = true;
      const warnings: string[] = [];
      // Each step runs whatever the one before it did, and nothing here throws.
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        warnings.push(`could not remove run dir ${dir}: ${errorText(error)}`);
      }
      for (const path of leftovers) {
        try {
          rmdirSync(path); // only while empty
        } catch {
          // Not empty, not a dir, or already gone: leave it.
        }
      }
      // After `.cc-writes`, so a `.claude` the run made can go once its placeholders have.
      warnings.push(...sweep());
      return warnings;
    },
  };
}

/**
 * `ctx.env` without the scrubbed vars and without any key a user or project settings `env`
 * block set (S1 C15: those reach children by inheritance), except `KEPT_VARS`; then the
 * isolation vars, `TMPDIR` being the run dir (S1 C9).
 */
function childEnv(
  env: NodeJS.ProcessEnv,
  files: SettingsFile[],
  dir: string,
  compaction: "off",
): NodeJS.ProcessEnv {
  const fromSettings = files.flatMap((file) => file.envKeys);
  const drop = new Set([
    ...SCRUBBED_VARS,
    ...fromSettings.filter((key) => !KEPT_VARS.includes(key)),
  ]);
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !drop.has(key))),
    SIBYL_INCARNATION: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    ...(compaction === "off" ? { DISABLE_COMPACT: "1" } : {}),
    TMPDIR: dir,
  };
}

/**
 * Edit denies for the run's own `settings.json` and `claude-md.txt`, so neither the child nor a
 * concurrent run can rewrite them. Not the whole dir: it is the child's `TMPDIR`, and a write
 * deny would beat the sandbox's write access beneath it (S1 C9).
 */
function runDirDenies(dir: string): string[] {
  return dedupe([dir, realPath(dir)]).flatMap((path) => [
    `Edit(/${posix.join(path, "settings.json")})`,
    `Edit(/${posix.join(path, "claude-md.txt")})`,
  ]);
}

/**
 * A concrete Edit deny for each existing `.claude` dir in the project, by its path and its real
 * path. The sandbox masks writes for these, but not for the mid-path `**` glob in
 * `protectedDenies`, which still covers the Edit tool (S1 live probe, Task 3 review C1). A
 * `.claude` dir a build makes later is caught after the build (Task 12).
 */
function claudeDirDenies(dirs: string[]): string[] {
  return dirs.flatMap((path) => dedupe([path, realPath(path)]).map((p) => `Edit(/${p}/**)`));
}

/** Read and Edit denies for the data root, unless the cwd lies inside it. */
function dataRootDenies(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const root = dataRoot(env);
  const roots = dedupe([root, realPath(root)]);
  if (roots.some((r) => within(cwd, r) || within(realPath(cwd), r))) return [];
  return roots.flatMap((r) => {
    const tree = `/${posix.join(r, "**")}`;
    return [`Read(${tree})`, `Edit(${tree})`];
  });
}

/**
 * The project's memory files, from `top` down to `cwd`: in each dir `CLAUDE.md`,
 * `.claude/CLAUDE.md`, then `.claude/rules/*.md` sorted, each under a `# <path from top>` line.
 * Sibyl reads them outside the sandbox, so a file that resolves into a protected path (a symlink
 * a build planted) is skipped.
 */
function claudeMdText(top: string, cwd: string, ctx: IsolationContext): string {
  const guarded = protectedPaths({
    homeDir: ctx.homeDir,
    sibylHome: ctx.home,
    claudeConfigDir: claudeConfigDir(ctx.env, ctx.homeDir),
    projectDirs: [],
    extra: ctx.extraProtectedPaths,
  }).flatMap((path) => dedupe([path, realPath(path)]));
  let text = "";
  for (const dir of dirsDown(top, cwd)) {
    const rulesDir = posix.join(dir, ".claude", "rules");
    const files = [
      posix.join(dir, "CLAUDE.md"),
      posix.join(dir, ".claude", "CLAUDE.md"),
      ...markdownIn(rulesDir).map((name) => posix.join(rulesDir, name)),
    ];
    for (const file of files) {
      const content = readMemoryFile(file, guarded);
      if (content !== undefined) text += `# ${posix.relative(top, file)}\n${content}\n`;
    }
  }
  return text;
}

/** `top`, each dir below it on the way to `cwd`, and `cwd`. */
function dirsDown(top: string, cwd: string): string[] {
  const relative = posix.relative(top, realPath(cwd));
  if (relative === "") return [top];
  if (relative === ".." || relative.startsWith("../")) return dedupe([top, cwd]);
  const parts = relative.split("/");
  return [top, ...parts.map((_, i) => posix.join(top, ...parts.slice(0, i + 1)))];
}

function markdownIn(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .sort();
  } catch {
    return [];
  }
}

function readMemoryFile(file: string, guarded: string[]): string | undefined {
  try {
    const real = realpathSync(file);
    if (guarded.some((path) => within(real, path))) return undefined;
    if (!statSync(real).isFile()) return undefined;
    return readFileSync(real, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * `ctx.env.TMPDIR`, or `/tmp`, resolved. It is `/tmp` instead when it lies under Claude Code's
 * per-user temp root (a sandboxed child could write every session's scratchpad, S1 C9), or
 * inside the Sibyl home, the Claude config dir or a dir in `avoid`. Both the path and its real
 * path are checked.
 */
function tmpBase(ctx: TmpContext, avoid: string[] = []): string {
  const base = posix.resolve(ctx.env.TMPDIR || "/tmp");
  const guarded = [ctx.home, claudeConfigDir(ctx.env, ctx.homeDir), ...avoid].flatMap((dir) =>
    dedupe([posix.resolve(dir), realPath(dir)]),
  );
  const unsafe = dedupe([base, realPath(base)]).some(
    (path) =>
      path.split("/").some((segment) => CLAUDE_TMP.test(segment)) ||
      guarded.some((dir) => within(path, dir)),
  );
  return unsafe ? "/tmp" : base;
}

/**
 * Makes `root` (0700) when missing and refuses it when it is a symlink, not a dir, or another
 * user's; a root of ours that others can open is tightened. Then a fresh dir under it.
 */
function makeDirUnder(root: string, prefix: string): string {
  let stat = lstatOrUndefined(root);
  if (!stat) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    stat = lstatSync(root);
  }
  const unsafe = (why: string) => new Error(`unsafe temp root ${root}: ${why}`);
  if (stat.isSymbolicLink()) throw unsafe("a symlink");
  if (!stat.isDirectory()) throw unsafe("not a directory");
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw unsafe(`owned by uid ${stat.uid}`);
  if (stat.mode & 0o077) chmodSync(root, 0o700);
  return mkdtempSync(posix.join(root, prefix));
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function currentUid(): number {
  return process.getuid?.() ?? 0;
}

function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

function dedupe<T>(items: T[]): T[] {
  return [...new Set(items)];
}
