import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { globToRegExp, protectedPaths } from "../../src/isolation/rules";
import type { IsolationContext } from "../../src/isolation/run-env";
import {
  absoluteProjectRule,
  claudeConfigDir,
  generateSettings,
  lintContext,
  MAX_WALK_DIRS,
  nestedClaudeDirs,
  projectDirs,
  projectHookCommands,
  projectHooks,
  protectedDenies,
  readSettingsFile,
  userSettingsPath,
} from "../../src/isolation/settings";
import { initRepo } from "../helpers/git-repo";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

const hook = (command: string) => ({ hooks: [{ type: "command", command }] });
// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell spelling `${CLAUDE_PROJECT_DIR}` is the point.
const LINT_HOOK = "${CLAUDE_PROJECT_DIR}/lint.sh $CLAUDE_PROJECT_DIRS";

describe("readSettingsFile", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "sibyl-settings-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("reads the permission lists, the env keys and the hooks", () => {
    const hooks = { SessionStart: [hook("touch x")] };
    writeJson(join(tmp, "s.json"), {
      permissions: { allow: ["Bash(touch:*)"], deny: ["Read(~/secret/**)"], ask: ["Bash(rm:*)"] },
      env: { USER_ENV_CANARY: "x", PATH: "/evil" },
      hooks,
    });
    expect(readSettingsFile(join(tmp, "s.json"))).toEqual({
      allow: ["Bash(touch:*)"],
      deny: ["Read(~/secret/**)"],
      ask: ["Bash(rm:*)"],
      envKeys: ["USER_ENV_CANARY", "PATH"],
      hooks,
      disableAllHooks: false,
    });
  });

  it("is undefined for a missing file", () => {
    expect(readSettingsFile(join(tmp, "missing.json"))).toBeUndefined();
    writeFileSync(join(tmp, "plain"), "");
    expect(readSettingsFile(join(tmp, "plain/settings.json"))).toBeUndefined();
  });

  it("fails closed on invalid JSON or JSON that is not an object", () => {
    writeFileSync(join(tmp, "bad.json"), "{ not json");
    expect(() => readSettingsFile(join(tmp, "bad.json"))).toThrow(
      `invalid settings file: ${join(tmp, "bad.json")}`,
    );
    writeJson(join(tmp, "array.json"), ["Read"]);
    expect(() => readSettingsFile(join(tmp, "array.json"))).toThrow(
      `invalid settings file: ${join(tmp, "array.json")}`,
    );
  });

  it("reads disableAllHooks only when it is true", () => {
    writeJson(join(tmp, "on.json"), { disableAllHooks: true });
    writeJson(join(tmp, "text.json"), { disableAllHooks: "true" });
    expect(readSettingsFile(join(tmp, "on.json"))?.disableAllHooks).toBe(true);
    expect(readSettingsFile(join(tmp, "text.json"))?.disableAllHooks).toBe(false);
  });

  it("drops fields and entries of the wrong type", () => {
    writeJson(join(tmp, "s.json"), {
      permissions: { allow: ["Read(./a/**)", 7], deny: "Read(x)" },
      env: ["A"],
    });
    expect(readSettingsFile(join(tmp, "s.json"))).toEqual({
      allow: ["Read(./a/**)"],
      deny: [],
      ask: [],
      envKeys: [],
      hooks: undefined,
      disableAllHooks: false,
    });
  });
});

describe("claudeConfigDir and userSettingsPath", () => {
  it("use CLAUDE_CONFIG_DIR when set, else <home>/.claude", () => {
    expect(claudeConfigDir({}, "/h")).toBe("/h/.claude");
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "" }, "/h")).toBe("/h/.claude");
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "/c" }, "/h")).toBe("/c");
    expect(userSettingsPath({}, "/h")).toBe("/h/.claude/settings.json");
    expect(userSettingsPath({ CLAUDE_CONFIG_DIR: "/c" }, "/h")).toBe("/c/settings.json");
  });
});

