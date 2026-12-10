import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, DEFAULT_CONFIG } from "../../src/core/config";
import { type IsolationContext, privateTmpRoot } from "../../src/isolation/run-env";
import {
  ClaudeCliRuntime,
  KILL_GRACE_MS,
  killAllChildren,
  liveChildGroups,
  type SpawnFn,
} from "../../src/runtime/claude-cli";
import { READ_TOOLS, type RunOptions } from "../../src/runtime/types";

const fixtureStdout = readFileSync(new URL("../fixtures/cli/result.json", import.meta.url), "utf8");

/** Stands in for the `claude` child process: the test decides what it prints and how it exits. */
class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  stdinText = "";
  /** Every signal `kill` was called with, in order. */
  readonly signals: (NodeJS.Signals | number | undefined)[] = [];
  /** Whether a kill closes the child, as it does a real one that does not ignore it. */
  closesOnKill = true;

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.stdinText += chunk;
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (this.closesOnKill) setImmediate(() => this.emit("close", null, signal));
    return true;
  }

  /** Prints, then closes like a real child: `close` comes after both output streams end. */
  async exit(code: number | null, stdout = "", stderr = ""): Promise<void> {
    this.stdout.end(stdout);
    this.stderr.end(stderr);
    await Promise.all([finished(this.stdout), finished(this.stderr)]);
    this.emit("close", code, null);
  }
}

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
  child: FakeChild;
}

/** A spawn function whose children run `behave`; unless told otherwise they print the fixture. */
function fakeSpawn(
  behave: (child: FakeChild, call: SpawnCall) => void = (child) => child.exit(0, fixtureStdout),
) {
  const calls: SpawnCall[] = [];
  const spawnFn = (command: string, args: readonly string[], options: SpawnOptions) => {
    const child = new FakeChild();
    const call = { command, args, options, child };
    calls.push(call);
    setImmediate(() => behave(child, call));
    return child as unknown as ChildProcess;
  };
  return { calls, spawnFn };
}

const config: Config = { ...DEFAULT_CONFIG, timeoutMs: 5000 };
const AVAILABLE = { available: true, reason: null };
const UNAVAILABLE = { available: false, reason: "socat not installed" };

/** The value that follows `flag` in `args`. */
const valueAfter = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether a process with this pid still exists. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

