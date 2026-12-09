import { describe, expect, it } from "vitest";
import {
  domainsForRules,
  globToRegExp,
  type LintContext,
  lintRules,
  parseRule,
  protectedPaths,
  settingsRule,
  toolsForRules,
} from "../../src/isolation/rules";

const HOME = "/h";
const REPO = "/h/repo";
const PROTECTED = protectedPaths({
  homeDir: HOME,
  sibylHome: "/h/.sibyl",
  claudeConfigDir: "/h/.claude",
  projectDirs: [REPO],
  extra: [],
});

function context(over: Partial<LintContext> = {}): LintContext {
  return {
    cwd: REPO,
    homeDir: HOME,
    protectedPaths: PROTECTED,
    sandbox: { available: true, reason: null },
    hookCommands: [],
    ...over,
  };
}

const lint = (raws: string[], over?: Partial<LintContext>) => lintRules(raws, context(over));
const messages = (raws: string[], over?: Partial<LintContext>) =>
  lint(raws, over).warnings.map((w) => w.message);

const UNSUPPORTED = "unsupported tool Agent: rules may use Bash, Read, Edit, Write, WebFetch";
const AMBIGUOUS = "ambiguous path: use ./path (working directory) or //path (absolute)";
const NETWORK = "network rules must name a domain, e.g. WebFetch(domain:example.com)";
const BACKSLASH = "backslash in path: write paths with / only";
const SETTINGS = "reaches protected path .claude/settings*.json";

describe("parseRule", () => {
  it("splits a rule into tool and specifier", () => {
    expect(parseRule("Bash(npm test:*)")).toEqual({
      raw: "Bash(npm test:*)",
      tool: "Bash",
      specifier: "npm test:*",
    });
    expect(parseRule("Read")).toEqual({ raw: "Read", tool: "Read", specifier: null });
  });

  it("parses Write as Edit, and settingsRule writes it back as Edit", () => {
    const rule = parseRule("Write(notes/**)");
    expect(rule.tool).toBe("Edit");
    expect(rule.raw).toBe("Write(notes/**)");
    expect(settingsRule(rule)).toBe("Edit(notes/**)");
    expect(settingsRule(parseRule("Write"))).toBe("Edit");
    expect(settingsRule(parseRule("Bash(npm test:*)"))).toBe("Bash(npm test:*)");
  });

  it.each(["Bash()", "Bash(npm test", "Bash(a))", "Bash(a)b", "Read(a(b)", "Agent(x)", " Bash(x)"])(
    "throws invalid rule for %s",
    (raw) => {
      expect(() => parseRule(raw)).toThrow(`invalid rule: ${raw}`);
    },
  );

  it("keeps balanced parentheses inside a specifier", () => {
    expect(parseRule("Bash(echo $(date))").specifier).toBe("echo $(date)");
  });
});