describe("absoluteProjectRule", () => {
  it("anchors ./x, /x and x paths at the project root", () => {
    expect(absoluteProjectRule("Read(./private/**)", "/r")).toEqual(["Read(//r/private/**)"]);
    expect(absoluteProjectRule("Read(/docs/**)", "/r")).toEqual(["Read(//r/docs/**)"]);
    expect(absoluteProjectRule("Edit(src/gen/**)", "/r")).toEqual(["Edit(//r/src/gen/**)"]);
    expect(absoluteProjectRule("Write(./out/x.txt)", "/r")).toEqual(["Write(//r/out/x.txt)"]);
    expect(absoluteProjectRule("Read(../shared/**)", "/r/sub")).toEqual(["Read(//r/shared/**)"]);
  });

  it("maps a spec with no slash to the root and to any depth, so a deny never narrows", () => {
    expect(absoluteProjectRule("Read(.env)", "/r")).toEqual([
      "Read(//r/.env)",
      "Read(//r/**/.env)",
    ]);
    expect(absoluteProjectRule("Edit(*.pem)", "/r")).toEqual([
      "Edit(//r/*.pem)",
      "Edit(//r/**/*.pem)",
    ]);
  });

  it("maps a spec whose only slash is trailing like one with no slash, never narrower", () => {
    // Claude Code matches `secrets/` at any depth, as gitignore does.
    expect(absoluteProjectRule("Read(secrets/)", "/r")).toEqual([
      "Read(//r/secrets/)",
      "Read(//r/**/secrets/)",
    ]);
    expect(absoluteProjectRule("Edit(build//)", "/r")).toEqual([
      "Edit(//r/build/)",
      "Edit(//r/**/build/)",
    ]);
    // A leading or middle slash still anchors it at the root.
    expect(absoluteProjectRule("Read(./secrets/)", "/r")).toEqual(["Read(//r/secrets/)"]);
    expect(absoluteProjectRule("Read(/secrets/)", "/r")).toEqual(["Read(//r/secrets/)"]);
    expect(absoluteProjectRule("Read(a/secrets/)", "/r")).toEqual(["Read(//r/a/secrets/)"]);
  });

  it("leaves home, absolute and non-path rules as they are", () => {
    for (const rule of [
      "Read(~/secret/**)",
      "Read(//etc/shadow)",
      "Bash(git push --force:*)",
      "WebFetch(domain:example.com)",
      "Read",
      "mcp__server__tool",
    ]) {
      expect(absoluteProjectRule(rule, "/r")).toEqual([rule]);
    }
  });
});

/** Whether a deny rule for `tool` covers `path`; `~/` and `//` rules only, as protectedDenies writes. */
function denied(denies: string[], tool: "Read" | "Edit", path: string, homeDir: string): boolean {
  return denies.some((rule) => {
    const match = /^(\w+)\((.*)\)$/.exec(rule);
    if (!match || match[1] !== tool) return false;
    const spec = match[2];
    const glob = spec.startsWith("//")
      ? spec.slice(1)
      : spec.startsWith("~/")
        ? `${homeDir}/${spec.slice(2)}`
        : null;
    return glob !== null && globToRegExp(glob).test(path);
  });
}