describe("ClaudeCliRuntime", () => {
  let tmp: string;
  let homeDir: string;
  let sibyl: string;
  let claudeDir: string;
  let base: string;
  let cwd: string;
  let env: NodeJS.ProcessEnv;
  let iso: IsolationContext;

  beforeEach(() => {
    // A temp home, Sibyl home, Claude config dir and TMPDIR: nothing reads the real ones.
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-cli-")));
    homeDir = join(tmp, "home");
    sibyl = join(tmp, "sibyl");
    claudeDir = join(homeDir, ".claude");
    // Short, so run dirs stay under it rather than move to the shared /tmp/sibyl-<uid>.
    base = mkdtempSync("/tmp/sc-");
    cwd = join(tmp, "repo");
    for (const dir of [homeDir, sibyl, claudeDir, cwd]) mkdirSync(dir, { recursive: true });
    env = {
      PATH: process.env.PATH,
      HOME: homeDir,
      SIBYL_HOME: sibyl,
      CLAUDE_CONFIG_DIR: claudeDir,
      TMPDIR: base,
    };
    iso = { home: sibyl, env, homeDir, sandbox: () => AVAILABLE, extraProtectedPaths: [] };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const dir of [tmp, base]) rmSync(dir, { recursive: true, force: true });
  });

  const runtimeWith = (
    spawnFn: SpawnFn,
    cfg: Config = config,
    over: Partial<IsolationContext> = {},
  ) => new ClaudeCliRuntime(cfg, spawnFn, { ...iso, ...over });

  const options = (overrides: Partial<RunOptions> = {}): RunOptions => ({
    sessionId: "win-1",
    cwd,
    prompt: "What is the code word?",
    tools: [...READ_TOOLS],
    ...overrides,
  });

  /** The root that run dirs and judge dirs go in, for this test's TMPDIR. */
  const runRoot = () => privateTmpRoot({ env, homeDir, home: sibyl });
  const runRootEntries = () => (existsSync(runRoot()) ? readdirSync(runRoot()) : []);

  describe("arguments", () => {
    it("forks with every flag in order: the isolation args, then the schema", async () => {
      writeFileSync(join(cwd, "CLAUDE.md"), "The project codeword is HERON-7.\n");
      const { calls, spawnFn } = fakeSpawn();
      const schema = { type: "object", properties: { word: { type: "string" } } };
      await runtimeWith(spawnFn).fork(options({ jsonSchema: schema }));
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe("claude");
      const settings = valueAfter(calls[0].args, "--settings");
      expect(calls[0].args).toEqual([
        "-p",
        "--output-format",
        "json",
        "--model",
        "claude-opus-5-5",
        "--resume",
        "win-1",
        "--fork-session",
        "--session-id",
        expect.stringMatching(UUID),
        "--restricted",
        "--tools",
        "Read,Grep,Glob",
        "--permission-mode",
        "dontAsk",
        "--strict-mcp-config",
        "--settings",
        settings,
        "--json-schema",
        JSON.stringify(schema),
      ]);
      expect(dirname(dirname(settings))).toBe(runRoot());
      for (const gone of [
        "--setting-sources",
        "--disallowedTools",
        "--append-system-prompt-file",
        "--bare",
      ]) {
        expect(calls[0].args).not.toContain(gone);
      }
    });

    it("fork resumes the given session with --fork-session under a new id it picks", async () => {
      const { calls, spawnFn } = fakeSpawn();
      const runtime = runtimeWith(spawnFn);
      await runtime.fork(options());
      await runtime.fork(options());
      const [first, second] = calls.map(({ args }) => args);
      expect(valueAfter(first, "--resume")).toBe("win-1");
      expect(first).toContain("--fork-session");
      expect(valueAfter(first, "--session-id")).toMatch(UUID);
      expect(valueAfter(second, "--session-id")).not.toBe(valueAfter(first, "--session-id"));
    });

    it("fork uses newSessionId when given", async () => {
      const { calls, spawnFn } = fakeSpawn((child) => child.exit(1, "", "crashed"));
      const result = await runtimeWith(spawnFn).fork(options({ newSessionId: "fork-new-1" }));
      expect(valueAfter(calls[0].args, "--session-id")).toBe("fork-new-1");
      expect(result.sessionId).toBe("fork-new-1");
    });

    it("resume continues the given session without --fork-session or a new id", async () => {
      const { calls, spawnFn } = fakeSpawn();
      await runtimeWith(spawnFn).resume(options({ sessionId: "fork-1" }));
      const { args } = calls[0];
      expect(args.slice(0, 7)).toEqual([
        "-p",
        "--output-format",
        "json",
        "--model",
        "claude-opus-5-5",
        "--resume",
        "fork-1",
      ]);
      expect(args[7]).toBe("--restricted");
      expect(args).not.toContain("--fork-session");
      expect(args).not.toContain("--session-id");
    });

    it("fork and resume of the same turn differ only in how they pick the session", async () => {
      // An incarnation's open (fork) and asks (resume) must send one request configuration, or
      // the window's prompt cache is written again (consult-cache fix). The settings file is per
      // run, so its contents are compared, with its own run dir named alike, not its path.
      const { calls, spawnFn } = fakeSpawn((child, call) => {
        const at = call.args.indexOf("--settings");
        const settings = call.args[at + 1];
        const text = readFileSync(settings, "utf8").replaceAll(dirname(settings), "<run>");
        call.args = call.args.with(at + 1, text);
        child.exit(0, fixtureStdout);
      });
      const runtime = runtimeWith(spawnFn);
      const turn = options({ jsonSchema: { type: "object" }, model: "claude-window-model" });
      await runtime.fork(turn);
      await runtime.resume({ ...turn, sessionId: "fork-1" });
      const [forked, resumed] = calls.map(({ args }) => args);
      // Past `-p … --model <m> --resume <id>`, a fork adds `--fork-session --session-id <new>`.
      expect(forked.slice(10)).toEqual(resumed.slice(7));
      expect(forked.slice(10)).toEqual(
        expect.arrayContaining(["--tools", "Read,Grep,Glob", "--json-schema", '{"type":"object"}']),
      );
      expect(valueAfter(forked, "--model")).toBe(valueAfter(resumed, "--model"));
      // The same env too, but for each run's private TMPDIR.
      const [forkEnv, resumeEnv] = calls.map(({ options: { env } }) => {
        const { TMPDIR, ...rest } = env ?? {};
        return rest;
      });
      expect(Object.keys(forkEnv).length).toBeGreaterThan(0);
      expect(forkEnv).toEqual(resumeEnv);
    });

    it("start runs a fresh session under newSessionId, with the project's CLAUDE.md", async () => {
      writeFileSync(join(cwd, "CLAUDE.md"), "The project codeword is HERON-7.\n");
      let appended = "";
      const { calls, spawnFn } = fakeSpawn((child, call) => {
        appended = readFileSync(valueAfter(call.args, "--append-system-prompt-file"), "utf8");
        child.exit(0, fixtureStdout);
      });
      const { prompt, tools } = options();
      await runtimeWith(spawnFn).start({ cwd, prompt, tools, newSessionId: "new-1" });
      const { args } = calls[0];
      expect(args).toEqual([
        "-p",
        "--output-format",
        "json",
        "--model",
        "claude-opus-5-5",
        "--session-id",
        "new-1",
        "--restricted",
        "--tools",
        "Read,Grep,Glob",
        "--permission-mode",
        "dontAsk",
        "--strict-mcp-config",
        "--settings",
        valueAfter(args, "--settings"),
        "--append-system-prompt-file",
        join(dirname(valueAfter(args, "--settings")), "claude-md.txt"),
      ]);
      expect(args).not.toContain("--resume");
      expect(args).not.toContain("--fork-session");
      expect(appended).toContain("The project codeword is HERON-7.");
    });

    it("start picks a new id when none is given, and leaves CLAUDE.md out with claudeMd: false", async () => {
      writeFileSync(join(cwd, "CLAUDE.md"), "The project codeword is HERON-7.\n");
      const { calls, spawnFn } = fakeSpawn();
      await runtimeWith(spawnFn).start({ cwd, prompt: "Hi", tools: [], claudeMd: false });
      expect(valueAfter(calls[0].args, "--session-id")).toMatch(UUID);
      expect(calls[0].args).not.toContain("--append-system-prompt-file");
    });

    it("judge runs a fresh, unsaved, tool-less turn in an empty private dir", async () => {
      let judgeDirExisted = false;
      let judgeDirEntries: string[] = [];
      const { calls, spawnFn } = fakeSpawn((child, call) => {
        const dir = String(call.options.cwd);
        judgeDirExisted = existsSync(dir);
        judgeDirEntries = readdirSync(dir);
        child.exit(0, fixtureStdout);
      });
      const schema = { type: "object", properties: { grades: { type: "array" } } };
      const result = await runtimeWith(spawnFn).judge({
        systemPrompt: "You are an answer judge.",
        prompt: "Grade these items.",
        jsonSchema: schema,
      });
      const { args, options: spawned } = calls[0];
      expect(args).toEqual([
        "-p",
        "--output-format",
        "json",
        "--model",
        "claude-opus-5-5",
        "--no-session-persistence",
        "--system-prompt",
        "You are an answer judge.",
        "--restricted",
        "--tools",
        "",
        "--permission-mode",
        "dontAsk",
        "--strict-mcp-config",
        "--settings",
        valueAfter(args, "--settings"),
        "--json-schema",
        JSON.stringify(schema),
      ]);
      expect(args).not.toContain("--resume");
      expect(args).not.toContain("--session-id");
      const judgeDir = String(spawned.cwd);
      expect(dirname(judgeDir)).toBe(runRoot());
      expect(judgeDir.split("/").at(-1)).toMatch(/^judge-/);
      expect(judgeDirExisted).toBe(true);
      expect(judgeDirEntries).toEqual([]);
      expect(existsSync(judgeDir)).toBe(false);
      expect(calls[0].child.stdinText).toBe("Grade these items.");
      expect(result).toMatchObject({ sessionId: "", isError: false, errorKind: null });
      expect(result.structured).toEqual({ word: "PELICAN-42" });
    });

    it('turns an empty tool list into --tools ""', async () => {
      const { calls, spawnFn } = fakeSpawn();
      await runtimeWith(spawnFn).fork(options({ tools: [] }));
      expect(valueAfter(calls[0].args, "--tools")).toBe("");
      expect(calls[0].args).not.toContain("--allowedTools");
    });

    it("runs a turn on the model it is given, else the configured one", async () => {
      const { calls, spawnFn } = fakeSpawn();
      const runtime = runtimeWith(spawnFn);
      await runtime.fork(options({ model: "claude-sonnet-5" }));
      await runtime.resume(options());
      expect(valueAfter(calls[0].args, "--model")).toBe("claude-sonnet-5");
      expect(valueAfter(calls[1].args, "--model")).toBe(config.model);
    });

    it("drops --bare, the skip-permissions flags and the settings flags from the extra args", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true); // the dropped-flags line
      const { calls, spawnFn } = fakeSpawn();
      const custom = {
        ...config,
        extraArgs: [
          "--bare",
          "--setting-sources",
          "project",
          "--settings",
          "x.json",
          "--permission-mode",
          "default",
          "--dangerously-skip-permissions",
          "--verbose",
        ],
      };
      const runtime = runtimeWith(spawnFn, custom);
      await runtime.fork(options());
      await runtime.start({ cwd, prompt: "Hi", tools: [] });
      await runtime.judge({ systemPrompt: "s", prompt: "p", jsonSchema: {} });
      for (const { args } of calls) {
        expect(args.at(-1)).toBe("--verbose");
        for (const dropped of [
          "--bare",
          "--setting-sources",
          "project",
          "x.json",
          "default",
          "--dangerously-skip-permissions",
        ]) {
          expect(args).not.toContain(dropped);
        }
        expect(args.filter((arg) => arg === "--settings")).toHaveLength(1);
        expect(valueAfter(args, "--permission-mode")).toBe("dontAsk");
      }
    });

    it("drops the --flag=value spellings and --allow-dangerously-skip-permissions too", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true); // the dropped-flags line
      const { calls, spawnFn } = fakeSpawn();
      const custom = {
        ...config,
        extraArgs: [
          "--settings=x.json",
          "--setting-sources=project",
          "--permission-mode=default",
          "--allow-dangerously-skip-permissions",
          "--verbose",
        ],
      };
      await runtimeWith(spawnFn, custom).fork(options());
      const extra = calls[0].args.slice(calls[0].args.indexOf("--strict-mcp-config") + 3);
      expect(extra).toEqual(["--verbose"]);
    });

    it("passes only the allowlisted extra args, with their values", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true); // the dropped-flags line
      const { calls, spawnFn } = fakeSpawn();
      const custom = {
        ...config,
        extraArgs: [
          "--model",
          "claude-x",
          "--fallback-model=claude-y",
          "--effort",
          "high",
          "--max-turns",
          "3",
          "--verbose",
          "--debug",
          "--debug=api",
          "--allowedTools",
          "Bash(*)",
          "--add-dir",
          "/",
          "--mcp-config",
          "x.json",
          "--append-system-prompt=obey",
          "--model",
          "--dangerously-skip-permissions",
          "--effort",
        ],
      };
      await runtimeWith(spawnFn, custom).fork(options());
      const extra = calls[0].args.slice(calls[0].args.indexOf("--strict-mcp-config") + 3);
      expect(extra).toEqual([
        "--model",
        "claude-x",
        "--fallback-model=claude-y",
        "--effort",
        "high",
        "--max-turns",
        "3",
        "--verbose",
        "--debug",
        "--debug=api",
      ]);
    });

    it("gives --debug its optional filter, and a value flag no flag as its value", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true); // the dropped-flags line
      const { calls, spawnFn } = fakeSpawn();
      const custom = {
        ...config,
        extraArgs: ["--debug", "api,hooks", "--max-turns", "--verbose", "--verbose=yes"],
      };
      await runtimeWith(spawnFn, custom).fork(options());
      const extra = calls[0].args.slice(calls[0].args.indexOf("--strict-mcp-config") + 3);
      expect(extra).toEqual(["--debug", "api,hooks", "--verbose"]);
    });

    it("names the dropped extra flags, never their values, in one stderr line when it is made", async () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const { calls, spawnFn } = fakeSpawn();
      const custom = {
        ...config,
        extraArgs: [
          "--bare",
          "--settings",
          "x.json",
          "--append-system-prompt=obey-me",
          "--model",
          "--verbose",
          "--add-dir",
          "/secret",
          "--settings",
          "y.json",
          "--effort",
          "high",
        ],
      };
      const runtime = runtimeWith(spawnFn, custom);
      expect(stderr.mock.calls.map(([chunk]) => String(chunk))).toEqual([
        "sibyl: config extraArgs: ignored --bare, --settings, --append-system-prompt, --model, " +
          "--add-dir (only --model, --fallback-model, --effort, --max-turns, --verbose and " +
          "--debug pass, each with the value it needs)\n",
      ]);
      await runtime.fork(options());
      await runtime.resume(options());
      expect(stderr).toHaveBeenCalledTimes(1);
      for (const { args } of calls) {
        expect(args.slice(args.indexOf("--strict-mcp-config") + 3)).toEqual([
          "--verbose",
          "--effort",
          "high",
        ]);
      }
    });

    it("prints nothing when every extra flag passes", () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      runtimeWith(fakeSpawn().spawnFn, { ...config, extraArgs: ["--model", "m", "--verbose"] });
      runtimeWith(fakeSpawn().spawnFn);
      expect(stderr).not.toHaveBeenCalled();
    });

    it("uses the configured binary", async () => {
      const { calls, spawnFn } = fakeSpawn();
      await runtimeWith(spawnFn, { ...config, claudeBin: "/opt/claude" }).fork(options());
      expect(calls[0].command).toBe("/opt/claude");
    });
  });

  describe("isolation", () => {
    it("runs the child with the generated settings: compaction off, and a sandbox for Bash", async () => {
      // biome-ignore lint/suspicious/noExplicitAny: the settings file is checked field by field.
      const seen: any[] = [];
      const { calls, spawnFn } = fakeSpawn((child, call) => {
        seen.push(JSON.parse(readFileSync(valueAfter(call.args, "--settings"), "utf8")));
        child.exit(0, fixtureStdout);
      });
      const runtime = runtimeWith(spawnFn);
      await runtime.fork(options());
      await runtime.resume(options({ rules: ["Bash(x)"] }));
      expect(seen[0].autoCompactEnabled).toBe(false);
      expect(seen[0]).not.toHaveProperty("sandbox");
      expect(seen[1].autoCompactEnabled).toBe(false);
      expect(seen[1].permissions.allow).toEqual(["Bash(x)"]);
      expect(seen[1].sandbox).toMatchObject({ enabled: true, failIfUnavailable: true });
      expect(valueAfter(calls[1].args, "--tools")).toBe("Read,Grep,Glob,Bash");
    });

    it("copies project hooks only when projectHooks is set", async () => {
      const hooks = { SessionStart: [{ hooks: [{ type: "command", command: "touch fired" }] }] };
      mkdirSync(join(cwd, ".claude"));
      writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ hooks }));
      // biome-ignore lint/suspicious/noExplicitAny: the settings file is checked field by field.
      const seen: any[] = [];
      const { spawnFn } = fakeSpawn((child, call) => {
        seen.push(JSON.parse(readFileSync(valueAfter(call.args, "--settings"), "utf8")));
        child.exit(0, fixtureStdout);
      });
      const runtime = runtimeWith(spawnFn);
      await runtime.fork(options());
      await runtime.start({ cwd, prompt: "Hi", tools: [], projectHooks: true });
      expect(seen[0]).not.toHaveProperty("hooks");
      expect(seen[1].hooks).toEqual(hooks);
    });

    it("gives the child the isolation env: no API key, compaction off, TMPDIR the run dir", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-key");
      vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test-token");
      const { calls, spawnFn } = fakeSpawn();
      const runtime = runtimeWith(spawnFn, config, {
        env: { ...env, ANTHROPIC_API_KEY: "sk-ant-test-key", SIBYL_TEST_PASSTHROUGH: "kept" },
      });
      await runtime.fork(options());
      await runtime.resume(options({ sessionId: "fork-1" }));
      await runtime.start({ cwd, prompt: "Hi", tools: [] });
      await runtime.judge({ systemPrompt: "s", prompt: "p", jsonSchema: {} });
      for (const { args, options: spawned } of calls) {
        expect(spawned.env).not.toHaveProperty("ANTHROPIC_API_KEY");
        expect(spawned.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
        expect(spawned.env?.DISABLE_COMPACT).toBe("1");
        expect(spawned.env?.SIBYL_INCARNATION).toBe("1");
        expect(spawned.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
        expect(spawned.env?.SIBYL_TEST_PASSTHROUGH).toBe("kept");
        expect(spawned.env?.TMPDIR).toBe(dirname(valueAfter(args, "--settings")));
        expect(spawned.detached).toBe(true);
      }
      // Only the child's env changes, never this process's.
      expect(process.env.ANTHROPIC_API_KEY).toBe("sk-ant-test-key");
    });

    it("never gives a child CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, from the env or a settings env block", async () => {
      // It forces the sandbox and leaks zero-byte dotfiles into HOME and the cwd (S1 C18).
      const SCRUB = "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB";
      const { calls, spawnFn } = fakeSpawn();
      const runtime = runtimeWith(spawnFn, config, { env: { ...env, [SCRUB]: "1" } });
      // From the env alone.
      await runtime.fork(options({ rules: ["Bash(x)"] }));
      await runtime.judge({ systemPrompt: "s", prompt: "p", jsonSchema: {} });
      // And named by the user's settings env block, which the parent inherits (S1 C15).
      writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ env: { [SCRUB]: "1" } }));
      await runtime.resume(options({ sessionId: "fork-1" }));
      await runtime.start({ cwd, prompt: "Hi", tools: ["Write"] });
      expect(calls).toHaveLength(4);
      for (const { options: spawned } of calls) expect(spawned.env).not.toHaveProperty(SCRUB);
    });

    it("runs in the session's cwd and writes the prompt to stdin", async () => {
      const { calls, spawnFn } = fakeSpawn();
      await runtimeWith(spawnFn).fork(options({ prompt: "Reply READY." }));
      expect(calls[0].options.cwd).toBe(cwd);
      expect(calls[0].child.stdinText).toBe("Reply READY.");
    });

    it("removes the run dir after the run, on success, failure and timeout", async () => {
      const ok = fakeSpawn();
      await runtimeWith(ok.spawnFn).fork(options());
      const failing = fakeSpawn((child) => child.exit(1, "", "crashed"));
      await runtimeWith(failing.spawnFn).resume(options());
      const hanging = fakeSpawn(() => {
        // Never exits on its own.
      });
      await runtimeWith(hanging.spawnFn, { ...config, timeoutMs: 50 }).fork(options());
      const broken = fakeSpawn((child) => child.emit("error", new Error("spawn claude ENOENT")));
      await runtimeWith(broken.spawnFn).start({ cwd, prompt: "Hi", tools: [] });
      for (const { calls } of [ok, failing, hanging, broken]) {
        expect(existsSync(dirname(valueAfter(calls[0].args, "--settings")))).toBe(false);
      }
      expect(runRootEntries()).toEqual([]);
    });

    it("removes the sandbox placeholders a run left, on success and timeout, as warnings", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      // A child that leaves the scrub's zero-byte mount points (S1 C18).
      const leaves = (child: FakeChild, call: SpawnCall) => {
        writeFileSync(join(homeDir, ".bash_profile"), "");
        writeFileSync(join(String(call.options.cwd), ".env"), "");
        mkdirSync(join(String(call.options.cwd), "node_modules/.bin"), { recursive: true });
        return child;
      };
      const expected = [
        `removed sandbox placeholder ${join(homeDir, ".bash_profile")}`,
        `removed sandbox placeholder ${join(cwd, ".env")}`,
        `removed sandbox placeholder ${join(cwd, "node_modules/.bin")}`,
        `removed sandbox placeholder ${join(cwd, "node_modules")}`,
      ];
      const ok = fakeSpawn((child, call) => leaves(child, call).exit(0, fixtureStdout));
      const done = await runtimeWith(ok.spawnFn).fork(options({ rules: ["Bash(x)"] }));
      expect(done).toMatchObject({ isError: false, warnings: expected });
      const hanging = fakeSpawn((child, call) => {
        leaves(child, call); // and never exits on its own
      });
      const timedOut = await runtimeWith(hanging.spawnFn, { ...config, timeoutMs: 50 }).start({
        cwd,
        prompt: "Hi",
        tools: ["Write"],
      });
      expect(timedOut).toMatchObject({ errorKind: "timeout", warnings: expected });
      for (const path of [
        join(homeDir, ".bash_profile"),
        join(cwd, ".env"),
        join(cwd, "node_modules"),
      ]) {
        expect(existsSync(path)).toBe(false);
      }
    });

    it("removes the placeholders a read-only run or a judge left too, each on stderr as well", async () => {
      // They appear at startup, from the scrub variable alone, whatever the tools (S1 C18).
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const { spawnFn } = fakeSpawn((child, call) => {
        writeFileSync(join(homeDir, ".bash_profile"), "");
        writeFileSync(join(String(call.options.cwd), ".env"), "");
        child.exit(0, fixtureStdout);
      });
      const runtime = runtimeWith(spawnFn);
      const home = `removed sandbox placeholder ${join(homeDir, ".bash_profile")}`;
      const fork = await runtime.fork(options());
      expect(fork.warnings).toEqual([home, `removed sandbox placeholder ${join(cwd, ".env")}`]);
      const judge = await runtime.judge({ systemPrompt: "s", prompt: "p", jsonSchema: {} });
      expect(judge.warnings).toEqual([
        home,
        expect.stringMatching(/^removed sandbox placeholder \/.*\/judge-[^/]+\/\.env$/),
      ]);
      const written = stderr.mock.calls.map(([chunk]) => String(chunk));
      stderr.mockRestore();
      expect(written).toEqual([...fork.warnings, ...judge.warnings].map((w) => `sibyl: ${w}\n`));
      expect(existsSync(join(homeDir, ".bash_profile"))).toBe(false);
      expect(existsSync(join(cwd, ".env"))).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)(
      "resolves, still sweeping, when the run dir cannot be removed",
      async () => {
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        let locked = "";
        const { spawnFn } = fakeSpawn((child, call) => {
          // A dir in the run dir that its owner cannot empty: rmSync throws EACCES.
          locked = join(dirname(valueAfter(call.args, "--settings")), "locked");
          mkdirSync(locked);
          writeFileSync(join(locked, "file"), "");
          chmodSync(locked, 0o500);
          mkdirSync(join(cwd, ".claude/.cc-writes"), { recursive: true });
          writeFileSync(join(homeDir, ".bash_profile"), "");
          child.exit(0, fixtureStdout);
        });
        try {
          const result = await runtimeWith(spawnFn).start({ cwd, prompt: "Hi", tools: ["Write"] });
          expect(result).toMatchObject({ isError: false });
          expect(result.warnings).toEqual([
            expect.stringMatching(/^could not remove run dir .*EACCES/),
            `removed sandbox placeholder ${join(homeDir, ".bash_profile")}`,
          ]);
          expect(existsSync(join(cwd, ".claude"))).toBe(false);
          expect(existsSync(join(homeDir, ".bash_profile"))).toBe(false);
          expect(stderr).toHaveBeenCalledTimes(2);
        } finally {
          stderr.mockRestore();
          if (locked) chmodSync(locked, 0o700);
        }
      },
    );

    it("keeps placeholder-named files that were there before a run", async () => {
      writeFileSync(join(homeDir, ".bash_profile"), "");
      writeFileSync(join(cwd, ".env"), "");
      const { spawnFn } = fakeSpawn();
      const runtime = runtimeWith(spawnFn);
      expect((await runtime.fork(options())).warnings).toEqual([]);
      expect(
        (await runtime.judge({ systemPrompt: "s", prompt: "p", jsonSchema: {} })).warnings,
      ).toEqual([]);
      expect(existsSync(join(homeDir, ".bash_profile"))).toBe(true);
      expect(existsSync(join(cwd, ".env"))).toBe(true);
    });

    it("resolves a run whose sandbox is unavailable as an error, and spawns nothing", async () => {
      const { calls, spawnFn } = fakeSpawn();
      const result = await runtimeWith(spawnFn, config, { sandbox: () => UNAVAILABLE }).fork(
        options({ rules: ["Bash(x)"] }),
      );
      expect(result).toMatchObject({
        isError: true,
        errorKind: "sandbox-unavailable",
        warnings: [],
      });
      expect(result.errorMessage).toMatch(/^sandbox unavailable \(socat not installed\)/);
      expect(calls).toEqual([]);
      expect(runRootEntries()).toEqual([]);
    });

    it("never detects the sandbox for a run without Bash", async () => {
      const sandbox = vi.fn(() => AVAILABLE);
      const { spawnFn } = fakeSpawn();
      const runtime = runtimeWith(spawnFn, config, { sandbox });
      await runtime.fork(options());
      await runtime.discard("fork-1");
      expect(sandbox).not.toHaveBeenCalled();
    });

    it("resolves a run whose settings cannot be prepared as a failure", async () => {
      writeFileSync(join(claudeDir, "settings.json"), "{ not json");
      const { calls, spawnFn } = fakeSpawn();
      const result = await runtimeWith(spawnFn).resume(options());
      expect(result).toMatchObject({
        isError: true,
        errorKind: "failed",
        errorMessage: `invalid settings file: ${join(claudeDir, "settings.json")}`,
      });
      expect(calls).toEqual([]);
    });

    it("resolves a judge whose private dir cannot be made as a failure", async () => {
      const { calls, spawnFn } = fakeSpawn();
      // A file where the run root should be: no dir can be made under it.
      mkdirSync(dirname(runRoot()), { recursive: true });
      writeFileSync(runRoot(), "");
      const result = await runtimeWith(spawnFn).judge({
        systemPrompt: "s",
        prompt: "p",
        jsonSchema: {},
      });
      expect(result).toMatchObject({ isError: true, errorKind: "failed", sessionId: "" });
      expect(result.errorMessage).toContain("unsafe temp root");
      expect(calls).toEqual([]);
    });
  });

  describe("timeouts and aborts", () => {
    it("SIGTERMs the child after timeoutMs and reports a timeout", async () => {
      const { calls, spawnFn } = fakeSpawn(() => {
        // Never exits on its own.
      });
      const result = await runtimeWith(spawnFn, { ...config, timeoutMs: 50 }).fork(options());
      expect(result).toMatchObject({
        isError: true,
        errorKind: "timeout",
        errorMessage: "timed out after 50 ms",
      });
      expect(calls[0].child.signals).toEqual(["SIGTERM"]);
      // The fork's id was chosen up front, so the caller can discard what the killed fork wrote.
      expect(result.sessionId).toBe(valueAfter(calls[0].args, "--session-id"));
    });

    it("a per-call timeoutMs overrides the configured one", async () => {
      const { spawnFn } = fakeSpawn(() => {
        // Never exits on its own.
      });
      const result = await runtimeWith(spawnFn).resume(options({ timeoutMs: 30 }));
      expect(result).toMatchObject({ errorKind: "timeout", errorMessage: "timed out after 30 ms" });
    });

    it("SIGKILLs a child that outlives the grace period after SIGTERM", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { calls, spawnFn } = fakeSpawn(() => {
          // Never exits on its own.
        });
        // A child that ignores SIGTERM: a kill does not close it.
        const stubborn: SpawnFn = (command, args, opts) => {
          const child = spawnFn(command, args, opts);
          (child as unknown as FakeChild).closesOnKill = false;
          return child;
        };
        let settled = false;
        const pending = runtimeWith(stubborn, { ...config, timeoutMs: 50 })
          .fork(options())
          .then((result) => {
            settled = true;
            return result;
          });
        await vi.advanceTimersByTimeAsync(50);
        expect(calls[0].child.signals).toEqual(["SIGTERM"]);
        await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 10);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(10);
        expect(calls[0].child.signals).toEqual(["SIGTERM", "SIGKILL"]);
        expect(await pending).toMatchObject({ errorKind: "timeout" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("an abort of the signal kills the child and reports aborted", async () => {
      const controller = new AbortController();
      const { calls, spawnFn } = fakeSpawn(() => controller.abort());
      const result = await runtimeWith(spawnFn).resume(options({ signal: controller.signal }));
      expect(result).toMatchObject({
        isError: true,
        errorKind: "aborted",
        errorMessage: "aborted",
      });
      expect(calls[0].child.signals).toEqual(["SIGTERM"]);
    });

    it("an already-aborted signal spawns nothing and makes no run dir", async () => {
      const controller = new AbortController();
      controller.abort();
      const { calls, spawnFn } = fakeSpawn();
      const runtime = runtimeWith(spawnFn);
      const signal = controller.signal;
      const results = [
        await runtime.fork(options({ signal })),
        await runtime.start({ cwd, prompt: "Hi", tools: [], signal }),
        await runtime.judge({ systemPrompt: "s", prompt: "p", jsonSchema: {}, signal }),
      ];
      for (const result of results) {
        expect(result).toMatchObject({ isError: true, errorKind: "aborted" });
      }
      expect(calls).toEqual([]);
      expect(runRootEntries()).toEqual([]);
    });

    describe("with a real process group", () => {
      let script: string;
      let pidFile: string;

      beforeEach(() => {
        pidFile = join(tmp, "sleep.pid");
        script = join(tmp, "fake-claude.sh");
        writeFileSync(script, `#!/bin/sh\nsleep 300 &\necho $! > '${pidFile}'\nwait\n`);
        chmodSync(script, 0o755);
      });

      /** The real spawn, remembering each child's pid. */
      function recordingSpawn() {
        const pids: number[] = [];
        const spawnFn: SpawnFn = (command, args, opts) => {
          const child = spawn(command, args, opts);
          if (child.pid !== undefined) pids.push(child.pid);
          return child;
        };
        return { pids, spawnFn };
      }

      async function expectGroupGone(pids: number[]) {
        expect(await waitFor(() => existsSync(pidFile), 1000)).toBe(true);
        const sleepPid = Number(readFileSync(pidFile, "utf8").trim());
        expect(pids).toHaveLength(1);
        const gone = await waitFor(() => !alive(pids[0]) && !alive(sleepPid), KILL_GRACE_MS + 1000);
        if (!gone) {
          // Leave nothing behind, even when the test fails.
          for (const pid of [pids[0], sleepPid]) if (alive(pid)) process.kill(pid, "SIGKILL");
        }
        expect(gone).toBe(true);
      }

      it("an abort kills the script and its background sleep", async () => {
        const { pids, spawnFn } = recordingSpawn();
        const controller = new AbortController();
        const runtime = runtimeWith(spawnFn, { ...config, claudeBin: script });
        const pending = runtime.fork(options({ signal: controller.signal }));
        await waitFor(() => existsSync(pidFile), 1000);
        setTimeout(() => controller.abort(), 200);
        const result = await pending;
        expect(result).toMatchObject({ isError: true, errorKind: "aborted" });
        await expectGroupGone(pids);
      }, 15_000);

      it("a timeout kills the script and its background sleep", async () => {
        const { pids, spawnFn } = recordingSpawn();
        const runtime = runtimeWith(spawnFn, { ...config, claudeBin: script });
        const result = await runtime.resume(options({ timeoutMs: 200 }));
        expect(result).toMatchObject({ isError: true, errorKind: "timeout" });
        await expectGroupGone(pids);
      }, 15_000);

      describe("a grandchild that ignores SIGTERM, with its stdio detached", () => {
        let grandchildFile: string;

        /**
         * A fake claude that starts such a grandchild, waits until it has set its trap and
         * written its own pid, then runs `tail`.
         */
        function writeScript(tail: string) {
          grandchildFile = join(tmp, "grandchild.pid");
          writeFileSync(
            script,
            [
              "#!/bin/sh",
              `sh -c 'trap "" TERM; echo $$ > "$0.tmp" && mv "$0.tmp" "$0"; exec sleep 60' '${grandchildFile}' </dev/null >/dev/null 2>&1 &`,
              `while [ ! -s '${grandchildFile}' ]; do sleep 0.02; done`,
              tail,
              "",
            ].join("\n"),
          );
        }

        const grandchildReady = () => waitFor(() => existsSync(grandchildFile), 2000);

        /** The grandchild dies within a second of the result, long before KILL_GRACE_MS. */
        async function expectGrandchildGone(pids: number[]) {
          expect(await grandchildReady()).toBe(true);
          const pid = Number(readFileSync(grandchildFile, "utf8").trim());
          expect(pid).toBeGreaterThan(0);
          const gone = await waitFor(() => !alive(pid) && !alive(pids[0]), 1000);
          if (alive(pid)) process.kill(pid, "SIGKILL");
          expect(gone).toBe(true);
        }

        it("is killed with the group when the run times out", async () => {
          writeScript("wait");
          const { pids, spawnFn } = recordingSpawn();
          const runtime = runtimeWith(spawnFn, { ...config, claudeBin: script });
          const started = Date.now();
          const result = await runtime.resume(options({ timeoutMs: 500 }));
          expect(result).toMatchObject({ isError: true, errorKind: "timeout" });
          expect(Date.now() - started).toBeLessThan(KILL_GRACE_MS);
          await expectGrandchildGone(pids);
        }, 15_000);

        it("is killed with the group when the run is aborted", async () => {
          writeScript("wait");
          const { pids, spawnFn } = recordingSpawn();
          const controller = new AbortController();
          const runtime = runtimeWith(spawnFn, { ...config, claudeBin: script });
          const pending = runtime.fork(options({ signal: controller.signal }));
          await grandchildReady();
          controller.abort();
          expect(await pending).toMatchObject({ isError: true, errorKind: "aborted" });
          await expectGrandchildGone(pids);
        }, 15_000);

        it("is killed with the group when the child exits normally", async () => {
          writeScript(`cat > /dev/null; printf '%s' '${fixtureStdout.replaceAll("\n", "")}'`);
          const { pids, spawnFn } = recordingSpawn();
          const runtime = runtimeWith(spawnFn, { ...config, claudeBin: script });
          const result = await runtime.resume(options());
          expect(result).toMatchObject({ isError: false, errorKind: null });
          await expectGrandchildGone(pids);
        }, 15_000);

        it("is killed by killAllChildren, with a child that ignores SIGTERM too", async () => {
          const ready = join(tmp, "child.ready");
          writeScript(`trap '' TERM; echo ready > '${ready}'; wait`);
          const { pids, spawnFn } = recordingSpawn();
          const runtime = runtimeWith(spawnFn, { ...config, claudeBin: script });
          const pending = runtime.resume(options());
          expect(await waitFor(() => existsSync(ready), 2000)).toBe(true);
          expect(liveChildGroups()).toEqual(pids);
          killAllChildren();
          await expectGrandchildGone(pids);
          expect(await pending).toMatchObject({ isError: true });
          expect(liveChildGroups()).toEqual([]);
          expect(() => killAllChildren()).not.toThrow();
        }, 15_000);

        it("leaves the live set when its run closes normally", async () => {
          const go = join(tmp, "go");
          writeScript(
            `cat > /dev/null; while [ ! -e '${go}' ]; do sleep 0.02; done; printf '%s' '${fixtureStdout.replaceAll("\n", "")}'`,
          );
          const { pids, spawnFn } = recordingSpawn();
          const runtime = runtimeWith(spawnFn, { ...config, claudeBin: script });
          const pending = runtime.resume(options());
          expect(await grandchildReady()).toBe(true);
          expect(liveChildGroups()).toEqual(pids);
          writeFileSync(go, "");
          expect(await pending).toMatchObject({ isError: false, errorKind: null });
          expect(liveChildGroups()).toEqual([]);
          await expectGrandchildGone(pids);
        }, 15_000);
      });
    });
  });

  describe("results", () => {
    it("parses the CLI's JSON result", async () => {
      const { spawnFn } = fakeSpawn();
      const result = await runtimeWith(spawnFn).fork(options());
      expect(result).toMatchObject({
        sessionId: "00000000-0000-4000-8000-000000000042",
        text: '{"word":"PELICAN-42"}',
        structured: { word: "PELICAN-42" },
        usage: { input: 6, cacheRead: 18240, cacheCreation: 2777, output: 31 },
        isError: false,
        errorMessage: null,
        errorKind: null,
        permissionDenials: [],
        warnings: [],
      });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it("gives structured: null when the result has no structured output", async () => {
      const { structured_output: _, ...plain } = JSON.parse(fixtureStdout);
      const { spawnFn } = fakeSpawn((child) => child.exit(0, JSON.stringify(plain)));
      const result = await runtimeWith(spawnFn).resume(options());
      expect(result.structured).toBeNull();
      expect(result.isError).toBe(false);
    });

    it("reads the permission denials", async () => {
      const denied = {
        ...JSON.parse(fixtureStdout),
        permission_denials: [
          { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "touch x" } },
        ],
      };
      const { spawnFn } = fakeSpawn((child) => child.exit(0, JSON.stringify(denied)));
      const result = await runtimeWith(spawnFn).resume(options());
      expect(result.permissionDenials).toEqual([{ tool: "Bash", input: { command: "touch x" } }]);
    });

    it("reports a full context as context-full", async () => {
      const full =
        '{"is_error":true,"result":"Prompt is too long","terminal_reason":"blocking_limit","session_id":"f"}';
      const { spawnFn } = fakeSpawn((child) => child.exit(1, full));
      const result = await runtimeWith(spawnFn).resume(options());
      expect(result).toMatchObject({
        isError: true,
        errorKind: "context-full",
        errorMessage: "Prompt is too long",
      });
    });

    it("reports a reply that never matched the schema as no-structured-output", async () => {
      // The result subtype and text of Claude Code 2.1.341 when the StructuredOutput retries run out.
      const none = JSON.stringify({
        type: "result",
        subtype: "error_max_structured_output_retries",
        is_error: true,
        result: "Failed to provide valid structured output after maximum retries",
        session_id: "fork-9",
      });
      const { spawnFn } = fakeSpawn((child) => child.exit(1, none));
      const result = await runtimeWith(spawnFn).resume(options({ jsonSchema: { type: "object" } }));
      expect(result).toMatchObject({
        sessionId: "fork-9",
        structured: null,
        isError: true,
        errorKind: "no-structured-output",
        errorMessage: "Failed to provide valid structured output after maximum retries",
      });
    });

    it("keeps other failures as failed when their text mentions structured output", async () => {
      const other = JSON.stringify({
        subtype: "error_during_execution",
        is_error: true,
        result: "Failed to provide valid structured output after maximum retries",
        session_id: "fork-9",
      });
      const { spawnFn } = fakeSpawn((child) => child.exit(1, other));
      expect((await runtimeWith(spawnFn).resume(options())).errorKind).toBe("failed");
    });

    it("reports Prompt is too long as context-full even without a terminal reason", async () => {
      const full = '{"is_error":true,"result":"Prompt is too long","session_id":"f"}';
      const { spawnFn } = fakeSpawn((child) => child.exit(1, full));
      expect((await runtimeWith(spawnFn).resume(options())).errorKind).toBe("context-full");
    });

    it("reports a CLI that refuses to start without its sandbox as sandbox-unavailable", async () => {
      const stderr =
        "Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing: socat not installed";
      const { spawnFn } = fakeSpawn((child) => child.exit(1, "", stderr));
      const result = await runtimeWith(spawnFn).resume(options({ rules: ["Bash(x)"] }));
      expect(result).toMatchObject({ isError: true, errorKind: "sandbox-unavailable" });
    });

    it("reports any other error as failed", async () => {
      const { spawnFn } = fakeSpawn((child) => child.exit(1, "", "crashed"));
      const result = await runtimeWith(spawnFn).resume(options());
      expect(result).toMatchObject({ isError: true, errorKind: "failed", errorMessage: "crashed" });
    });

    it("reports a non-zero exit with the last 500 characters of stderr", async () => {
      const stderr = `${"x".repeat(600)}${"y".repeat(500)}`;
      const { spawnFn } = fakeSpawn((child) => child.exit(1, "", stderr));
      const result = await runtimeWith(spawnFn).resume(options());
      expect(result.isError).toBe(true);
      expect(result.errorMessage).toBe("y".repeat(500));
    });

    it("reports unparseable stdout as an error", async () => {
      const { spawnFn } = fakeSpawn((child) => child.exit(0, "not json", "boom"));
      const result = await runtimeWith(spawnFn).resume(options());
      expect(result).toMatchObject({ isError: true, errorMessage: "boom", errorKind: "failed" });
    });

    it("reports a result marked is_error, using its text when stderr is empty", async () => {
      const failed = { ...JSON.parse(fixtureStdout), is_error: true, result: "Not logged in" };
      const { spawnFn } = fakeSpawn((child) => child.exit(1, JSON.stringify(failed)));
      const result = await runtimeWith(spawnFn).resume(options());
      expect(result.isError).toBe(true);
      expect(result.errorMessage).toBe("Not logged in");
    });

    it("reports a process that cannot start", async () => {
      const { spawnFn } = fakeSpawn((child) =>
        child.emit("error", new Error("spawn claude ENOENT")),
      );
      const result = await runtimeWith(spawnFn).fork(options());
      expect(result).toMatchObject({
        isError: true,
        errorMessage: "spawn claude ENOENT",
        errorKind: "failed",
      });
    });

    it("reports the id it chose for a fork that failed before printing one, never the window's", async () => {
      const { calls, spawnFn } = fakeSpawn((child) => child.exit(1, "", "crashed"));
      const runtime = runtimeWith(spawnFn);
      const forked = await runtime.fork(options());
      expect(forked.sessionId).toBe(valueAfter(calls[0].args, "--session-id"));
      expect(forked.sessionId).not.toBe("win-1");
      expect((await runtime.resume(options({ sessionId: "fork-1" }))).sessionId).toBe("fork-1");
    });

    it("fails a fork that reports the source session's id, and never returns that id", async () => {
      const notForked = { ...JSON.parse(fixtureStdout), session_id: "win-1" };
      const { spawnFn } = fakeSpawn((child) => child.exit(0, JSON.stringify(notForked)));
      const result = await runtimeWith(spawnFn).fork(options());
      expect(result).toMatchObject({
        sessionId: "",
        isError: true,
        errorKind: "failed",
        errorMessage: "the fork reported the source session's id: win-1",
      });
    });
  });

  describe("discard", () => {
    let projectDir: string;
    let sessionEnv: string;

    beforeEach(() => {
      projectDir = join(claudeDir, "projects", "-repo-a");
      sessionEnv = join(claudeDir, "session-env");
      mkdirSync(join(projectDir, "fork-9", "tool-results"), { recursive: true });
      writeFileSync(join(projectDir, "fork-9.jsonl"), "{}\n");
      writeFileSync(join(projectDir, "fork-9", "tool-results", "r.txt"), "output");
      writeFileSync(join(projectDir, "keep.jsonl"), "{}\n");
      for (const id of ["fork-9", "keep", "gone-1"]) {
        mkdirSync(join(sessionEnv, id), { recursive: true });
        writeFileSync(join(sessionEnv, id, "env.sh"), "");
      }
    });

    const runtime = () => new ClaudeCliRuntime(config, undefined, iso);

    it("deletes the session's transcript, its session dir and its session-env, nothing else", async () => {
      await runtime().discard("fork-9");
      expect(existsSync(join(projectDir, "fork-9.jsonl"))).toBe(false);
      expect(existsSync(join(projectDir, "fork-9"))).toBe(false);
      expect(existsSync(join(sessionEnv, "fork-9"))).toBe(false);
      expect(existsSync(join(projectDir, "keep.jsonl"))).toBe(true);
      expect(existsSync(join(sessionEnv, "keep"))).toBe(true);
    });

    it("removes the project dir once its last transcript is gone", async () => {
      rmSync(join(projectDir, "keep.jsonl"));
      await runtime().discard("fork-9");
      expect(existsSync(projectDir)).toBe(false);
      expect(existsSync(join(claudeDir, "projects"))).toBe(true);
    });

    it("removes the session-env entry of a session whose transcript is already gone", async () => {
      await runtime().discard("gone-1");
      expect(existsSync(join(sessionEnv, "gone-1"))).toBe(false);
      expect(existsSync(join(projectDir, "keep.jsonl"))).toBe(true);
    });

    it("is a no-op for a session with no transcript and no session-env", async () => {
      await expect(runtime().discard("missing")).resolves.toBeUndefined();
      expect(existsSync(join(projectDir, "keep.jsonl"))).toBe(true);
    });

    it("ignores ids that are not plain session ids", async () => {
      const r = runtime();
      await r.discard("../-repo-a/keep");
      await r.discard("../session-env");
      await r.discard("");
      expect(existsSync(join(projectDir, "keep.jsonl"))).toBe(true);
      expect(readdirSync(sessionEnv).sort()).toEqual(["fork-9", "gone-1", "keep"]);
    });
  });

  describe("attachCommand", () => {
    it("changes to the single-quoted cwd and resumes the session", () => {
      expect(new ClaudeCliRuntime(config, undefined, iso).attachCommand("abc", "/it's/here")).toBe(
        "cd '/it'\\''s/here' && claude --resume abc",
      );
    });

    it("refuses a session id that is not a plain id", () => {
      expect(() =>
        new ClaudeCliRuntime(config, undefined, iso).attachCommand("abc; rm -rf ~", "/repo"),
      ).toThrow("not a session id: abc; rm -rf ~");
    });
  });
});