describe("lintRules: rejections", () => {
  it.each([
    ["mcp__github__create_issue", "MCP rules are not supported (spec §3)"],
    ["mcp__github", "MCP rules are not supported (spec §3)"],
    ["Agent(x)", UNSUPPORTED],
    ["Bash()", "invalid rule: Bash()"],
    ["Read(src/**", "invalid rule: Read(src/**"],
    ["Read(/etc/passwd)", AMBIGUOUS],
    ["Edit(/src/**)", AMBIGUOUS],
    ["WebFetch", NETWORK],
    ["WebFetch(https://x.com)", NETWORK],
    ["WebFetch(domain:*)", NETWORK],
    ["WebFetch(domain:)", NETWORK],
    ["WebFetch(domain:*.com)", NETWORK],
    ["Read(~/.ssh/id_rsa)", "reaches protected path /h/.ssh"],
    ["Read(//h/**)", "reaches protected path /h/.sibyl"],
    ["Read(..)", "reaches protected path /h/.sibyl"],
    ["Read(~)", "reaches protected path /h/.sibyl"],
    ["Read(~/.ss*)", "reaches protected path /h/.ssh"],
    ["Read(~/.claude*)", "reaches protected path /h/.claude"],
    ["Edit(.claude/settings.json)", "reaches protected path /h/repo/.claude"],
    ["Edit(//h/repo/.claude/**)", "reaches protected path /h/repo/.claude"],
    ["Bash(cat ~/.sibyl/index.db)", "reaches protected path /h/.sibyl"],
    ["Bash(cat $HOME/.claude.json)", "reaches protected path /h/.claude.json"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell spelling `${HOME}` is the point.
    ["Bash(cat ${HOME}/.aws/credentials)", "reaches protected path /h/.aws"],
    ["Bash(cat /h/.npmrc)", "reaches protected path /h/.npmrc"],
    ["Bash(cp x sub/.claude/settings.local.json)", SETTINGS],
    // A bare Read, Edit or Write allows the whole tool, not just the working directory.
    ["Read", "Read needs a path; use Read(**) for the working directory"],
    ["Edit", "Edit needs a path; use Edit(**) for the working directory"],
    ["Write", "Write needs a path; use Write(**) for the working directory"],
    // Backslashes and case are other spellings of a protected path.
    ["Read(~/\\.ssh/id_rsa)", BACKSLASH],
    ["Read(~/.ssh\\/id_rsa)", BACKSLASH],
    ["Write(a\\b)", BACKSLASH],
    ["Read(~/.SSH/id_rsa)", "reaches protected path /h/.ssh"],
    ["Edit(.CLAUDE/settings.json)", "reaches protected path /h/repo/.claude"],
    // Shell spellings of a protected path.
    ['Bash(cat "$HOME"/.ssh/id_rsa)', "reaches protected path /h/.ssh"],
    ["Bash(cat ~//.ssh/id_rsa)", "reaches protected path /h/.ssh"],
    ["Bash(cat ~/./.ssh/x)", "reaches protected path /h/.ssh"],
    ["Bash(cat ../.ssh/id_rsa)", "reaches protected path /h/.ssh"],
    ["Bash(cat ~/\\.ssh/id_rsa)", "reaches protected path /h/.ssh"],
    ["Bash(cat ~/.SSH/id_rsa)", "reaches protected path /h/.ssh"],
    ["Bash(cat >~/.ssh/authorized_keys)", "reaches protected path /h/.ssh"],
    ["Bash(cp x .claude//settings.json)", "reaches protected path /h/repo/.claude"],
    ["Bash(cp x sub/.claude//settings.json)", SETTINGS],
    // Any `.claude/settings*.json`, not only the project's.
    ["Edit(sub/.claude/settings.json)", SETTINGS],
    ["Read(**/.claude/settings.local.json)", SETTINGS],
    ["Write(x/.Claude/Settings.json)", SETTINGS],
  ])("%s is rejected", (raw, message) => {
    const result = lint([raw]);
    expect(result.rejected).toEqual([{ rule: raw, message }]);
    expect(result.rules).toEqual([]);
  });

  it("rejects every Bash rule when the sandbox is unavailable, naming the reason", () => {
    const result = lint(["Bash(npm test:*)", "Read(docs/**)"], {
      sandbox: { available: false, reason: "socat not installed" },
    });
    expect(result.rejected).toEqual([
      {
        rule: "Bash(npm test:*)",
        message: "sandbox unavailable (socat not installed): rules may not include Bash",
      },
    ]);
    expect(result.rules.map((r) => r.raw)).toEqual(["Read(docs/**)"]);
  });

  it("rejects an extra protected path, and its contents", () => {
    const extra = protectedPaths({
      homeDir: "/h",
      sibylHome: "/t/home",
      claudeConfigDir: "/h/.claude",
      projectDirs: ["/r"],
      extra: ["/srv/keys"],
    });
    expect(lint(["Read(//srv/keys/**)"], { protectedPaths: extra }).rejected).toEqual([
      { rule: "Read(//srv/keys/**)", message: "reaches protected path /srv/keys" },
    ]);
  });
});

describe("lintRules: accepted rules", () => {
  it("accepts rules that reach no protected path, in order", () => {
    const raws = [
      "Edit(**)",
      "Read(~/notes/**)",
      "WebFetch(domain:docs.example.com)",
      "WebFetch(domain:*.example.com)",
      "Bash(npm test:*)",
      "Write(notes/**)",
      "Edit(../other/**)",
      "Edit(docs/claude/settings.md)",
      "Edit(my.claude/settings.json)",
    ];
    const result = lint(raws);
    expect(result.rejected).toEqual([]);
    expect(result.rules.map((r) => r.raw)).toEqual(raws);
    expect(result.rules[5].tool).toBe("Edit");
  });
});

describe("lintRules: self-widening warnings", () => {
  it("warns once when an Edit rule covers a file a Bash rule runs", () => {
    const result = lint(["Edit(package.json)", "Bash(npm run *)"]);
    expect(result.rejected).toEqual([]);
    expect(result.warnings).toEqual([
      {
        rule: "Edit(package.json)",
        message:
          "Edit(package.json) can change package.json, which Bash(npm run *) runs: the build could widen its own powers",
      },
    ]);
  });

  it("does not warn when no Edit rule covers an executed file", () => {
    expect(lint(["Edit(docs/**)", "Bash(npm test:*)"]).warnings).toEqual([]);
    expect(lint(["Edit(src/**)"]).warnings).toEqual([]);
  });

  it("probes the command's own path-like words", () => {
    const [warning] = messages(["Edit(scripts/**)", "Bash(./scripts/build.sh)"]);
    expect(warning).toContain("can change scripts/build.sh, which Bash(./scripts/build.sh) runs");
  });

  it("gives one warning per Edit rule and runner, naming the first hit", () => {
    const found = messages(["Edit(**)", "Bash(make test)"]);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("can change Makefile,");
  });

  it("names a placeholder probe by its pattern", () => {
    const found = messages(["Edit(*.mk)", "Bash(make)"]);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("can change *.mk,");
    expect(found[0]).not.toContain("x.mk");
  });

  it("treats a bare Bash rule, or one starting with *, as running any file", () => {
    expect(messages(["Edit(docs/**)", "Bash"])).toEqual([
      "Edit(docs/**) can change any file, which Bash runs: the build could widen its own powers",
    ]);
    expect(messages(["Edit(docs/**)", "Bash(* --version)"])[0]).toContain("can change any file");
  });

  it("matches a bare file name at any depth, as gitignore does", () => {
    expect(messages(["Edit(build.sh)", "Bash(./scripts/build.sh)"])[0]).toContain(
      "can change scripts/build.sh,",
    );
  });

  it("counts a rule that names a directory as covering the files inside it", () => {
    expect(messages(["Edit(scripts)", "Bash(./scripts/build.sh)"])[0]).toContain(
      "can change scripts/build.sh,",
    );
  });

  it("warns when an Edit rule covers a project hook's script", () => {
    const hook = "a project hook (outside the sandbox)";
    const relative = messages(["Edit(tools/**)"], {
      hookCommands: ['"$CLAUDE_PROJECT_DIR"/tools/fmt.sh'],
    });
    expect(relative).toEqual([
      `Edit(tools/**) can change tools/fmt.sh, which ${hook} runs: the build could widen its own powers`,
    ]);
    expect(messages(["Edit(tools/**)"], { hookCommands: ["/h/repo/tools/fmt.sh"] })).toEqual(
      relative,
    );
    expect(messages(["Edit(tools/**)"], { hookCommands: ["/opt/fmt.sh"] })).toEqual([]);
  });

  it("compares absolute paths: a sub-directory build still sees the root's hook", () => {
    const sub = context({
      cwd: "/h/repo/sub",
      protectedPaths: protectedPaths({
        homeDir: HOME,
        sibylHome: "/h/.sibyl",
        claudeConfigDir: "/h/.claude",
        projectDirs: ["/h/repo/sub", "/h/repo"],
        extra: [],
      }),
      hookCommands: ['"/h/repo"/tools/fmt.sh'],
    });
    for (const rule of ["Edit(../tools/**)", "Edit(//h/repo/tools/**)"]) {
      const result = lintRules([rule], sub);
      expect(result.rejected).toEqual([]);
      expect(result.warnings.map((w) => w.message)).toEqual([
        `${rule} can change /h/repo/tools/fmt.sh, which a project hook (outside the sandbox) runs: the build could widen its own powers`,
      ]);
    }
    expect(lintRules(["Edit(**)"], sub).warnings).toEqual([]);
  });

  it("warns when an Edit rule covers the recipe itself", () => {
    const found = messages(["Edit(.sibyl/**)"], { recipePath: "/h/repo/.sibyl/recipes/x.md" });
    expect(found).toEqual([
      "Edit(.sibyl/**) can change .sibyl/recipes/x.md, which this recipe runs: the build could widen its own powers",
    ]);
  });

  it("warns for an Edit glob with [ or { whenever anything runs, since it cannot be checked", () => {
    for (const edit of ["Edit(packag[e].json)", "Edit(*.{json,md})"]) {
      expect(messages([edit, "Bash(npm run *)"])).toEqual([
        `${edit} can change any file, which Bash(npm run *) runs: the build could widen its own powers`,
      ]);
      expect(messages([edit])).toEqual([]);
    }
  });

  it("treats a wildcard in the command word as any runner, after env and VAR=value", () => {
    expect(messages(["Edit(package.json)", "Bash(npm* test)"])[0]).toContain("can change any file");
    for (const bash of ["Bash(env npm test)", "Bash(NODE_ENV=test npm test)"]) {
      expect(messages(["Edit(package.json)", bash])[0]).toContain(
        `can change package.json, which ${bash} runs`,
      );
    }
  });

  it("tests an Edit rule's own path against the placeholder patterns", () => {
    const cases = [
      ["Edit(.git/hooks/pre-commit)", "Bash(git commit:*)", ".git/hooks/*"],
      ["Edit(node_modules/.bin/vitest)", "Bash(npm test)", "node_modules/.bin/*"],
      ["Edit(rules.mk)", "Bash(make)", "*.mk"],
      ["Edit(sub/rules.mk)", "Bash(make)", "*.mk"],
    ];
    for (const [edit, bash, name] of cases) {
      expect(messages([edit, bash])).toEqual([
        `${edit} can change ${name}, which ${bash} runs: the build could widen its own powers`,
      ]);
    }
  });

  it("probes the runner's files in every ancestor of the cwd", () => {
    const sub = { cwd: "/h/repo/sub" };
    expect(messages(["Edit(../package.json)", "Bash(npm test)"], sub)[0]).toContain(
      "can change /h/repo/package.json, which Bash(npm test) runs",
    );
    expect(messages(["Edit(../.git/hooks/**)", "Bash(git commit:*)"], sub)[0]).toContain(
      "can change /h/repo/.git/hooks/*, which Bash(git commit:*) runs",
    );
  });

  it("applies the command table to a hook's first word", () => {
    expect(messages(["Edit(package.json)"], { hookCommands: ["npm run format"] })).toEqual([
      "Edit(package.json) can change package.json, which a project hook (outside the sandbox) runs: the build could widen its own powers",
    ]);
  });

  it("ignores rejected rules", () => {
    expect(lint(["Edit(**)", "Bash(cat ~/.ssh/config)"]).warnings).toEqual([]);
  });
});

describe("toolsForRules and domainsForRules", () => {
  const rules = ["Read(docs/**)", "Edit(a/**)", "Bash(x)", "WebFetch(domain:a.com)"].map(parseRule);

  it("lists the tools the rules need, in a fixed order", () => {
    expect(toolsForRules(rules)).toEqual(["Bash", "Edit", "Write", "WebFetch"]);
    expect(toolsForRules([parseRule("Write(x)")])).toEqual(["Edit", "Write"]);
    expect(toolsForRules([parseRule("Read(x)")])).toEqual([]);
  });

  it("lists the domains the rules name, once each", () => {
    expect(domainsForRules(rules)).toEqual(["a.com"]);
    const twice = ["WebFetch(domain:a.com)", "WebFetch(domain:b.com)", "WebFetch(domain:a.com)"];
    expect(domainsForRules(twice.map(parseRule))).toEqual(["a.com", "b.com"]);
  });
});

describe("globToRegExp", () => {
  it("lets ** cross directories, but not * or ?", () => {
    expect(globToRegExp("src/**").test("src/a/b.ts")).toBe(true);
    expect(globToRegExp("*.md").test("a/b.md")).toBe(false);
    expect(globToRegExp("*.md").test("b.md")).toBe(true);
    expect(globToRegExp("a?.ts").test("ab.ts")).toBe(true);
    expect(globToRegExp("a?.ts").test("a/.ts")).toBe(false);
  });

  it("is anchored, and **/ also matches no directory at all", () => {
    expect(globToRegExp("src/**").test("x/src/a.ts")).toBe(false);
    expect(globToRegExp("a/**").test("ab/c")).toBe(false);
    expect(globToRegExp("/r/**/x.ts").test("/r/x.ts")).toBe(true);
    expect(globToRegExp("/r/**/x.ts").test("/r/a/b/x.ts")).toBe(true);
    expect(globToRegExp("a.b").test("axb")).toBe(false);
  });
});

describe("protectedPaths", () => {
  it("lists Sibyl's, Claude Code's, the credential and the extra paths", () => {
    const paths = protectedPaths({
      homeDir: "/h",
      sibylHome: "/t/home",
      claudeConfigDir: "/h/.claude",
      projectDirs: ["/r"],
      extra: ["/srv/keys", "~/vault/"],
    });
    for (const p of [
      "/h/.sibyl",
      "/t/home",
      "/h/.claude",
      "/h/.claude.json",
      "/h/.ssh",
      "/h/.gnupg",
      "/h/.npmrc",
      "/h/.pgpass",
      "/r/.claude",
      "/srv/keys",
      "/h/vault",
    ]) {
      expect(paths).toContain(p);
    }
    expect(new Set(paths).size).toBe(paths.length);
  });
});
