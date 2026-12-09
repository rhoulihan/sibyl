import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CWD_PLACEHOLDER_PATHS, HOME_PLACEHOLDER_PATHS } from "../../src/isolation/placeholders";
import { CREDENTIAL_DIRS, CREDENTIAL_FILES } from "../../src/isolation/rules";
import {
  dataRoot,
  type IsolatedRun,
  type IsolationContext,
  type IsolationSpec,
  isolationContext,
  KEPT_VARS,
  MAX_RUN_DIR_CHARS,
  makeDataDir,
  makePrivateDir,
  prepareRun,
  privateTmpRoot,
  SCRUBBED_VARS,
} from "../../src/isolation/run-env";
import { lintContext } from "../../src/isolation/settings";
import { READ_TOOLS } from "../../src/runtime/types";
import { initRepo } from "../helpers/git-repo";

const USER_SETTINGS = {
  permissions: {
    allow: ["Bash(touch:*)"],
    deny: ["Read(~/secret/**)"],
    ask: ["Bash(git push --force:*)"],
  },
  env: { USER_ENV_CANARY: "x", PATH: "/evil" },
};
const PROJECT_SETTINGS = {
  permissions: { allow: ["Bash(touch leak-*)"], deny: ["Read(./private/**)"] },
  hooks: { SessionStart: [{ hooks: [{ type: "command", command: "touch hook-fired" }] }] },
};
const LOCAL_SETTINGS = {
  permissions: { allow: ["Bash(touch local-*)"], ask: ["Read(.env)"] },
};
const AVAILABLE = { available: true, reason: null };
const SANDBOX = {
  enabled: true,
  failIfUnavailable: true,
  allowUnsandboxedCommands: false,
  autoAllowBashIfSandboxed: false,
  network: { allowedDomains: ["example.com"] },
};

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/**
 * A TMPDIR short enough (`/tmp/sr-XXXXXX`) that run dirs stay under it: under a longer one they
 * move to the shared `/tmp/sibyl-<uid>` (MAX_RUN_DIR_CHARS).
 */
const shortTmp = () => mkdtempSync("/tmp/sr-");

const hook = (command: string) => ({ hooks: [{ type: "command", command }] });
const mode = (path: string) => statSync(path).mode & 0o777;
/** A rule's absolute form: `//` and the absolute path. */
const abs = (path: string) => `/${path}`;

