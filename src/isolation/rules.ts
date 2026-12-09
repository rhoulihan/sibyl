import { posix } from "node:path";

export interface SandboxStatus {
  available: boolean;
  reason: string | null;
}

/** `Write(x)` parses as `Edit(x)`: Edit rules cover every file-editing tool (S1 C1). */
export type RuleTool = "Bash" | "Read" | "Edit" | "WebFetch";

export interface Rule {
  raw: string;
  tool: RuleTool;
  specifier: string | null;
}

export interface LintIssue {
  rule: string;
  message: string;
}

export interface LintResult {
  rules: Rule[];
  rejected: LintIssue[];
  warnings: LintIssue[];
}

export interface LintContext {
  cwd: string;
  homeDir: string;
  /** Absolute, from `protectedPaths()`. */
  protectedPaths: string[];
  sandbox: SandboxStatus;
  /** Project hook commands a build would run (outside the sandbox). */
  hookCommands: string[];
  /** Absolute; the recipe the rules come from. */
  recipePath?: string;
}

/** Under the home dir. S1's seven, then five more (Rulings): directories first, then files. */
export const CREDENTIAL_DIRS: readonly string[] = [
  ".ssh",
  ".aws",
  ".config/gh",
  ".gnupg",
  ".kube",
  ".config/gcloud",
  ".azure",
];
export const CREDENTIAL_FILES: readonly string[] = [
  ".netrc",
  ".git-credentials",
  ".docker/config.json",
  ".npmrc",
  ".pgpass",
];

