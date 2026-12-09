import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

/** The plugin's root: this repo. Claude Code passes it to the plugin as `${CLAUDE_PLUGIN_ROOT}`. */
const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
/** The placeholder itself, as the manifests spell it; Claude Code substitutes the root for it. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder, not a template.
const PLUGIN_ROOT = "${CLAUDE_PLUGIN_ROOT}";
/** Built from the current source before every run by tests/global-setup.ts. */
const HOOK_JS = join(ROOT, "dist", "hook.js");
const SERVER_JS = join(ROOT, "dist", "server.js");
const NODE = ["node", "--disable-warning=ExperimentalWarning"];

/** The hook argument each Claude Code event runs with. */
const HOOK_EVENTS: Record<string, string> = {
  SessionStart: "session-start",
  UserPromptSubmit: "user-prompt-submit",
  SessionEnd: "session-end",
};

/** Every tool the MCP server serves (Task 10). */
const TOOLS = [
  "find",
  "list",
  "status",
  "open",
  "ask",
  "release",
  "attach",
  "record_choice",
  "register_begin",
  "register_confirm",
  "register_cancel",
];

/** The tools each `/sibyl:ctx` subcommand calls. */
const SUBCOMMAND_TOOLS: Record<string, string[]> = {
  register: ["register_begin", "register_confirm", "register_cancel"],
  find: ["find"],
  list: ["list"],
  status: ["status"],
  open: ["open"],
  ask: ["ask"],
  release: ["release"],
  attach: ["attach"],
};

/** The hook note's three options and the `record_choice` value each one records. */
const CHOICES: Record<string, string> = {
  "Open it": "open",
  "Not now": "not_now",
  "Don't suggest this one again this session": "never_this_session",
};

const readText = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const readJson = (path: string) => JSON.parse(readText(path));

/** A command's words, with quotes dropped and the plugin root resolved to this repo. */
function words(command: string): string[] {
  return command.replaceAll('"', "").replaceAll(PLUGIN_ROOT, ROOT).split(/\s+/);
}

/** A markdown file's `---` frontmatter as `key: value` strings (quoted values unquoted). */
function frontmatter(text: string): Record<string, string> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) throw new Error("no frontmatter");
  const fields: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const colon = line.indexOf(":");
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    fields[key] = value.startsWith('"') ? JSON.parse(value) : value;
  }
  return fields;
}

describe("plugin manifests", () => {
  it("names the plugin sibyl at the package's version, with its author and license", () => {
    expect(readJson(".claude-plugin/plugin.json")).toEqual({
      name: "sibyl",
      version: readJson("package.json").version,
      description: "Saved context windows you can consult from any session",
      author: { name: readJson(".claude-plugin/marketplace.json").owner.name },
      license: readJson("package.json").license,
    });
  });

  it("lists the plugin in the local marketplace sibyl-local, sourced from the repo root", () => {
    const marketplace = readJson(".claude-plugin/marketplace.json");
    expect(marketplace.name).toBe("sibyl-local");
    expect(marketplace.plugins).toEqual([expect.objectContaining({ name: "sibyl", source: "./" })]);
  });

  it("runs dist/hook.js for exactly SessionStart, UserPromptSubmit and SessionEnd", () => {
    const { hooks } = readJson("hooks/hooks.json");
    expect(Object.keys(hooks).sort()).toEqual(Object.keys(HOOK_EVENTS).sort());
    for (const [event, arg] of Object.entries(HOOK_EVENTS)) {
      const entries = hooks[event].flatMap((group: { hooks: unknown[] }) => group.hooks);
      expect(entries).toEqual([{ type: "command", command: expect.any(String), timeout: 5 }]);
      expect(words(entries[0].command)).toEqual([...NODE, HOOK_JS, arg]);
    }
    expect(existsSync(HOOK_JS)).toBe(true);
  });

  it("launches dist/server.js as the MCP server sibyl", () => {
    const { mcpServers } = readJson(".mcp.json");
    expect(Object.keys(mcpServers)).toEqual(["sibyl"]);
    const { command, args } = mcpServers.sibyl;
    expect(words([command, ...args].join(" "))).toEqual([...NODE, SERVER_JS]);
    expect(existsSync(SERVER_JS)).toBe(true);
  });

  it("serves every sibyl tool from the server .mcp.json launches", async () => {
    const home = mkdtempSync(join(tmpdir(), "sibyl-plugin-"));
    const { command, args } = readJson(".mcp.json").mcpServers.sibyl;
    const transport = new StdioClientTransport({
      command,
      args: args.map((arg: string) => arg.replaceAll(PLUGIN_ROOT, ROOT)),
      env: { ...getDefaultEnvironment(), SIBYL_HOME: home },
      stderr: "pipe",
    });
    const client = new Client({ name: "manifest-test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOLS].sort());
    } finally {
      await client.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("skills/sibyl/SKILL.md", () => {
  it("has frontmatter naming the sibyl skill and when to use it", () => {
    expect(frontmatter(readText("skills/sibyl/SKILL.md"))).toEqual({
      name: "sibyl",
      description:
        "Use when a [sibyl] note lists saved context windows, or when the user asks to " +
        "register, find, open, question or release a saved context window.",
    });
  });

  it("has registration show the whole card, check questions and answers included", () => {
    const rule = readText("skills/sibyl/SKILL.md")
      .split("\n")
      .find((line) => line.startsWith("8. Registration"));
    for (const field of [
      "name",
      "summary",
      "what it covers",
      "what it does not cover",
      "key entities",
      "every check question with its answer",
      "size in tokens",
    ]) {
      expect(rule, field).toContain(field);
    }
  });

  it("offers the hook note's three options and records each with record_choice", () => {
    const skill = readText("skills/sibyl/SKILL.md");
    expect(skill).toContain("`record_choice`");
    for (const [label, choice] of Object.entries(CHOICES)) {
      expect(skill).toContain(`"${label}"`);
      expect(skill).toContain(`\`${choice}\``);
    }
  });
});

describe("commands/ctx.md", () => {
  it("offers exactly the subcommands that map to tools", () => {
    const hint = frontmatter(readText("commands/ctx.md"))["argument-hint"];
    expect(hint).toBe(
      "register | find <topic> | list | status | open <window> | ask <handle> <question> | " +
        "release <handle> | attach <handle>",
    );
    const subcommands = hint.split(" | ").map((usage) => usage.split(" ")[0]);
    expect(subcommands).toEqual(Object.keys(SUBCOMMAND_TOOLS));
  });

  it("runs only when the user types it, since running it is their agreement to open or register", () => {
    // A model-invoked command must not stand in for the user's explicit OK (SKILL rule 2).
    expect(frontmatter(readText("commands/ctx.md"))["disable-model-invocation"]).toBe("true");
  });

  it("maps each subcommand to the tools it calls, each one served by the MCP server", () => {
    const command = readText("commands/ctx.md");
    expect(frontmatter(command).description).toBeTruthy();
    // Each table row is `| `<usage>` | <what to do> |`.
    const rows = command.split("\n").filter((line) => line.startsWith("| `"));
    for (const [subcommand, tools] of Object.entries(SUBCOMMAND_TOOLS)) {
      const row = rows.find((line) => line.startsWith(`| \`${subcommand}`));
      const whatToDo = row?.split(" | ")[1];
      expect(whatToDo, `row for ${subcommand}`).toBeDefined();
      for (const tool of tools) {
        expect(TOOLS).toContain(tool);
        expect(whatToDo).toContain(`\`${tool}\``);
      }
    }
  });
});