describe("prepareRun", () => {
  let tmp: string;
  let homeDir: string;
  let sibyl: string;
  let base: string;
  let repo: string;
  let runs: IsolatedRun[];

  beforeEach(() => {
    // realpath: git reports resolved paths, and some temp dirs sit behind a symlink.
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-run-")));
    homeDir = join(tmp, "home");
    sibyl = join(tmp, "sibyl");
    base = shortTmp();
    repo = join(tmp, "repo");
    for (const dir of [homeDir, sibyl, repo]) mkdirSync(dir);
    initRepo(repo);
    writeJson(join(homeDir, ".claude/settings.json"), USER_SETTINGS);
    writeJson(join(repo, ".claude/settings.json"), PROJECT_SETTINGS);
    writeJson(join(repo, ".claude/settings.local.json"), LOCAL_SETTINGS);
    runs = [];
  });

  afterEach(() => {
    for (const run of runs) run.cleanup();
    for (const dir of [tmp, base]) rmSync(dir, { recursive: true, force: true });
  });

  function context(over: Partial<IsolationContext> = {}): IsolationContext {
    return {
      home: sibyl,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: homeDir,
        SIBYL_HOME: sibyl,
        CLAUDE_CONFIG_DIR: join(homeDir, ".claude"),
        TMPDIR: base,
      },
      homeDir,
      sandbox: () => AVAILABLE,
      extraProtectedPaths: [],
      ...over,
    };
  }

  function run(spec: Partial<IsolationSpec> = {}, ctx = context()): IsolatedRun {
    const result = prepareRun(
      { cwd: repo, tools: [...READ_TOOLS], rules: [], projectHooks: true, claudeMd: true, ...spec },
      ctx,
    );
    runs.push(result);
    return result;
  }

  // biome-ignore lint/suspicious/noExplicitAny: the generated file is checked field by field.
  const settingsOf = (r: IsolatedRun): any =>
    JSON.parse(readFileSync(join(r.dir, "settings.json"), "utf8"));
  const claudeMdOf = (r: IsolatedRun) => readFileSync(join(r.dir, "claude-md.txt"), "utf8");

  /** S1's fixed protected rules, with the ruling's Edit on credentials, for these project dirs. */
  const fixedDenies = (dirs: string[]) => [
    "Read(~/.sibyl/**)",
    "Edit(~/.sibyl/**)",
    "Read(~/.claude/**)",
    "Edit(~/.claude/**)",
    "Read(~/.claude.json)",
    "Edit(~/.claude.json)",
    ...CREDENTIAL_DIRS.flatMap((c) => [`Read(~/${c}/**)`, `Edit(~/${c}/**)`]),
    ...CREDENTIAL_FILES.flatMap((f) => [`Read(~/${f})`, `Edit(~/${f})`]),
    ...dirs.flatMap((d) => [
      `Read(${abs(d)}/.claude/settings*.json)`,
      `Edit(${abs(d)}/.claude/**)`,
      `Edit(${abs(d)}/**/.claude/settings*.json)`,
    ]),
  ];

  it("allows only the given rules and denies the user's, the projects' and the protected paths", () => {
    const r = run({ rules: ["Bash(./probe.sh)", "WebFetch(domain:example.com)"] });
    const settings = settingsOf(r);
    // The leak guard: no user, project or local allow rule.
    expect(settings.permissions.allow).toEqual([
      "Bash(./probe.sh)",
      "WebFetch(domain:example.com)",
    ]);
    const deny: string[] = settings.permissions.deny;
    expect(deny).toEqual(
      expect.arrayContaining([
        "Read(~/secret/**)",
        "Bash(git push --force:*)",
        `Read(${abs(repo)}/private/**)`,
        `Read(${abs(repo)}/.env)`,
        `Read(${abs(repo)}/**/.env)`,
        ...fixedDenies([repo]),
        `Read(${abs(sibyl)}/**)`,
        `Edit(${abs(sibyl)}/**)`,
      ]),
    );
    expect(new Set(deny).size).toBe(deny.length);
    expect(settings.hooks).toEqual(PROJECT_SETTINGS.hooks);
    expect(settings.sandbox).toEqual(SANDBOX);
    expect(settings.autoCompactEnabled).toBe(false);
    expect(r.tools).toEqual(["Read", "Grep", "Glob", "Bash", "WebFetch"]);
  });

  it("writes no hooks when projectHooks is off, and no sandbox without Bash", () => {
    const settings = settingsOf(run({ projectHooks: false, rules: ["Edit(notes/**)"] }));
    expect(settings).not.toHaveProperty("hooks");
    expect(settings).not.toHaveProperty("sandbox");
    expect(settings.permissions.allow).toEqual(["Edit(notes/**)"]);
  });

  it("writes Write rules as Edit and adds the tools the rules need", () => {
    const r = run({ rules: ["Write(notes/**)"] });
    expect(settingsOf(r).permissions.allow).toEqual(["Edit(notes/**)"]);
    expect(r.tools).toEqual(["Read", "Grep", "Glob", "Edit", "Write"]);
  });

  it("appends extraDeny and denies the extra protected paths", () => {
    const ctx = context({ extraProtectedPaths: ["/vault"] });
    const deny = settingsOf(run({ extraDeny: ["Edit(//work/owned/**)"] }, ctx)).permissions.deny;
    expect(deny).toEqual(
      expect.arrayContaining([
        "Edit(//work/owned/**)",
        "Read(//vault)",
        "Read(//vault/**)",
        "Edit(//vault)",
        "Edit(//vault/**)",
      ]),
    );
  });

  it("passes the pinned args, ending in the CLAUDE.md file when there is one", () => {
    write(join(repo, "CLAUDE.md"), "A");
    const r = run({ rules: ["Bash(./probe.sh)"] });
    expect(r.args).toEqual([
      "--restricted",
      "--tools",
      "Read,Grep,Glob,Bash",
      "--permission-mode",
      "dontAsk",
      "--strict-mcp-config",
      "--settings",
      join(r.dir, "settings.json"),
      "--append-system-prompt-file",
      join(r.dir, "claude-md.txt"),
    ]);
  });

  it("collects CLAUDE.md files from the repository root down to the cwd", () => {
    write(join(repo, "CLAUDE.md"), "A");
    write(join(repo, ".claude/rules/b.md"), "B");
    write(join(repo, "sub/CLAUDE.md"), "C");
    const r = run({ cwd: join(repo, "sub") });
    expect(claudeMdOf(r)).toBe("# CLAUDE.md\nA\n# .claude/rules/b.md\nB\n# sub/CLAUDE.md\nC\n");
  });

  it("orders each dir's files: CLAUDE.md, .claude/CLAUDE.md, then the rules sorted", () => {
    write(join(repo, ".claude/rules/z.md"), "Z");
    write(join(repo, ".claude/rules/a.md"), "R");
    write(join(repo, ".claude/rules/notes.txt"), "not a rule");
    write(join(repo, ".claude/CLAUDE.md"), "D");
    write(join(repo, "CLAUDE.md"), "A");
    expect(claudeMdOf(run())).toBe(
      "# CLAUDE.md\nA\n# .claude/CLAUDE.md\nD\n# .claude/rules/a.md\nR\n# .claude/rules/z.md\nZ\n",
    );
  });

  it("passes no CLAUDE.md flag when there are no files or claudeMd is off", () => {
    const none = run();
    expect(none.args).not.toContain("--append-system-prompt-file");
    expect(existsSync(join(none.dir, "claude-md.txt"))).toBe(false);
    write(join(repo, "CLAUDE.md"), "A");
    const off = run({ claudeMd: false });
    expect(off.args).not.toContain("--append-system-prompt-file");
    expect(existsSync(join(off.dir, "claude-md.txt"))).toBe(false);
  });

  it("skips a CLAUDE.md that links into a protected path", () => {
    write(join(homeDir, ".ssh/id_rsa"), "PRIVATE KEY");
    symlinkSync(join(homeDir, ".ssh/id_rsa"), join(repo, "CLAUDE.md"));
    write(join(repo, ".claude/CLAUDE.md"), "kept");
    expect(claudeMdOf(run())).toBe("# .claude/CLAUDE.md\nkept\n");
  });

  it("scrubs the child env and sets the isolation variables", () => {
    const ctx = context();
    for (const name of SCRUBBED_VARS) ctx.env[name] = "x";
    ctx.env.USER_ENV_CANARY = "x";
    const r = run({}, ctx);
    for (const name of SCRUBBED_VARS) expect(Object.hasOwn(r.env, name), name).toBe(false);
    expect(Object.hasOwn(r.env, "USER_ENV_CANARY")).toBe(false);
    expect(r.env.PATH).toBe("/usr/bin:/bin");
    expect(r.env.HOME).toBe(homeDir);
    expect(r.env.SIBYL_INCARNATION).toBe("1");
    expect(r.env.DISABLE_COMPACT).toBe("1");
    expect(r.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(r.env.TMPDIR).toBe(r.dir);
    expect(ctx.env.USER_ENV_CANARY).toBe("x");
    expect(ctx.env.TMPDIR).toBe(base);
  });

  it("keeps proxy and CA variables a settings env block set, and drops the projects' other keys", () => {
    writeJson(join(homeDir, ".claude/settings.json"), {
      ...USER_SETTINGS,
      env: { ...USER_SETTINGS.env, HTTPS_PROXY: "http://proxy:3128" },
    });
    writeJson(join(repo, ".claude/settings.local.json"), {
      ...LOCAL_SETTINGS,
      env: { PROJECT_TOKEN: "t", NODE_EXTRA_CA_CERTS: "/ca.pem" },
    });
    const ctx = context();
    Object.assign(ctx.env, {
      HTTPS_PROXY: "http://proxy:3128",
      PROJECT_TOKEN: "t",
      NODE_EXTRA_CA_CERTS: "/ca.pem",
    });
    const r = run({}, ctx);
    expect(r.env.HTTPS_PROXY).toBe("http://proxy:3128");
    expect(r.env.NODE_EXTRA_CA_CERTS).toBe("/ca.pem");
    expect(Object.hasOwn(r.env, "PROJECT_TOKEN")).toBe(false);
    expect(KEPT_VARS).toContain("HTTPS_PROXY");
  });

  it("makes the run dir private, under the private temp root", () => {
    const ctx = context();
    const r = run({}, ctx);
    expect(mode(r.dir)).toBe(0o700);
    expect(dirname(r.dir)).toBe(privateTmpRoot(ctx));
    expect(privateTmpRoot(ctx)).toBe(join(base, `sibyl-${process.getuid?.()}`));
    expect(mode(privateTmpRoot(ctx))).toBe(0o700);
    expect(mode(join(r.dir, "settings.json"))).toBe(0o600);
  });

  it("refuses Bash when the sandbox is unavailable, and runs read-only copies without it", () => {
    const ctx = context({ sandbox: () => ({ available: false, reason: "socat not installed" }) });
    expect(() => run({ rules: ["Bash(./probe.sh)"] }, ctx)).toThrow(
      "sandbox unavailable (socat not installed): Bash rules cannot run",
    );
    expect(() => run({ tools: ["Read", "Bash"] }, ctx)).toThrow("sandbox unavailable");
    expect(existsSync(privateTmpRoot(ctx))).toBe(false);
    const copy = run({ tools: [...READ_TOOLS] }, ctx);
    expect(settingsOf(copy)).not.toHaveProperty("sandbox");
  });

  it("throws on an invalid rule before making a run dir", () => {
    expect(() => run({ rules: ["Bash("] })).toThrow("invalid rule: Bash(");
    expect(existsSync(privateTmpRoot(context()))).toBe(false);
  });

  it("cleanup removes the run dir, and an empty .cc-writes the run created", () => {
    const r = run({ rules: ["Edit(notes/**)"] });
    mkdirSync(join(repo, ".claude/.cc-writes"));
    r.cleanup();
    expect(existsSync(r.dir)).toBe(false);
    expect(existsSync(join(repo, ".claude/.cc-writes"))).toBe(false);
    expect(existsSync(join(repo, ".claude/settings.json"))).toBe(true);
    expect(() => r.cleanup()).not.toThrow();
  });

  it("cleanup keeps a .cc-writes that existed before the run, or any in a read-only run", () => {
    mkdirSync(join(repo, ".claude/.cc-writes"));
    run({ rules: ["Edit(notes/**)"] }).cleanup();
    expect(existsSync(join(repo, ".claude/.cc-writes"))).toBe(true);
    rmSync(join(repo, ".claude/.cc-writes"), { recursive: true });
    const readOnly = run();
    mkdirSync(join(repo, ".claude/.cc-writes"));
    readOnly.cleanup();
    expect(existsSync(join(repo, ".claude/.cc-writes"))).toBe(true);
  });

  it("cleanup removes an empty .cc-writes, and the .claude, a Bash-only run made (S1 C18 case 2)", () => {
    // A sandboxed Bash run leaves it too, without the scrub variable.
    const cwd = join(tmp, "plain");
    mkdirSync(cwd);
    const r = run({ cwd, rules: ["Bash(./probe.sh)"] });
    mkdirSync(join(cwd, ".claude/.cc-writes"), { recursive: true });
    // Removed quietly: it is not one of the scrub's placeholders.
    expect(r.cleanup()).toEqual([]);
    expect(existsSync(join(cwd, ".claude"))).toBe(false);
    const kept = run({ cwd, rules: ["Bash(./probe.sh)"] });
    write(join(cwd, ".claude/.cc-writes/kept"), "");
    kept.cleanup();
    expect(existsSync(join(cwd, ".claude/.cc-writes/kept"))).toBe(true);
  });

  it("cleanup treats a Write tool like Edit", () => {
    const r = run({ tools: [...READ_TOOLS, "Write"] });
    mkdirSync(join(repo, ".claude/.cc-writes"));
    r.cleanup();
    expect(existsSync(join(repo, ".claude/.cc-writes"))).toBe(false);
  });

  it("cleanup removes a .claude dir the run created, but only while it is empty", () => {
    const cwd = join(tmp, "plain");
    mkdirSync(cwd);
    const first = run({ cwd, rules: ["Edit(**)"] });
    mkdirSync(join(cwd, ".claude/.cc-writes"), { recursive: true });
    first.cleanup();
    expect(existsSync(join(cwd, ".claude"))).toBe(false);
    const second = run({ cwd, rules: ["Edit(**)"] });
    write(join(cwd, ".claude/.cc-writes/kept"), "");
    second.cleanup();
    expect(existsSync(join(cwd, ".claude/.cc-writes/kept"))).toBe(true);
  });

  describe("the sandbox placeholder net (S1 C18)", () => {
    const BASH = { rules: ["Bash(./probe.sh)"] };
    const empty = (path: string) => write(path, "");
    const removed = (path: string) => `removed sandbox placeholder ${path}`;

    it("lists exactly the incident's placeholders for the home dir and the cwd", () => {
      expect(HOME_PLACEHOLDER_PATHS).toEqual([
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
      ]);
      expect(CWD_PLACEHOLDER_PATHS).toEqual([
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
      ]);
    });

    it("removes a new zero-byte placeholder in the home dir and the cwd, with a warning each", () => {
      const r = run(BASH);
      empty(join(homeDir, ".bash_profile"));
      empty(join(repo, ".env.local"));
      expect(r.cleanup()).toEqual([
        removed(join(homeDir, ".bash_profile")),
        removed(join(repo, ".env.local")),
      ]);
      expect(existsSync(join(homeDir, ".bash_profile"))).toBe(false);
      expect(existsSync(join(repo, ".env.local"))).toBe(false);
      expect(r.cleanup()).toEqual([]);
    });

    it("keeps a zero-byte file with a placeholder name that existed before the run", () => {
      empty(join(homeDir, ".bashrc"));
      empty(join(repo, "package.json"));
      expect(run(BASH).cleanup()).toEqual([]);
      expect(existsSync(join(homeDir, ".bashrc"))).toBe(true);
      expect(existsSync(join(repo, "package.json"))).toBe(true);
    });

    it("keeps a new placeholder file that is not empty", () => {
      const r = run(BASH);
      write(join(homeDir, ".gitconfig"), "[user]\n");
      write(join(repo, ".gitmodules"), "x");
      expect(r.cleanup()).toEqual([]);
      expect(readFileSync(join(homeDir, ".gitconfig"), "utf8")).toBe("[user]\n");
      expect(readFileSync(join(repo, ".gitmodules"), "utf8")).toBe("x");
    });

    it("keeps a new symlink at a placeholder path and does not follow it", () => {
      const file = join(tmp, "empty-file");
      const dir = join(tmp, "empty-dir");
      empty(file);
      mkdirSync(dir);
      const r = run(BASH);
      symlinkSync(file, join(homeDir, ".profile"));
      symlinkSync(dir, join(homeDir, ".pip"));
      symlinkSync(file, join(repo, ".env"));
      expect(r.cleanup()).toEqual([]);
      for (const link of [join(homeDir, ".profile"), join(homeDir, ".pip"), join(repo, ".env")]) {
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
      }
      expect(existsSync(file)).toBe(true);
      expect(existsSync(dir)).toBe(true);
    });

    it("removes a new empty placeholder dir and the new parent it leaves empty, never an old parent", () => {
      mkdirSync(join(homeDir, ".config"));
      const r = run(BASH);
      mkdirSync(join(homeDir, ".config/gh"));
      mkdirSync(join(homeDir, ".pip"));
      mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
      expect(r.cleanup()).toEqual([
        removed(join(homeDir, ".pip")),
        removed(join(homeDir, ".config/gh")),
        removed(join(repo, "node_modules/.bin")),
        removed(join(repo, "node_modules")),
      ]);
      expect(existsSync(join(homeDir, ".config"))).toBe(true);
      expect(existsSync(join(homeDir, ".pip"))).toBe(false);
      expect(existsSync(join(repo, "node_modules"))).toBe(false);
    });

    it("keeps a new placeholder dir that is not empty, and its parent", () => {
      const r = run(BASH);
      write(join(repo, "node_modules/.bin/tool"), "x");
      mkdirSync(join(homeDir, ".config/pip"), { recursive: true });
      write(join(homeDir, ".config/other"), "x");
      expect(r.cleanup()).toEqual([removed(join(homeDir, ".config/pip"))]);
      expect(existsSync(join(repo, "node_modules/.bin/tool"))).toBe(true);
      expect(existsSync(join(homeDir, ".config/other"))).toBe(true);
    });

    it("removes .claude/agents and .claude/commands and the .claude the run made, after .cc-writes", () => {
      const cwd = join(tmp, "plain");
      mkdirSync(cwd);
      const r = run({ cwd, tools: ["Write"] });
      for (const name of ["agents", "commands", ".cc-writes"]) {
        mkdirSync(join(cwd, ".claude", name), { recursive: true });
      }
      expect(r.cleanup()).toEqual([
        removed(join(cwd, ".claude/agents")),
        removed(join(cwd, ".claude/commands")),
        removed(join(cwd, ".claude")),
      ]);
      expect(existsSync(join(cwd, ".claude"))).toBe(false);
    });

    it("gives one warning per path when the cwd is the home dir", () => {
      const r = run({ cwd: homeDir, ...BASH });
      empty(join(homeDir, ".npmrc"));
      expect(r.cleanup()).toEqual([removed(join(homeDir, ".npmrc"))]);
    });

    it("covers every run: Edit or Write, and read-only runs too, since the placeholders appear at startup", () => {
      const edit = run({ rules: ["Edit(notes/**)"] });
      empty(join(repo, "yarn.lock"));
      expect(edit.cleanup()).toEqual([removed(join(repo, "yarn.lock"))]);
      for (const spec of [{}, { tools: [] }, { rules: ["WebFetch(domain:example.com)"] }]) {
        const readOnly = run(spec);
        empty(join(homeDir, ".bash_profile"));
        empty(join(repo, ".env"));
        expect(readOnly.cleanup()).toEqual([
          removed(join(homeDir, ".bash_profile")),
          removed(join(repo, ".env")),
        ]);
        expect(existsSync(join(homeDir, ".bash_profile"))).toBe(false);
        expect(existsSync(join(repo, ".env"))).toBe(false);
      }
    });

    it.skipIf(process.getuid?.() === 0)(
      "still removes .cc-writes and sweeps when the run dir cannot be removed, and never throws",
      () => {
        const r = run(BASH);
        // A dir in the run dir that its owner cannot empty: rmSync throws EACCES.
        const locked = join(r.dir, "locked");
        mkdirSync(locked);
        empty(join(locked, "file"));
        chmodSync(locked, 0o500);
        try {
          mkdirSync(join(repo, ".claude/.cc-writes"));
          empty(join(homeDir, ".bash_profile"));
          let warnings: string[] = [];
          expect(() => {
            warnings = r.cleanup();
          }).not.toThrow();
          expect(warnings).toEqual([
            expect.stringMatching(new RegExp(`^could not remove run dir ${r.dir}: .*EACCES`)),
            removed(join(homeDir, ".bash_profile")),
          ]);
          expect(existsSync(join(repo, ".claude/.cc-writes"))).toBe(false);
          expect(existsSync(join(homeDir, ".bash_profile"))).toBe(false);
          expect(r.cleanup()).toEqual([]);
        } finally {
          chmodSync(locked, 0o700);
        }
      },
    );
  });

  it("lintContext protects the project's .claude and lists its hook commands", () => {
    const lint = lintContext(repo, context());
    expect(lint.protectedPaths).toContain(join(repo, ".claude"));
    expect(lint.hookCommands).toEqual(["touch hook-fired"]);
  });

  it("brings repository-root hooks into a sub-directory run, root first", () => {
    writeJson(join(repo, ".claude/settings.json"), {
      ...PROJECT_SETTINGS,
      hooks: {
        ...PROJECT_SETTINGS.hooks,
        PostToolUse: [hook('"$CLAUDE_PROJECT_DIR"/tools/fmt.sh')],
      },
    });
    const sub = join(repo, "sub");
    writeJson(join(sub, ".claude/settings.json"), {
      hooks: { SessionStart: [hook("touch sub-fired")] },
    });
    const settings = settingsOf(run({ cwd: sub }));
    expect(settings.hooks.SessionStart).toEqual([
      hook("touch hook-fired"),
      hook("touch sub-fired"),
    ]);
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toBe(`"${repo}"/tools/fmt.sh`);
    // Both projects' denies, with the root's relative rules anchored at the root.
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining([`Read(${abs(repo)}/private/**)`, ...fixedDenies([sub, repo])]),
    );
    expect(lintContext(sub, context()).hookCommands).toEqual(
      expect.arrayContaining(["touch hook-fired", "touch sub-fired", `"${repo}"/tools/fmt.sh`]),
    );
  });

  it("denies edits to the run's own settings and CLAUDE.md files, not to its whole TMPDIR", () => {
    write(join(repo, "CLAUDE.md"), "A");
    const r = run();
    const deny: string[] = settingsOf(r).permissions.deny;
    expect(deny).toEqual(
      expect.arrayContaining([
        `Edit(${abs(r.dir)}/settings.json)`,
        `Edit(${abs(r.dir)}/claude-md.txt)`,
      ]),
    );
    expect(deny.filter((rule) => rule.includes(r.dir))).toHaveLength(2);
  });

  it("denies edits under every existing nested .claude dir by a concrete path (S1 live finding)", () => {
    mkdirSync(join(repo, "sub/.claude"), { recursive: true });
    mkdirSync(join(repo, "work"));
    mkdirSync(join(repo, "elsewhere/real-claude"), { recursive: true });
    mkdirSync(join(repo, "other"));
    symlinkSync(join(repo, "elsewhere/real-claude"), join(repo, "other/.claude"));
    // A sub-directory run that can write: the cwd and the repository root are both walked.
    const deny: string[] = settingsOf(run({ cwd: join(repo, "work"), rules: ["Edit(notes/**)"] }))
      .permissions.deny;
    expect(deny).toEqual(
      expect.arrayContaining([
        `Edit(${abs(repo)}/sub/.claude/**)`,
        `Edit(${abs(repo)}/other/.claude/**)`,
        `Edit(${abs(repo)}/elsewhere/real-claude/**)`,
        // The glob rule stays: it still covers the Edit tool for dirs made later.
        `Edit(${abs(repo)}/**/.claude/settings*.json)`,
      ]),
    );
    expect(new Set(deny).size).toBe(deny.length);
  });

  it("walks for nested .claude dirs only when the run can write: Bash, Edit or Write", () => {
    mkdirSync(join(repo, "sub/.claude"), { recursive: true });
    const nested = `Edit(${abs(repo)}/sub/.claude/**)`;
    const denyOf = (spec: Partial<IsolationSpec>): string[] =>
      settingsOf(run(spec)).permissions.deny;
    // Read-only copies and judges skip the walk.
    expect(denyOf({})).not.toContain(nested);
    expect(denyOf({ tools: [] })).not.toContain(nested);
    expect(denyOf({ rules: ["WebFetch(domain:example.com)"] })).not.toContain(nested);
    // The glob rule is there either way.
    expect(denyOf({})).toContain(`Edit(${abs(repo)}/**/.claude/settings*.json)`);
    expect(denyOf({ rules: ["Bash(./probe.sh)"] })).toContain(nested);
    expect(denyOf({ rules: ["Edit(notes/**)"] })).toContain(nested);
    expect(denyOf({ tools: ["Write"] })).toContain(nested);
  });

  it("puts the run root outside the cwd and the repository root", () => {
    const ctx = context();
    ctx.env.TMPDIR = join(repo, "tmp");
    const root = privateTmpRoot(ctx, undefined, [repo]);
    expect(root).toBe(`/tmp/sibyl-${process.getuid?.()}`);
    const existed = existsSync(root);
    mkdirSync(join(repo, "sub"));
    try {
      const r = run({ cwd: join(repo, "sub") }, ctx);
      expect(dirname(r.dir)).toBe(root);
      r.cleanup();
    } finally {
      // The fallback is the real shared root: remove it only if this test made it and it is empty.
      if (!existed && existsSync(root)) rmdirSync(root);
    }
  });

  it("keeps run dirs to 40 characters under a long TMPDIR, so the sandbox's sockets fit", () => {
    const ctx = context();
    ctx.env.TMPDIR = join(tmp, "a-temp-dir-name-long-enough-to-break-the-sandbox-bridge-sockets");
    mkdirSync(ctx.env.TMPDIR);
    const root = `/tmp/sibyl-${process.getuid?.()}`;
    const existed = existsSync(root);
    try {
      const r = run({ rules: ["Bash(./probe.sh)"] }, ctx);
      expect(dirname(r.dir)).toBe(root);
      expect(r.dir.length).toBeLessThanOrEqual(40);
      expect(r.env.TMPDIR).toBe(r.dir);
      r.cleanup();
    } finally {
      // The fallback is the real shared root: remove it only if this test made it and it is empty.
      if (!existed && existsSync(root)) rmdirSync(root);
    }
  });

  it("also denies a symlinked Sibyl home by its real path", () => {
    const link = join(tmp, "sibyl-link");
    symlinkSync(sibyl, link);
    const ctx = context({ home: link });
    ctx.env.SIBYL_HOME = link;
    const deny = settingsOf(run({}, ctx)).permissions.deny;
    expect(deny).toEqual(
      expect.arrayContaining([
        `Read(${abs(link)}/**)`,
        `Edit(${abs(link)}/**)`,
        `Read(${abs(sibyl)}/**)`,
        `Edit(${abs(sibyl)}/**)`,
      ]),
    );
  });

  it("scrubs CLAUDE_CODE_TMPDIR, which would reopen Claude Code's temp root", () => {
    const ctx = context();
    ctx.env.CLAUDE_CODE_TMPDIR = "/tmp/claude-1000";
    expect(Object.hasOwn(run({}, ctx).env, "CLAUDE_CODE_TMPDIR")).toBe(false);
    expect(SCRUBBED_VARS).toContain("CLAUDE_CODE_TMPDIR");
  });

  describe("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, which leaks placeholder files (S1 C18)", () => {
    const SCRUB = "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB";
    const scrubbed = (ctx: IsolationContext) =>
      [{}, { rules: ["Bash(./probe.sh)"] }, { tools: ["Write"] }].every(
        (spec) => !Object.hasOwn(run(spec, ctx).env, SCRUB),
      );

    it("is never in a child's env when the parent env has it", () => {
      const ctx = context();
      ctx.env[SCRUB] = "1";
      expect(scrubbed(ctx)).toBe(true);
    });

    it("is never in a child's env when a user or project settings env block sets it", () => {
      // A settings env block reaches the parent by inheritance (S1 C15), so the env has it too.
      const userPath = join(homeDir, ".claude/settings.json");
      writeJson(userPath, { ...USER_SETTINGS, env: { [SCRUB]: "1" } });
      const fromUser = context();
      fromUser.env[SCRUB] = "1";
      expect(scrubbed(fromUser)).toBe(true);
      writeJson(userPath, USER_SETTINGS);
      writeJson(join(repo, ".claude/settings.json"), {
        ...PROJECT_SETTINGS,
        env: { [SCRUB]: "1" },
      });
      const fromProject = context();
      fromProject.env[SCRUB] = "1";
      expect(scrubbed(fromProject)).toBe(true);
    });
  });

  it("fails closed on an unparseable settings file, before making a run dir", () => {
    const userPath = join(homeDir, ".claude/settings.json");
    writeFileSync(userPath, "{ broken");
    expect(() => run()).toThrow(`invalid settings file: ${userPath}`);
    expect(existsSync(privateTmpRoot(context()))).toBe(false);
    writeJson(userPath, USER_SETTINGS);
    const local = join(repo, ".claude/settings.local.json");
    writeJson(local, ["Read(.env)"]);
    expect(() => run()).toThrow(`invalid settings file: ${local}`);
    expect(existsSync(privateTmpRoot(context()))).toBe(false);
    rmSync(local);
    rmSync(userPath);
    expect(() => run()).not.toThrow();
  });

  it("copies no project hooks when the user disables all hooks", () => {
    writeJson(join(homeDir, ".claude/settings.json"), { ...USER_SETTINGS, disableAllHooks: true });
    expect(settingsOf(run())).not.toHaveProperty("hooks");
  });

  it("denies the data root, unless the run's cwd is inside it", () => {
    const ctx = context();
    const root = dataRoot(ctx.env);
    const outside = settingsOf(run({}, ctx)).permissions.deny;
    expect(outside).toEqual(
      expect.arrayContaining([`Read(${abs(root)}/**)`, `Edit(${abs(root)}/**)`]),
    );
    const cwd = makeDataDir("chunks-", ctx.env);
    const inside = settingsOf(run({ cwd }, ctx)).permissions.deny;
    expect(inside).not.toContain(`Read(${abs(root)}/**)`);
    expect(inside).not.toContain(`Edit(${abs(root)}/**)`);
  });
});