const TOOL_NAMES = ["Bash", "Read", "Edit", "Write", "WebFetch"];
const RULE = /^(Bash|Read|Edit|Write|WebFetch)(?:\((.*)\))?$/;
const GLOB = /[*?[{]/;
/** A host, or `*.` and a host of at least two labels: `domain:*` and `domain:*.com` are refused. */
const HOST = /^(?:\*\.(?=[^.]+\.))?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i;
const SCRIPT = /\.(?:sh|py|js|mjs|cjs|ts|rb|pl)$/;
/** A `.claude/settings…` path segment, in any case. */
const SETTINGS_SEGMENT = /(?:^|\/)\.claude\/settings/i;
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

const AMBIGUOUS = "ambiguous path: use ./path (working directory) or //path (absolute)";
const NETWORK = "network rules must name a domain, e.g. WebFetch(domain:example.com)";
const BACKSLASH = "backslash in path: write paths with / only";
const SETTINGS = ".claude/settings*.json";
const ANY_FILE = "any file";
const HOOK = "a project hook (outside the sandbox)";

/**
 * Files a command runs besides its own path-like words, by its command word (spec §8.2). A `*`
 * marks a placeholder: it is probed as `x` and named as written. Each is probed in the cwd and
 * in every directory above it, since a tool looks upward for its project file.
 */
const EXECUTED: [commands: string[], files: string[]][] = [
  [
    ["npm", "npx", "pnpm", "yarn", "bun", "node"],
    ["package.json", "node_modules/.bin/*"],
  ],
  [
    ["make", "gmake"],
    ["Makefile", "makefile", "GNUmakefile", "*.mk"],
  ],
  [
    ["python", "python3", "pytest", "pip", "uv", "poetry", "tox"],
    [
      "pyproject.toml",
      "setup.py",
      "setup.cfg",
      "conftest.py",
      "tests/conftest.py",
      "tox.ini",
      "pytest.ini",
    ],
  ],
  [["cargo"], ["Cargo.toml", "build.rs"]],
  [["go"], ["go.mod"]],
  [
    ["gradle", "./gradlew"],
    ["build.gradle", "build.gradle.kts", "settings.gradle", "gradlew"],
  ],
  [["mvn"], ["pom.xml"]],
  [["git"], [".git/hooks/*", ".gitattributes"]],
];

/** `T` or `T(spec)`, T one of Bash, Read, Edit, Write, WebFetch. Throws `invalid rule: <raw>`. */
export function parseRule(raw: string): Rule {
  const match = RULE.exec(raw);
  const specifier = match?.[2] ?? null;
  if (!match || specifier === "" || (specifier !== null && !balanced(specifier))) {
    throw new Error(`invalid rule: ${raw}`);
  }
  const tool = match[1] === "Write" ? "Edit" : (match[1] as RuleTool);
  return { raw, tool, specifier };
}

/** The rule as written to settings.json: `Write(x)` becomes `Edit(x)`. */
export function settingsRule(rule: Rule): string {
  return rule.specifier === null ? rule.tool : `${rule.tool}(${rule.specifier})`;
}

/** The tools the rules need, in a fixed order. Read adds none: the read tools are always given. */
export function toolsForRules(rules: Rule[]): string[] {
  const byRule: [RuleTool, string[]][] = [
    ["Bash", ["Bash"]],
    ["Edit", ["Edit", "Write"]],
    ["WebFetch", ["WebFetch"]],
  ];
  return byRule.flatMap(([tool, tools]) => (rules.some((r) => r.tool === tool) ? tools : []));
}

/** The domains the WebFetch rules name, once each: they become the sandbox's network allowlist. */
export function domainsForRules(rules: Rule[]): string[] {
  return dedupe(rules.flatMap((rule) => domainOf(rule) ?? []));
}

/**
 * Every path no rule may reach, absolute. `extra` is the config's `extraProtectedPaths`; `~/`
 * is expanded, and a relative entry is taken from the home dir.
 */
export function protectedPaths(p: {
  homeDir: string;
  sibylHome: string;
  claudeConfigDir: string;
  projectDirs: string[];
  extra: string[];
}): string[] {
  const inHome = (rel: string) => posix.join(p.homeDir, rel);
  const paths = [
    inHome(".sibyl"),
    p.sibylHome,
    inHome(".claude"),
    p.claudeConfigDir,
    inHome(".claude.json"),
    ...CREDENTIAL_DIRS.map(inHome),
    ...CREDENTIAL_FILES.map(inHome),
    ...p.projectDirs.map((dir) => posix.join(dir, ".claude")),
    ...p.extra.map((path) => expandHome(path, p.homeDir)),
  ];
  return dedupe(paths.map((path) => posix.resolve(p.homeDir, path)));
}

/** A gitignore-style glob as an anchored RegExp: `**` crosses `/`, `*` and `?` do not. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*" && (i === 0 || glob[i - 1] === "/")) {
      if (glob[i + 2] === "/") {
        source += "(?:.*/)?"; // `**/`: zero or more directories
        i += 2;
        continue;
      }
      if (i + 2 === glob.length) {
        source += ".*"; // a trailing `**`: everything below
        i += 1;
        continue;
      }
    }
    if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += c.replace(/[\\^$.+()[\]{}|]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/**
 * Checks each rule against the grammar and the protected paths (accepted rules go to `rules`,
 * failures to `rejected`), then warns where an Edit rule covers a file that something the build
 * runs executes, so the build could widen its own powers (spec §8.2; S1 adds hooks).
 */
export function lintRules(raws: string[], ctx: LintContext): LintResult {
  const rules: Rule[] = [];
  const rejected: LintIssue[] = [];
  for (const raw of raws) {
    const checked = checkRule(raw, ctx);
    if (typeof checked === "string") rejected.push({ rule: raw, message: checked });
    else rules.push(checked);
  }
  return { rules, rejected, warnings: selfWidening(rules, ctx) };
}

/** The parsed rule, or why it is rejected. */
function checkRule(raw: string, ctx: LintContext): Rule | string {
  // MCP and unknown tools cannot be represented as a Rule, so they are classified first.
  const name = raw.split("(", 1)[0];
  if (name.startsWith("mcp__")) return "MCP rules are not supported (spec §3)";
  if (!TOOL_NAMES.includes(name) && /^\w+$/.test(name)) {
    return `unsupported tool ${name}: rules may use ${TOOL_NAMES.join(", ")}`;
  }
  let rule: Rule;
  try {
    rule = parseRule(raw);
  } catch (error) {
    return (error as Error).message;
  }
  if (rule.tool === "WebFetch") return domainOf(rule) === null ? NETWORK : rule;
  if (rule.tool === "Bash") {
    const reached = bashReach(rule.specifier, ctx);
    if (reached) return `reaches protected path ${reached}`;
    if (!ctx.sandbox.available) {
      const reason = ctx.sandbox.reason ?? "unknown reason";
      return `sandbox unavailable (${reason}): rules may not include Bash`;
    }
    return rule;
  }
  // Read and Edit (Write). A bare one allows the whole tool, not just the working directory.
  const spec = rule.specifier;
  if (spec === null) return `${raw} needs a path; use ${raw}(**) for the working directory`;
  if (spec.includes("\\")) return BACKSLASH;
  if (spec.startsWith("/") && !spec.startsWith("//")) return AMBIGUOUS;
  const reached = pathReach(spec, ctx) ?? (SETTINGS_SEGMENT.test(spec) ? SETTINGS : undefined);
  return reached ? `reaches protected path ${reached}` : rule;
}

function domainOf(rule: Rule): string | null {
  if (rule.tool !== "WebFetch" || !rule.specifier?.startsWith("domain:")) return null;
  const host = rule.specifier.slice("domain:".length);
  return HOST.test(host) ? host : null;
}

/**
 * The first protected path a Read or Edit rule reaches. Its literal prefix (up to the first
 * glob character) reaches a path it lies inside, and also, outside the cwd, a path it is an
 * ancestor of. The cwd's own protected paths are left to the generated deny rules, which beat
 * allow rules (S1 C1 step 5), so `Edit(**)` passes. The comparison ignores case (`~/.SSH`
 * reaches `~/.ssh` on a case-insensitive file system); the cwd exemption does not, so case only
 * ever adds rejections.
 */
function pathReach(spec: string, ctx: LintContext): string | undefined {
  const glob = absoluteGlob(spec, ctx).toLowerCase();
  const cut = glob.search(GLOB);
  const literal = cut < 0 ? glob : glob.slice(0, cut);
  // A literal that ends inside a name (`~/.ss*`) reaches every path that starts with it.
  const partial = cut >= 0 && !literal.endsWith("/");
  const prefix = partial ? literal : posix.resolve(literal);
  const below = partial ? prefix : withSlash(prefix);
  return ctx.protectedPaths.find((p) => {
    const lower = p.toLowerCase();
    return within(prefix, lower) || (lower.startsWith(below) && !within(p, ctx.cwd));
  });
}

/**
 * The protected path a Bash rule names. The command is normalized first: quotes and backslashes
 * removed, `~`, `$HOME` and `${HOME}` expanded, `//` and `/./` collapsed, and relative path-like
 * words resolved against the cwd. The comparison ignores case, and the longest match wins, so
 * `$HOME/.claude.json` names `.claude.json`, not `.claude`.
 *
 * This is advisory: a command can always spell a path in a way no lint can follow
 * (`cd ~ && cat .ssh/id_rsa`). The sandbox and the generated Read/Edit denies are the
 * enforcement.
 */
function bashReach(spec: string | null, ctx: LintContext): string | undefined {
  if (spec === null) return undefined;
  const text = normalizeCommand(spec, ctx).toLowerCase();
  let reached: string | undefined;
  for (const p of ctx.protectedPaths) {
    if (text.includes(p.toLowerCase()) && p.length > (reached?.length ?? 0)) reached = p;
  }
  return reached ?? (text.includes(".claude/settings") ? SETTINGS : undefined);
}

/** A shell command with every path spelled absolute, as far as the text alone shows. */
function normalizeCommand(command: string, ctx: LintContext): string {
  return command
    .replace(/["'\\]/g, "")
    .replace(/\$\{HOME\}|\$HOME\b|(?<![\w.~-])~(?=\/|\s|$)/g, () => ctx.homeDir)
    .split(/\s+/)
    .map((word) => {
      if (word.startsWith("/")) return posix.normalize(word);
      if (word.includes("/") && !word.startsWith("-")) return posix.resolve(ctx.cwd, word);
      return word.replace(/\/\/+/g, "/").replace(/\/\.(?=\/|$)/g, "");
    })
    .join(" ");
}

/** A path the build runs, absolute, and how a warning names it. */
interface Probe {
  path: string;
  name: string;
  /** For a placeholder (`*.mk`): its pattern, absolute and as written, for Edit rules' own paths. */
  pattern?: { absolute: RegExp; relative: RegExp };
}

interface Runner {
  name: string;
  files: Probe[] | "any";
}

/**
 * One warning per (Edit rule, runner) pair where the rule covers a file the runner executes,
 * naming the first such file. Paths are compared absolute, so a sub-directory build still sees
 * an Edit rule that reaches a hook script in the repository root. Every doubt warns.
 */
function selfWidening(rules: Rule[], ctx: LintContext): LintIssue[] {
  const runners: Runner[] = rules
    .filter((rule) => rule.tool === "Bash")
    .map((rule) => ({
      name: rule.raw,
      files:
        rule.specifier === null ? "any" : commandFiles(rule.specifier.replace(/:\*$/, ""), ctx),
    }));
  if (ctx.hookCommands.length > 0) {
    const files = ctx.hookCommands.map((command) => commandFiles(command, ctx));
    runners.push({
      name: HOOK,
      files: files.includes("any") ? "any" : files.flatMap((f) => (f === "any" ? [] : f)),
    });
  }
  if (ctx.recipePath) runners.push({ name: "this recipe", files: [probe(ctx.recipePath, ctx)] });

  const warnings: LintIssue[] = [];
  for (const edit of rules.filter((rule) => rule.tool === "Edit")) {
    // Lint rejects a bare Edit; `**` is the safe reading of one that was never linted.
    const spec = edit.specifier ?? "**";
    const glob = globToRegExp(editGlob(spec, ctx));
    // The rule's own path, for the placeholder patterns: `Edit(rules.mk)` changes a `*.mk`.
    const own = absoluteGlob(spec, ctx);
    const hits = (f: Probe) =>
      covers(glob, f.path) ||
      (f.pattern !== undefined &&
        (f.pattern.absolute.test(own) || f.pattern.relative.test(posix.basename(own))));
    // globToRegExp reads `[` and `{` literally, so such a rule is assumed to cover what runs.
    const unchecked = /[[{]/.test(spec);
    for (const runner of runners) {
      const file = runner.files === "any" || unchecked ? ANY_FILE : runner.files.find(hits)?.name;
      if (file) {
        const message = `${edit.raw} can change ${file}, which ${runner.name} runs: the build could widen its own powers`;
        warnings.push({ rule: edit.raw, message });
      }
    }
  }
  return warnings;
}

/**
 * The files a command runs: the table's files for its command word (the first word that is not
 * `env` or `VAR=value`), in the cwd and every directory above it, then its own path-like words.
 * A wildcard in the command word could be any command, so it runs any file.
 */
function commandFiles(command: string, ctx: LintContext): Probe[] | "any" {
  const words = commandWords(command);
  const word = words.find((w) => w !== "env" && !ASSIGNMENT.test(w));
  if (word !== undefined && GLOB.test(word)) return "any";
  const known = EXECUTED.find(([commands]) => word !== undefined && commands.includes(word));
  return [
    ...ancestors(ctx.cwd).flatMap((dir) => (known?.[1] ?? []).map((e) => tableProbe(dir, e, ctx))),
    ...words.filter(isPathLike).map((w) => probe(w, ctx)),
  ];
}

/** A table entry in `dir`. A placeholder is probed as `x`, named and matched as its pattern. */
function tableProbe(dir: string, entry: string, ctx: LintContext): Probe {
  const path = posix.join(dir, entry.replace("*", "x"));
  if (!entry.includes("*")) return { path, name: nameOf(path, ctx) };
  const pattern = posix.join(dir, entry);
  return {
    path,
    name: nameOf(pattern, ctx),
    pattern: { absolute: globToRegExp(pattern), relative: globToRegExp(entry) },
  };
}

/** A command's words, with quotes removed and a leading `$CLAUDE_PROJECT_DIR/` dropped. */
function commandWords(command: string): string[] {
  return command
    .replace(/["']/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replace(/^\$\{?CLAUDE_PROJECT_DIR\}?\//, ""));
}

function isPathLike(word: string): boolean {
  return word.includes("/") || SCRIPT.test(word);
}

/** A word or path as a probe. */
function probe(word: string, ctx: LintContext): Probe {
  const path = posix.resolve(ctx.cwd, expandHome(word, ctx.homeDir));
  return { path, name: nameOf(path, ctx) };
}

/** How a warning names a path: relative to the cwd when it lies inside it, else absolute. */
function nameOf(path: string, ctx: LintContext): string {
  return path !== ctx.cwd && within(path, ctx.cwd) ? posix.relative(ctx.cwd, path) : path;
}

/**
 * An Edit rule's absolute glob. A bare file name matches at any depth, as in gitignore (so
 * `Edit(build.sh)` covers `scripts/build.sh`).
 */
function editGlob(spec: string, ctx: LintContext): string {
  const bareName = !spec.includes("/") && ![".", "..", "~"].includes(spec);
  return absoluteGlob(bareName ? `**/${spec}` : spec, ctx);
}

/** A rule's path, absolute: `//x` → `/x`, `~/x` → home, `x` or `./x` → cwd. */
function absoluteGlob(spec: string, ctx: LintContext): string {
  const [base, rest] = spec.startsWith("//")
    ? ["/", spec.slice(2)]
    : spec === "~" || spec.startsWith("~/")
      ? [ctx.homeDir, spec.slice(2)]
      : [ctx.cwd, spec];
  const cut = rest.search(GLOB);
  if (cut < 0) return posix.resolve(base, rest);
  // Normalize the directories before the first glob character (`../x/**`); keep the rest as is.
  const dirEnd = rest.lastIndexOf("/", cut) + 1;
  return withSlash(posix.resolve(base, rest.slice(0, dirEnd))) + rest.slice(dirEnd);
}

/** Whether `glob` matches `path` or a directory above it: a rule on a directory covers its files. */
function covers(glob: RegExp, path: string): boolean {
  return ancestors(path).some((p) => glob.test(p));
}

/** `path`, then each directory above it, up to the root. */
function ancestors(path: string): string[] {
  const paths: string[] = [];
  for (let p = path; ; p = posix.dirname(p)) {
    paths.push(p);
    if (p === posix.dirname(p)) return paths;
  }
}

function expandHome(path: string, homeDir: string): string {
  if (path === "~") return homeDir;
  return path.startsWith("~/") ? posix.join(homeDir, path.slice(2)) : path;
}

function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(withSlash(dir));
}

function withSlash(path: string): string {
  return path.endsWith("/") ? path : `${path}/`;
}

function balanced(text: string): boolean {
  let depth = 0;
  for (const c of text) {
    if (c === "(") depth++;
    else if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

function dedupe<T>(items: T[]): T[] {
  return [...new Set(items)];
}