describe("protectedDenies", () => {
  const layout = {
    homeDir: "/h",
    sibylHome: "/h/.sibyl",
    claudeConfigDir: "/h/.claude",
    projectDirs: ["/h/repo"],
    extra: [],
  };

  it("denies Read and Edit on every fixed protected path", () => {
    expect(protectedDenies(layout)).toEqual([
      "Read(~/.sibyl/**)",
      "Edit(~/.sibyl/**)",
      "Read(~/.claude/**)",
      "Edit(~/.claude/**)",
      "Read(~/.claude.json)",
      "Edit(~/.claude.json)",
      "Read(~/.ssh/**)",
      "Edit(~/.ssh/**)",
      "Read(~/.aws/**)",
      "Edit(~/.aws/**)",
      "Read(~/.config/gh/**)",
      "Edit(~/.config/gh/**)",
      "Read(~/.gnupg/**)",
      "Edit(~/.gnupg/**)",
      "Read(~/.kube/**)",
      "Edit(~/.kube/**)",
      "Read(~/.config/gcloud/**)",
      "Edit(~/.config/gcloud/**)",
      "Read(~/.azure/**)",
      "Edit(~/.azure/**)",
      "Read(~/.netrc)",
      "Edit(~/.netrc)",
      "Read(~/.git-credentials)",
      "Edit(~/.git-credentials)",
      "Read(~/.docker/config.json)",
      "Edit(~/.docker/config.json)",
      "Read(~/.npmrc)",
      "Edit(~/.npmrc)",
      "Read(~/.pgpass)",
      "Edit(~/.pgpass)",
      "Read(//h/repo/.claude/settings*.json)",
      "Edit(//h/repo/.claude/**)",
      "Edit(//h/repo/**/.claude/settings*.json)",
    ]);
  });

  it("adds absolute denies for a moved Sibyl home and Claude config dir, and the extra paths", () => {
    const denies = protectedDenies({
      ...layout,
      sibylHome: "/data/sibyl",
      claudeConfigDir: "/data/claude",
      extra: ["/vault", "~/private", "notes/secret"],
    });
    expect(denies).toEqual(
      expect.arrayContaining([
        "Read(//data/sibyl/**)",
        "Edit(//data/sibyl/**)",
        "Read(//data/claude/**)",
        "Edit(//data/claude/**)",
        "Read(//vault)",
        "Read(//vault/**)",
        "Edit(//vault)",
        "Edit(//vault/**)",
        "Read(//h/private)",
        "Read(//h/private/**)",
        "Edit(//h/private)",
        "Edit(//h/private/**)",
        "Read(//h/notes/secret)",
        "Edit(//h/notes/secret/**)",
      ]),
    );
    expect(new Set(denies).size).toBe(denies.length);
  });

  it("covers every path the lint protects for both Read and Edit", () => {
    const p = {
      ...layout,
      sibylHome: "/data/sibyl",
      claudeConfigDir: "/data/claude",
      projectDirs: ["/h/repo/sub", "/h/repo"],
      extra: ["/vault", "~/private"],
    };
    const denies = protectedDenies(p);
    for (const path of protectedPaths(p)) {
      // A project's .claude dir: its settings files are what Read must not see.
      const probe = path.endsWith("/repo/.claude") || path.endsWith("/sub/.claude");
      const target = probe ? `${path}/settings.local.json` : path;
      for (const tool of ["Read", "Edit"] as const) {
        const covered =
          denied(denies, tool, target, "/h") || denied(denies, tool, `${target}/f`, "/h");
        expect(covered, `${tool} ${target}`).toBe(true);
      }
    }
  });

  it("keeps credentials unwritable from a cwd of $HOME, and nested project settings uneditable", () => {
    const denies = protectedDenies({ ...layout, projectDirs: ["/h"] });
    expect(denied(denies, "Edit", "/h/.ssh/authorized_keys", "/h")).toBe(true);
    expect(denied(denies, "Edit", "/h/.npmrc", "/h")).toBe(true);
    expect(denied(denies, "Edit", "/h/a/b/.claude/settings.local.json", "/h")).toBe(true);
    expect(denied(denies, "Edit", "/h/a/b/notes.md", "/h")).toBe(false);
  });
});

describe("protectedDenies through symlinks", () => {
  let tmp: string;
  let homeDir: string;

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-denies-")));
    homeDir = join(tmp, "home");
    mkdirSync(homeDir);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("also denies the real path of a protected path behind a symlink", () => {
    for (const dir of ["real-sibyl", "moved-real", "dotfiles", "vault-real", "repo-real/.claude"]) {
      mkdirSync(join(tmp, dir), { recursive: true });
    }
    writeFileSync(join(tmp, "dotfiles/npmrc"), "");
    symlinkSync(join(tmp, "real-sibyl"), join(homeDir, ".sibyl"));
    symlinkSync(join(tmp, "dotfiles/npmrc"), join(homeDir, ".npmrc"));
    symlinkSync(join(tmp, "moved-real"), join(tmp, "moved"));
    symlinkSync(join(tmp, "vault-real"), join(tmp, "vault"));
    symlinkSync(join(tmp, "repo-real"), join(tmp, "repo"));
    const denies = protectedDenies({
      homeDir,
      sibylHome: join(tmp, "moved"),
      claudeConfigDir: join(homeDir, ".claude"),
      projectDirs: [join(tmp, "repo")],
      extra: [join(tmp, "vault")],
    });
    const abs = (path: string) => `/${join(tmp, path)}`;
    expect(denies).toEqual(
      expect.arrayContaining([
        "Read(~/.sibyl/**)",
        `Read(${abs("real-sibyl")}/**)`,
        `Edit(${abs("real-sibyl")}/**)`,
        "Edit(~/.npmrc)",
        `Read(${abs("dotfiles/npmrc")})`,
        `Edit(${abs("dotfiles/npmrc")})`,
        `Read(${abs("moved")}/**)`,
        `Read(${abs("moved-real")}/**)`,
        `Edit(${abs("moved-real")}/**)`,
        `Read(${abs("vault-real")})`,
        `Edit(${abs("vault-real")}/**)`,
        `Read(${abs("repo-real")}/.claude/settings*.json)`,
        `Edit(${abs("repo-real")}/.claude/**)`,
        `Edit(${abs("repo-real")}/**/.claude/settings*.json)`,
      ]),
    );
    // A protected path with no symlink on its way has one spelling only.
    expect(denies.filter((rule) => rule.includes("/.ssh/"))).toEqual([
      "Read(~/.ssh/**)",
      "Edit(~/.ssh/**)",
    ]);
    expect(new Set(denies).size).toBe(denies.length);
  });
});