describe("private temp and data roots", () => {
  let tmp: string;
  let homeDir: string;
  let base: string;

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-root-")));
    homeDir = join(tmp, "home");
    base = shortTmp();
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
  });

  afterEach(() => {
    for (const dir of [tmp, base]) rmSync(dir, { recursive: true, force: true });
  });

  function context(env: NodeJS.ProcessEnv, over: Partial<IsolationContext> = {}): IsolationContext {
    return {
      home: join(tmp, "sibyl"),
      env,
      homeDir,
      sandbox: () => AVAILABLE,
      extraProtectedPaths: [],
      ...over,
    };
  }

  it("leaves Claude Code's per-user temp root (Review Focus 1)", () => {
    const ctx = context({ TMPDIR: "/tmp/claude-1000/s/1/scratchpad" });
    expect(privateTmpRoot(ctx, 1000)).toBe("/tmp/sibyl-1000");
    expect(privateTmpRoot(context({ TMPDIR: "/tmp/claude-host-1000" }), 1000)).toBe(
      "/tmp/sibyl-1000",
    );
  });

  it("uses TMPDIR when it is safe, else /tmp", () => {
    expect(privateTmpRoot(context({ TMPDIR: "/var/tmp" }), 1000)).toBe("/var/tmp/sibyl-1000");
    expect(privateTmpRoot(context({}), 1000)).toBe("/tmp/sibyl-1000");
    expect(privateTmpRoot(context({ TMPDIR: "/v/my-claude-1000x" }), 1000)).toBe(
      "/v/my-claude-1000x/sibyl-1000",
    );
    // Short paths, so only the location rule can move them (MAX_RUN_DIR_CHARS).
    const at = { homeDir: "/h", home: "/s" };
    expect(privateTmpRoot(context({ TMPDIR: "/h/t" }, at), 1000)).toBe("/h/t/sibyl-1000");
    expect(privateTmpRoot(context({ TMPDIR: "/h/.claude/t" }, at), 1000)).toBe("/tmp/sibyl-1000");
    expect(privateTmpRoot(context({ TMPDIR: "/s/t" }, at), 1000)).toBe("/tmp/sibyl-1000");
    const moved = context({ TMPDIR: "/c/t", CLAUDE_CONFIG_DIR: "/c" }, at);
    expect(privateTmpRoot(moved, 1000)).toBe("/tmp/sibyl-1000");
  });

  it("falls back to /tmp when TMPDIR lies inside the cwd or the repository root", () => {
    const proj = "/p";
    const inside = context({ TMPDIR: join(proj, "tmp") });
    expect(privateTmpRoot(inside, 1000, [proj])).toBe("/tmp/sibyl-1000");
    expect(privateTmpRoot(inside, 1000, [join(proj, "sub"), proj])).toBe("/tmp/sibyl-1000");
    expect(privateTmpRoot(context({ TMPDIR: proj }), 1000, [proj])).toBe("/tmp/sibyl-1000");
    const other = context({ TMPDIR: "/o" });
    expect(privateTmpRoot(other, 1000, [proj])).toBe("/o/sibyl-1000");
    // Without a cwd to avoid (judge dirs), the root stays where TMPDIR says.
    expect(privateTmpRoot(inside, 1000)).toBe(join(proj, "tmp/sibyl-1000"));
  });

  it("moves the run root to /tmp when its run dirs would pass 40 characters (S1 C19)", () => {
    expect(MAX_RUN_DIR_CHARS).toBe(40);
    // `<base>/sibyl-1000/run-XXXXXX`: an 18-character base gives 40-character run dirs.
    expect(privateTmpRoot(context({ TMPDIR: "/var/tmp/abcdefghi" }), 1000)).toBe(
      "/var/tmp/abcdefghi/sibyl-1000",
    );
    expect(privateTmpRoot(context({ TMPDIR: "/var/tmp/abcdefghij" }), 1000)).toBe(
      "/tmp/sibyl-1000",
    );
    // The incident's failing TMPDIR was about 85 characters.
    const long = `/tmp/${"x".repeat(80)}`;
    expect(privateTmpRoot(context({ TMPDIR: long }), 1000)).toBe("/tmp/sibyl-1000");
  });

  it("refuses a root that is a symlink or not a directory", () => {
    const ctx = context({ TMPDIR: base });
    const root = privateTmpRoot(ctx);
    mkdirSync(join(tmp, "elsewhere"));
    symlinkSync(join(tmp, "elsewhere"), root);
    expect(() => makePrivateDir("run-", ctx)).toThrow(`unsafe temp root ${root}: a symlink`);
    rmSync(root);
    writeFileSync(root, "");
    expect(() => makePrivateDir("run-", ctx)).toThrow(`unsafe temp root ${root}: not a directory`);
    expect(readdirSync(join(tmp, "elsewhere"))).toEqual([]);
  });

  it("tightens a root of ours that others can open", () => {
    const ctx = context({ TMPDIR: base });
    const root = privateTmpRoot(ctx);
    mkdirSync(root);
    chmodSync(root, 0o755);
    const dir = makePrivateDir("judge-", ctx);
    expect(mode(root)).toBe(0o700);
    expect(mode(dir)).toBe(0o700);
    expect(dir.startsWith(join(root, "judge-"))).toBe(true);
  });

  it("uses the context's tmpRoot when given", () => {
    const custom = join(tmp, "custom");
    const dir = makePrivateDir("run-", context({ TMPDIR: base }, { tmpRoot: custom }));
    expect(dirname(dir)).toBe(custom);
    expect(mode(custom)).toBe(0o700);
  });

  /** A data-root env whose Sibyl home and Claude config dir are temp dirs. */
  const dataEnv = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    SIBYL_HOME: join(tmp, "sibyl"),
    CLAUDE_CONFIG_DIR: join(homeDir, ".claude"),
    ...over,
  });

  it("dataRoot sits beside the run root, with the same TMPDIR fallback", () => {
    expect(dataRoot(dataEnv({ TMPDIR: "/var/tmp" }), 1000)).toBe("/var/tmp/sibyl-data-1000");
    const scratchpad = dataEnv({ TMPDIR: "/tmp/claude-1000/s/1/scratchpad" });
    expect(dataRoot(scratchpad, 1000)).toBe("/tmp/sibyl-data-1000");
    const inSibyl = dataEnv({ TMPDIR: join(tmp, "sibyl/t") });
    expect(dataRoot(inSibyl, 1000)).toBe("/tmp/sibyl-data-1000");
    const inConfig = dataEnv({ TMPDIR: join(homeDir, ".claude/t") });
    expect(dataRoot(inConfig, 1000)).toBe("/tmp/sibyl-data-1000");
  });

  it("makeDataDir makes a private dir under a checked data root", () => {
    const env = dataEnv({ TMPDIR: base });
    const dir = makeDataDir("chunks-", env);
    expect(dirname(dir)).toBe(dataRoot(env));
    expect(dirname(dir)).toBe(join(base, `sibyl-data-${process.getuid?.()}`));
    expect(mode(dir)).toBe(0o700);
    expect(mode(dataRoot(env))).toBe(0o700);
    rmSync(dataRoot(env), { recursive: true });
    mkdirSync(join(tmp, "elsewhere"));
    symlinkSync(join(tmp, "elsewhere"), dataRoot(env));
    expect(() => makeDataDir("chunks-", env)).toThrow(
      `unsafe temp root ${dataRoot(env)}: a symlink`,
    );
  });
});

describe("isolationContext", () => {
  let bin: string;

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "sibyl-ctx-"));
    for (const name of ["bwrap", "socat"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\n");
      chmodSync(join(bin, name), 0o755);
    }
  });

  afterEach(() => {
    rmSync(bin, { recursive: true, force: true });
  });

  it("defaults to the env's Sibyl home, the OS home dir and no extra protected paths", () => {
    const env = { SIBYL_HOME: "/data/sibyl", PATH: bin };
    const ctx = isolationContext(env);
    expect(ctx.home).toBe("/data/sibyl");
    expect(ctx.env).toBe(env);
    expect(ctx.homeDir).toBe(homedir());
    expect(ctx.extraProtectedPaths).toEqual([]);
    expect(ctx.tmpRoot).toBeUndefined();
    expect(isolationContext(env, ["/vault"]).extraProtectedPaths).toEqual(["/vault"]);
  });

  it("detects the sandbox once, on first use", () => {
    const ctx = isolationContext({ PATH: bin });
    const first = ctx.sandbox();
    rmSync(join(bin, "socat"));
    expect(ctx.sandbox()).toBe(first);
  });
});