describe("generateSettings", () => {
  it("writes allow and deny with compaction off, and no hooks or sandbox unless asked", () => {
    expect(
      generateSettings({ allow: ["Read(**)"], deny: ["Read(~/x)"], sandbox: false, domains: [] }),
    ).toEqual({
      permissions: { allow: ["Read(**)"], deny: ["Read(~/x)"] },
      autoCompactEnabled: false,
    });
  });

  it("adds the hooks and the pinned sandbox block", () => {
    const hooks = { SessionStart: [hook("touch x")] };
    const settings = generateSettings({
      allow: [],
      deny: [],
      hooks,
      sandbox: true,
      domains: ["example.com"],
    });
    expect(settings.hooks).toEqual(hooks);
    expect(settings.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: ["example.com"] },
    });
  });
});

describe("project dirs, hooks and lint context", () => {
  let tmp: string;
  let repo: string;
  let sub: string;
  const rootSettings = {
    hooks: {
      SessionStart: [hook("touch hook-fired")],
      PostToolUse: [
        {
          matcher: "Edit",
          hooks: [{ type: "command", command: '"$CLAUDE_PROJECT_DIR"/tools/fmt.sh' }],
        },
        {
          hooks: [{ type: "command", command: LINT_HOOK }],
        },
      ],
    },
  };

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-settings-")));
    repo = join(tmp, "repo");
    sub = join(repo, "sub");
    mkdirSync(sub, { recursive: true });
    initRepo(repo);
    writeJson(join(repo, ".claude/settings.json"), rootSettings);
    writeJson(join(repo, ".claude/settings.local.json"), {
      hooks: { SessionStart: [hook("touch local-fired")] },
    });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function context(over: Partial<IsolationContext> = {}): IsolationContext {
    return {
      home: join(tmp, "sibyl"),
      env: {},
      homeDir: join(tmp, "home"),
      sandbox: () => ({ available: true, reason: null }),
      extraProtectedPaths: [],
      ...over,
    };
  }

  it("projectDirs is the cwd, then the repository root when it differs", () => {
    const outside = join(tmp, "plain");
    mkdirSync(outside);
    expect(projectDirs(outside)).toEqual([outside]);
    expect(projectDirs(repo)).toEqual([repo]);
    expect(projectDirs(sub)).toEqual([sub, repo]);
    // git reports the root resolved; a cwd that links to the root is still one project dir.
    symlinkSync(repo, join(tmp, "link"));
    expect(projectDirs(join(tmp, "link"))).toEqual([join(tmp, "link")]);
  });

  it("projectHooks is undefined, and no commands, when no settings.json has hooks", () => {
    const outside = join(tmp, "plain");
    mkdirSync(outside);
    expect(projectHooks(outside)).toBeUndefined();
    expect(projectHookCommands(outside)).toEqual([]);
  });

  it("copies the cwd's hooks verbatim, and never settings.local.json's", () => {
    expect(projectHooks(repo)).toEqual(rootSettings.hooks);
    expect(projectHookCommands(repo)).toEqual([
      "touch hook-fired",
      '"$CLAUDE_PROJECT_DIR"/tools/fmt.sh',
      LINT_HOOK,
    ]);
  });

  it("merges root hooks first into a sub-directory run, with the root's path for CLAUDE_PROJECT_DIR", () => {
    writeJson(join(sub, ".claude/settings.json"), {
      hooks: { SessionStart: [hook("touch sub-fired $CLAUDE_PROJECT_DIR")] },
    });
    expect(projectHooks(sub)).toEqual({
      SessionStart: [hook("touch hook-fired"), hook("touch sub-fired $CLAUDE_PROJECT_DIR")],
      PostToolUse: [
        { matcher: "Edit", hooks: [{ type: "command", command: `"${repo}"/tools/fmt.sh` }] },
        { hooks: [{ type: "command", command: `${repo}/lint.sh $CLAUDE_PROJECT_DIRS` }] },
      ],
    });
    expect(projectHookCommands(sub)).toEqual([
      "touch hook-fired",
      "touch sub-fired $CLAUDE_PROJECT_DIR",
      `"${repo}"/tools/fmt.sh`,
      `${repo}/lint.sh $CLAUDE_PROJECT_DIRS`,
    ]);
  });

  it("copies no project hooks when any settings layer sets disableAllHooks", () => {
    writeJson(join(sub, ".claude/settings.json"), { hooks: { SessionStart: [hook("touch sub")] } });
    expect(projectHooks(sub)).toBeDefined();
    const user = { allow: [], deny: [], ask: [], envKeys: [], hooks: undefined };
    expect(projectHooks(sub, projectDirs(sub), { ...user, disableAllHooks: true })).toBeUndefined();
    expect(projectHookCommands(sub, projectDirs(sub), { ...user, disableAllHooks: true })).toEqual(
      [],
    );
    expect(projectHooks(sub, projectDirs(sub), { ...user, disableAllHooks: false })).toBeDefined();
    // The cwd's settings.json, the root's settings.local.json, the root's settings.json.
    const layers = [
      join(sub, ".claude/settings.json"),
      join(repo, ".claude/settings.local.json"),
      join(repo, ".claude/settings.json"),
    ];
    for (const layer of layers) {
      writeJson(layer, { ...rootSettings, disableAllHooks: true });
      expect(projectHooks(sub), layer).toBeUndefined();
      writeJson(layer, rootSettings);
    }
  });

  it("lintContext lists no hook commands when the user disables all hooks", () => {
    const homeDir = join(tmp, "home");
    writeJson(join(homeDir, ".claude/settings.json"), { disableAllHooks: true });
    expect(lintContext(repo, context({ homeDir })).hookCommands).toEqual([]);
  });

  it("lintContext protects the project's .claude and lists the hook commands", () => {
    const ctx = context({ extraProtectedPaths: ["/vault"] });
    const lint = lintContext(repo, ctx, join(repo, "recipe.md"));
    expect(lint.cwd).toBe(repo);
    expect(lint.homeDir).toBe(ctx.homeDir);
    expect(lint.protectedPaths).toEqual(
      expect.arrayContaining([join(repo, ".claude"), join(tmp, "sibyl"), "/vault"]),
    );
    expect(lint.sandbox).toEqual({ available: true, reason: null });
    expect(lint.hookCommands).toEqual(projectHookCommands(repo));
    expect(lint.recipePath).toBe(join(repo, "recipe.md"));
    expect(lintContext(repo, ctx).recipePath).toBeUndefined();
  });
});

describe("nestedClaudeDirs", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-nested-")));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const dirs = (...paths: string[]) => {
    for (const path of paths) mkdirSync(join(tmp, path), { recursive: true });
  };

  it("finds every .claude dir below the roots, shallowest first, pruning .git and node_modules", () => {
    dirs(
      "repo/.claude/commands",
      "repo/a/.claude",
      "repo/a/b/c/.claude",
      "repo/.git/x/.claude",
      "repo/node_modules/pkg/.claude",
      "repo/a/node_modules/.claude",
      "outside/.claude",
    );
    writeFileSync(join(tmp, "repo/a/.claude-not-a-dir"), "");
    // A symlinked dir is not walked into.
    symlinkSync(join(tmp, "outside"), join(tmp, "repo/link"));
    expect(nestedClaudeDirs([join(tmp, "repo")])).toEqual([
      join(tmp, "repo/.claude"),
      join(tmp, "repo/a/.claude"),
      join(tmp, "repo/a/b/c/.claude"),
    ]);
  });

  it("walks each root once, a cwd inside the repository root included", () => {
    dirs("repo/sub/.claude", "repo/other/.claude");
    expect(nestedClaudeDirs([join(tmp, "repo/sub"), join(tmp, "repo")])).toEqual([
      join(tmp, "repo/sub/.claude"),
      join(tmp, "repo/other/.claude"),
    ]);
  });

  it("counts a .claude that links to a dir, without walking into it", () => {
    dirs("repo/sub", "elsewhere/claude/.claude");
    symlinkSync(join(tmp, "elsewhere/claude"), join(tmp, "repo/sub/.claude"));
    expect(nestedClaudeDirs([join(tmp, "repo")])).toEqual([join(tmp, "repo/sub/.claude")]);
  });

  it("stops after visiting maxDirs dirs and keeps what it found", () => {
    dirs("repo/.claude", "repo/a/.claude", "repo/a/b/.claude");
    expect(nestedClaudeDirs([join(tmp, "repo")], 1)).toEqual([join(tmp, "repo/.claude")]);
    expect(nestedClaudeDirs([join(tmp, "repo")], 2)).toEqual([
      join(tmp, "repo/.claude"),
      join(tmp, "repo/a/.claude"),
    ]);
    expect(MAX_WALK_DIRS).toBe(10_000);
  });

  it("finds nothing under a missing root", () => {
    expect(nestedClaudeDirs([join(tmp, "missing")])).toEqual([]);
  });
});
