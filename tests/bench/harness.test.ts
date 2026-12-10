import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SEED, SPECIALISTS } from "../../bench/src/core/types";
import { nodePrefix } from "../../bench/src/fixture/run-tests";
import { generate } from "../../bench/src/generate";
import { wireBenchServer } from "../../bench/src/harness/mcp-server";
import {
  DEFAULT_COST_WEIGHTS,
  fileSink,
  isUsageLimit,
  type MeterEntry,
  MeteredRuntime,
  type MeterTag,
  sameAttempt,
  sumUsage,
  weightedCost,
} from "../../bench/src/harness/meter";
import {
  benchRuntimes,
  COORDINATOR_ALLOW,
  EFFORT,
  incarnationConfig,
  LIMITS,
  layoutEnv,
  MCP_SERVER_ENTRY,
  mcpConfigJson,
  QUESTION_RULES,
  QUESTION_TOOLS,
  roleConfig,
  TASK_RULES,
  TASK_TOOLS,
} from "../../bench/src/harness/runtimes";
import { benchSpawn } from "../../bench/src/harness/spawn";
import {
  armDenies,
  ensureRunDirs,
  ROLES,
  type RunLayout,
  runLayout,
} from "../../bench/src/run/layout";
import { scopeFor } from "../../bench/src/run/scope";
import { readJsonl } from "../../bench/src/run/state";
import { Broker } from "../../src/broker/broker";
import { DEFAULT_CONFIG, loadConfig } from "../../src/core/config";
import { indexDbPath } from "../../src/core/paths";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";
import { createServer } from "../../src/mcp/server";
import { Registrar } from "../../src/register/register";
import { ClaudeCliRuntime, type SpawnFn } from "../../src/runtime/claude-cli";
import { READ_TOOLS } from "../../src/runtime/types";
import { FakeRuntime } from "../helpers/fake-runtime";
import { fakeSpawn, fixtureStdout } from "../helpers/fake-spawn";
import { commit, initRepo } from "../helpers/git-repo";
import { realHome } from "../helpers/live-home";
import { makeWindow } from "../helpers/windows";

const REPO = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const AVAILABLE = { available: true, reason: null };
const valueAfter = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];
const corpus = generate(DEFAULT_SEED);
const pilot = scopeFor("pilot", corpus);

let tmp: string;
let fakeHome: string;
let l: RunLayout;
/** The isolation a runtime gets in these tests: a temp home and Sibyl home, never the real ones. */
let iso: {
  home: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  sandbox: () => typeof AVAILABLE;
  tmpRoot: string;
};

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-harness-")));
  fakeHome = join(tmp, "real-home");
  mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
  mkdirSync(join(fakeHome, "sibyl-bench-results/pilot-1"), { recursive: true });
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  initRepo(repo);
  commit(repo);
  l = runLayout("pilot-1", { realHome: fakeHome, base: join(tmp, "base"), repoRoot: repo });
  ensureRunDirs(l);
  const liveHome = join(l.liveRoot, "home");
  const runs = mkdtempSync("/tmp/bh-");
  iso = {
    home: l.sibylHome,
    env: {
      PATH: process.env.PATH,
      HOME: liveHome,
      SIBYL_HOME: l.sibylHome,
      CLAUDE_CONFIG_DIR: join(liveHome, ".claude"),
      SIBYL_INCARNATION: "1",
    },
    homeDir: liveHome,
    sandbox: () => AVAILABLE,
    tmpRoot: runs,
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(iso.tmpRoot, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

describe("benchSpawn", () => {
  it("benchSpawn patches settings, env and args before the inner spawn, and refuses unsafe flags", () => {
    const settingsPath = join(tmp, "settings.json");
    // Written like prepareRun's.
    const written = {
      permissions: { allow: ["Bash"], deny: ["Read(//secret)"] },
      autoCompactEnabled: false,
    };
    writeFileSync(settingsPath, `${JSON.stringify(written, null, 2)}\n`, { mode: 0o600 });
    const seen: Array<{
      command: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
      settings: typeof written;
    }> = [];
    const fake = fakeSpawn();
    const inner: SpawnFn = (command, args, options) => {
      seen.push({
        command,
        args,
        env: options.env ?? {},
        settings: JSON.parse(readFileSync(settingsPath, "utf8")),
      });
      return fake.spawnFn(command, args, options);
    };
    const wrapped = benchSpawn(
      {
        settings: { autoCompactEnabled: true },
        dropEnv: ["DISABLE_COMPACT"],
        setEnv: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "250000" },
      },
      inner,
    );
    const env = { HOME: "/h", DISABLE_COMPACT: "1", SIBYL_INCARNATION: "1" };
    wrapped("claude", ["-p", "--settings", settingsPath], { env });
    const [call] = seen;
    expect(call.settings.autoCompactEnabled).toBe(true);
    expect(call.settings.permissions).toEqual(written.permissions);
    expect(call.env).not.toHaveProperty("DISABLE_COMPACT");
    expect(call.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("250000");
    expect(call.env.SIBYL_INCARNATION).toBe("1");
    expect(call.args).toEqual(["-p", "--settings", settingsPath]);
    expect(env.DISABLE_COMPACT).toBe("1");
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);

    for (const flag of [
      "--bare",
      "--dangerously-skip-permissions",
      "--allow-dangerously-skip-permissions",
      "--bare=1",
    ]) {
      expect(() => wrapped("claude", ["-p", flag], { env: {} }), flag).toThrow(
        new RegExp(flag.split("=")[0]),
      );
    }
    expect(() => wrapped("claude", ["-p"], { env: {} })).toThrow(/no --settings file to patch/);
    expect(seen).toHaveLength(1);

    const coordinator = benchSpawn(
      {
        settings: { allow: COORDINATOR_ALLOW },
        dropEnv: ["SIBYL_INCARNATION"],
        setEnv: { SIBYL_HOME: "/sh", MCP_TOOL_TIMEOUT: "1800000" },
        mcpConfig: "/coord/r1-perf-K1.mcp.json",
      },
      inner,
    );
    coordinator("claude", ["-p", `--settings=${settingsPath}`], { env });
    expect(seen[1].settings.permissions.allow).toEqual(["Bash", ...COORDINATOR_ALLOW]);
    expect(seen[1].settings.autoCompactEnabled).toBe(true);
    expect(seen[1].args).toEqual([
      "-p",
      `--settings=${settingsPath}`,
      "--mcp-config",
      "/coord/r1-perf-K1.mcp.json",
    ]);
    expect(seen[1].env).not.toHaveProperty("SIBYL_INCARNATION");
    expect(seen[1].env).toMatchObject({ SIBYL_HOME: "/sh", MCP_TOOL_TIMEOUT: "1800000" });
  });

  it("refuses an env key outside the allowlist when it is built", () => {
    const inner = fakeSpawn().spawnFn;
    for (const key of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
      "HOME",
    ]) {
      expect(() => benchSpawn({ setEnv: { [key]: "x" } as never }, inner), key).toThrow(
        new RegExp(`env key ${key} is not allowed`),
      );
    }
    expect(() => benchSpawn({ dropEnv: ["HOME" as never] }, inner)).toThrow(
      /env key HOME is not allowed/,
    );
  });

  it("through ClaudeCliRuntime + fakeSpawn: the coordinator child has --mcp-config, --restricted and --strict-mcp-config, and no SIBYL_INCARNATION", async () => {
    const cwd = l.ws.question("A", 1, "perf-K1");
    mkdirSync(cwd, { recursive: true });
    let settings: { permissions: { allow: string[] }; autoCompactEnabled: boolean } | undefined;
    const fake = fakeSpawn((child, call) => {
      settings = JSON.parse(readFileSync(valueAfter(call.args, "--settings"), "utf8"));
      child.exit(0, fixtureStdout);
    });
    const spawn = benchSpawn(
      {
        settings: { allow: COORDINATOR_ALLOW },
        dropEnv: ["SIBYL_INCARNATION"],
        setEnv: { SIBYL_HOME: l.sibylHome, MCP_TOOL_TIMEOUT: "1800000" },
        mcpConfig: join(l.coord, "r1-perf-K1.mcp.json"),
      },
      fake.spawnFn,
    );
    const runtime = new ClaudeCliRuntime(roleConfig(l, "coordinator", cwd), spawn, iso);
    const result = await runtime.start({
      cwd,
      prompt: "Which index?",
      tools: QUESTION_TOOLS,
      rules: QUESTION_RULES,
      claudeMd: false,
    });
    expect(result.isError).toBe(false);
    const [call] = fake.calls;
    expect(call.args).toContain("--restricted");
    expect(call.args).toContain("--strict-mcp-config");
    expect(valueAfter(call.args, "--mcp-config")).toBe(join(l.coord, "r1-perf-K1.mcp.json"));
    expect(valueAfter(call.args, "--effort")).toBe("medium");
    expect(valueAfter(call.args, "--max-turns")).toBe("40");
    expect(valueAfter(call.args, "--model")).toBe("claude-opus-5-5");
    expect(call.args).not.toContain("--bare");
    expect(call.options.env).not.toHaveProperty("SIBYL_INCARNATION");
    expect(call.options.env).toMatchObject({ MCP_TOOL_TIMEOUT: "1800000", DISABLE_COMPACT: "1" });
    expect(settings?.autoCompactEnabled).toBe(false);
    expect(settings?.permissions.allow).toEqual(["Bash", ...COORDINATOR_ALLOW]);
  });
});

describe("MeteredRuntime", () => {
  const usage = { input: 3, cacheRead: 1000, cacheCreation: 200, output: 50 };
  const tag: MeterTag = { phase: "answer", arm: "C", rep: 1, id: "perf-K1", attempt: "a1" };

  it("MeteredRuntime records usage, duration and errors under the active tag; discard is not metered", async () => {
    const inner = new FakeRuntime();
    inner.script("start", { usage, durationMs: 1200 });
    inner.fail("resume", "You've hit your usage limit · resets 5pm");
    const entries: MeterEntry[] = [];
    const m = new MeteredRuntime(inner, (e) => entries.push(e));
    await m.start({ cwd: "/w", prompt: "p", tools: [] });
    await m.withTag(tag, async () => {
      await m.resume({ sessionId: "s-1", cwd: "/w", prompt: "p", tools: [] });
    });
    await m.judge({ systemPrompt: "s", prompt: "p", jsonSchema: {} });
    await m.discard("s-1");
    expect(m.attachCommand("s-1", "/w")).toBe("fake-attach s-1 in /w");
    expect(entries.map(({ at: _, ...e }) => e)).toEqual([
      {
        phase: "build",
        method: "start",
        sessionId: "start-1",
        usage,
        durationMs: 1200,
        isError: false,
        errorKind: null,
        errorMessage: null,
      },
      {
        ...tag,
        method: "resume",
        sessionId: "s-1",
        usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
        durationMs: 0,
        isError: true,
        errorKind: "failed",
        errorMessage: "You've hit your usage limit · resets 5pm",
      },
      {
        phase: "build",
        method: "judge",
        sessionId: "",
        usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
        durationMs: 0,
        isError: false,
        errorKind: null,
        errorMessage: null,
      },
    ]);
    for (const e of entries) expect(Number.isNaN(Date.parse(e.at))).toBe(false);
    expect(inner.calls.map((c) => c.method)).toEqual(["start", "resume", "judge", "discard"]);
  });

  it("restores the tag after work that throws, and meters a call that throws before rethrowing", async () => {
    const inner = new FakeRuntime();
    inner.fork = () => Promise.reject(new Error("spawn EAGAIN"));
    const entries: MeterEntry[] = [];
    const m = new MeteredRuntime(inner, (e) => entries.push(e), { phase: "register" });
    await expect(
      m.withTag(tag, () =>
        m.fork({ sessionId: "s", cwd: "/w", prompt: "p", tools: [], newSessionId: "f-1" }),
      ),
    ).rejects.toThrow(/EAGAIN/);
    expect(entries[0]).toMatchObject({
      ...tag,
      method: "fork",
      sessionId: "f-1",
      isError: true,
      errorKind: "failed",
      errorMessage: "spawn EAGAIN",
    });
    await m.start({ cwd: "/w", prompt: "p", tools: [] });
    expect(entries[1].phase).toBe("register");
  });

  it("fileSink appends one JSONL line per entry; lookups filter on the attempt (P6)", async () => {
    const path = join(tmp, "usage.jsonl");
    const m = new MeteredRuntime(new FakeRuntime().script("start", { usage }), fileSink(path), tag);
    await m.start({ cwd: "/w", prompt: "p", tools: [] });
    await m.withTag({ ...tag, attempt: "a2" }, () =>
      m.start({ cwd: "/w", prompt: "p", tools: [] }),
    );
    const rows = readJsonl<MeterEntry>(path);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ ...tag, usage });
    expect(rows.filter((e) => sameAttempt(e, { ...tag, attempt: "a2" }))).toHaveLength(1);
    expect(rows.filter((e) => sameAttempt(e, { ...tag, id: "perf-K2" }))).toHaveLength(0);
    expect(rows.filter((e) => sameAttempt(e, tag))).toEqual([rows[0]]);
  });

  it("weights, sums and recognizes a usage limit", () => {
    expect(DEFAULT_COST_WEIGHTS).toMatchObject({ input: 1, cacheRead: 0.05, output: 5 });
    // No TTL split from the CLI: the writes are weighted as unsplit, 2.0 (G6 ruling).
    expect(weightedCost(usage)).toBeCloseTo(3 + 50 + 400 + 250);
    expect(sumUsage([usage, usage])).toEqual({
      input: 6,
      cacheRead: 2000,
      cacheCreation: 400,
      output: 100,
    });
    expect(sumUsage([])).toEqual({ input: 0, cacheRead: 0, cacheCreation: 0, output: 0 });
    expect(isUsageLimit("Claude AI usage limit reached|1765000000")).toBe(true);
    // The corpus's own vocabulary: a model's text about Ferrolink's rate limit never pauses (I1).
    expect(isUsageLimit("Rate limit exceeded")).toBe(false);
    expect(isUsageLimit("timed out after 5000 ms")).toBe(false);
    expect(isUsageLimit(null)).toBe(false);
  });

  it("recognizes the CLI's and the API's wordings of a limit, an overload or a login problem (P7, I1)", () => {
    for (const message of [
      "Claude AI usage limit reached|1765000000",
      "5-hour limit reached ∙ resets 2pm",
      "Claude usage limit reached. Your limit will reset at 2pm",
      "You've hit your limit · resets 5pm",
      'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"x"}}',
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}',
      "Invalid API key · Please run /login",
      "OAuth token has expired. Please obtain a new token or refresh your existing token.",
      'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
      "Credit balance is too low",
      // F2: the wider CLI and API wordings, each in the shape the CLI or the API gives it.
      "You've hit your weekly limit · resets Mon 9am",
      "You've hit your session limit",
      "You've reached your usage limit for this period.",
      "Limit reached · resets 5pm",
      "Opus limit reached | 1765000000",
      "Weekly limit reached. Your limit will reset Monday.",
      "API Error: 500 Internal server error",
      'API Error: 503 {"type":"error","error":{"type":"api_error"}}',
      "API Error: Connection error.",
      "Connection error.",
      "API Error: Request timed out.",
      "Request timed out.",
    ]) {
      expect(isUsageLimit(message), message).toBe(true);
    }
    for (const message of [
      "claude exited with code 1",
      "API Error: 400 bad request",
      "the fork reported the source session's id: x",
      "timed out after 1800000 ms",
      // What a model writes about the service it studied: never a pause.
      "the client retries after HTTP 429 when the rate limit is exceeded",
      "Requests above the account's rate limit receive 429 with a Retry-After header.",
      "| 429 | rate_limited | Too many requests; wait for Retry-After before retrying. |",
      "The warehouse API was overloaded and returned 529; calls without a token are unauthorized.",
      "Rate limit reached for the partner key, so the job backs off.",
      // What a model may write about the service: a limit reached, a connection error, a timeout.
      "The retry budget limit reached zero, so the job gave up.",
      "A connection error from Ferrolink is retried twice; a request timed out after 30 s.",
      "Each request timed out at the gateway, which logged a connection error.",
      "HTTP 503 from the vendor is retried with backoff.",
    ]) {
      expect(isUsageLimit(message), message).toBe(false);
    }
  });

  it("no line of the corpus an arm reads or writes about looks like a limit (I1)", () => {
    const texts = [
      ...corpus.fixture.values(),
      ...SPECIALISTS.flatMap((s) => [...corpus.kb[s].values()]),
      ...corpus.questions.map((q) => `${q.question}\n${q.expected ?? ""}`),
      ...SPECIALISTS.flatMap((s) => corpus.scripts[s]),
      ...corpus.tasks.map((t) => t.prompt),
    ];
    const hits = texts
      .flatMap((text) => text.split("\n"))
      .filter((line) => isUsageLimit(line))
      .slice(0, 5);
    expect(hits).toEqual([]);
  });
});

describe("runtimes", () => {
  it("roleConfig pins the model, effort, limits and the role's deny list", () => {
    const cwd = l.ws.question("C", 1, "perf-K1");
    expect(EFFORT).toBe("medium");
    expect(roleConfig(l, "answer-C", cwd)).toEqual({
      ...DEFAULT_CONFIG,
      model: "claude-opus-5-5",
      timeoutMs: 1_800_000,
      idleMinutes: 600,
      extraArgs: ["--effort", "medium", "--max-turns", "40"],
      extraProtectedPaths: armDenies(l, "answer-C", cwd),
    });
    expect(roleConfig(l, "judge", l.root).extraArgs).toEqual(["--effort", "medium"]);
    expect(roleConfig(l, "judge", l.root).timeoutMs).toBe(300_000);
    const minutes = (m: number) => m * 60_000;
    expect(LIMITS).toEqual({
      specialist: { maxTurns: 60, timeoutMs: minutes(30) },
      generalist: { maxTurns: 60, timeoutMs: minutes(30) },
      register: { maxTurns: null, timeoutMs: minutes(20) },
      incarnation: { maxTurns: 40, timeoutMs: minutes(20) },
      coordinator: { maxTurns: 40, timeoutMs: minutes(30) },
      // Ruling P19: every question arm gets the coordinator's 30 minutes and 40 turns.
      "answer-B": { maxTurns: 40, timeoutMs: minutes(30) },
      "answer-C": { maxTurns: 40, timeoutMs: minutes(30) },
      "answer-D": { maxTurns: 40, timeoutMs: minutes(30) },
      "task-A": { maxTurns: 80, timeoutMs: minutes(45) },
      "task-B": { maxTurns: 80, timeoutMs: minutes(45) },
      "task-C": { maxTurns: 80, timeoutMs: minutes(45) },
      "task-D": { maxTurns: 80, timeoutMs: minutes(45) },
      judge: { maxTurns: null, timeoutMs: minutes(5) },
      extract: { maxTurns: null, timeoutMs: minutes(20) },
    });
    expect(Object.keys(LIMITS).sort()).toEqual([...ROLES].sort());
    expect(QUESTION_TOOLS).toEqual([...READ_TOOLS, "Bash"]);
    expect(QUESTION_RULES).toEqual(["Bash"]);
    expect(TASK_TOOLS).toEqual([...READ_TOOLS, "Bash", "Edit", "Write"]);
    expect(TASK_RULES).toEqual(["Bash", "Edit(./**)"]);
    expect(COORDINATOR_ALLOW).toEqual([
      "mcp__sibyl__find",
      "mcp__sibyl__list",
      "mcp__sibyl__status",
      "mcp__sibyl__open",
      "mcp__sibyl__ask",
      "mcp__sibyl__release",
    ]);
  });

  it("incarnationConfig is the incarnation role's config, and survives config.json", () => {
    const config = incarnationConfig(l);
    expect(config.extraArgs).toEqual(["--effort", "medium", "--max-turns", "40"]);
    expect(config.timeoutMs).toBe(1_200_000);
    for (const s of SPECIALISTS)
      expect(config.extraProtectedPaths).not.toContain(l.ws.specialist(s));
    expect(config.extraProtectedPaths).toContain(l.gen);
    expect(config.extraProtectedPaths).toContain(l.ws.generalist);
    writeFileSync(join(l.sibylHome, "config.json"), JSON.stringify(config));
    expect(loadConfig(l.sibylHome)).toEqual(config);
  });

  it("mcpConfigJson names tsx, the entry, the meter env and the live TMPDIR", () => {
    const tag: MeterTag = { phase: "answer", arm: "A", rep: 1, id: "perf-K1", attempt: "a1" };
    vi.stubEnv("TMPDIR", "/tmp/sbl-AbC123");
    expect(mcpConfigJson(l, tag)).toEqual({
      mcpServers: {
        sibyl: {
          command: join(l.repoRoot, "node_modules/.bin/tsx"),
          args: [join(l.repoRoot, "bench/src/harness/mcp-server-main.ts")],
          env: {
            SIBYL_HOME: l.sibylHome,
            SIBYL_BENCH_METER_LOG: l.files.usage,
            SIBYL_BENCH_METER_TAG: JSON.stringify(tag),
            SIBYL_BENCH_LAYOUT: JSON.stringify({
              runId: l.runId,
              base: l.base,
              realHome: l.realHome,
              repoRoot: l.repoRoot,
              sysTmp: l.sysTmp,
            }),
            // m1: the incarnations' run dirs go under the live TMPDIR, as every other child's.
            SIBYL_BENCH_LIVE_TMP: "/tmp/sbl-AbC123",
          },
        },
      },
    });
    expect(MCP_SERVER_ENTRY).toBe("bench/src/harness/mcp-server-main.ts");
    // In this repository both exist.
    const real = mcpConfigJson(runLayout("pilot-1", { realHome: fakeHome }), tag).mcpServers.sibyl;
    expect(existsSync(real.command)).toBe(true);
    expect(existsSync(real.args[0])).toBe(true);
  });

  it("benchRuntimes refuses to build outside a live env", () => {
    vi.stubEnv("HOME", realHome());
    expect(() => benchRuntimes(l, pilot)).toThrow(/refusing to start a live claude child/);
  });

  it("forRole wires each role: B compacts, A gets the MCP server, the rest run plain; all meter to usage.jsonl", async () => {
    const seen: Array<{
      args: readonly string[];
      env: NodeJS.ProcessEnv;
      settings: Record<string, unknown>;
    }> = [];
    const fake = fakeSpawn((child, call) => {
      seen.push({
        args: call.args,
        env: call.options.env ?? {},
        settings: JSON.parse(readFileSync(valueAfter(call.args, "--settings"), "utf8")),
      });
      child.exit(0, fixtureStdout);
    });
    const rt = benchRuntimes(l, pilot, { spawn: fake.spawnFn, iso });
    const start = (role: (typeof ROLES)[number], cwd: string, o = {}) => {
      mkdirSync(cwd, { recursive: true });
      return rt
        .forRole(role, cwd, o)
        .start({ cwd, prompt: "p", tools: QUESTION_TOOLS, rules: QUESTION_RULES });
    };
    const tag: MeterTag = { phase: "answer", arm: "B", rep: 1, id: "perf-K1", attempt: "x" };
    await start("answer-B", l.ws.generalist, { tag });
    await start("coordinator", l.ws.question("A", 1, "perf-K1"), {
      mcpConfig: join(l.coord, "a.mcp.json"),
    });
    await start("answer-C", l.ws.question("C", 1, "perf-K1"));
    const [b, a, c] = seen;
    expect(b.settings.autoCompactEnabled).toBe(true);
    expect(b.env).not.toHaveProperty("DISABLE_COMPACT");
    expect(b.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("250000");
    expect(b.args).not.toContain("--mcp-config");
    expect(valueAfter(a.args, "--mcp-config")).toBe(join(l.coord, "a.mcp.json"));
    expect(a.env).not.toHaveProperty("SIBYL_INCARNATION");
    expect(a.env.SIBYL_HOME).toBe(l.sibylHome);
    expect(c.settings.autoCompactEnabled).toBe(false);
    expect(c.env).toMatchObject({ DISABLE_COMPACT: "1", SIBYL_INCARNATION: "1" });
    expect(c.args).not.toContain("--mcp-config");
    // Each role's settings deny its arm's forbidden paths, never its own workspace.
    const denies = (s: Record<string, unknown>) =>
      (s.permissions as { deny: string[] }).deny.join("\n");
    expect(denies(c.settings)).toContain(`Read(/${l.gen}/**)`);
    expect(denies(c.settings)).not.toContain(`Read(/${join(l.root, "ws/q/C")}/**)`);
    expect(denies(b.settings)).not.toContain(`Read(/${l.ws.generalist}/**)`);
    const rows = readJsonl<MeterEntry>(l.files.usage);
    expect(rows.map((r) => [r.phase, r.arm ?? null, r.role ?? null])).toEqual([
      ["answer", "B", null],
      ["answer", null, "coordinator"],
      ["answer", null, "answer-C"],
    ]);
    expect(() => rt.forRole("task-A", l.ws.task("A", 1, "TASK-1"))).toThrow(/needs an MCP config/);
  });

  it("every turn starts with no .git in its cwd, under an unreadable dir too, and no link followed (R2)", async () => {
    const cwd = l.ws.question("C", 1, "perf-K1");
    const outside = join(tmp, "outside-repo");
    mkdirSync(join(outside, ".git"), { recursive: true });
    mkdirSync(join(cwd, ".git"), { recursive: true });
    mkdirSync(join(cwd, "sub"), { recursive: true });
    writeFileSync(join(cwd, "sub", ".git"), "gitdir: /elsewhere\n");
    mkdirSync(join(cwd, "locked", ".git"), { recursive: true });
    chmodSync(join(cwd, "locked"), 0o000);
    symlinkSync(outside, join(cwd, "linked"));
    const seen: string[][] = [];
    const fake = fakeSpawn((child) => {
      seen.push(
        // readdir lists through the link; what lies behind it is not the workspace's.
        readdirSync(cwd, { recursive: true, encoding: "utf8" }).filter(
          (p) => p.endsWith(".git") && !p.startsWith("linked/"),
        ),
      );
      child.exit(0, fixtureStdout);
    });
    const rt = benchRuntimes(l, pilot, { spawn: fake.spawnFn, iso }).forRole("answer-C", cwd);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let named: string[];
    try {
      await rt.start({ cwd, prompt: "p", tools: QUESTION_TOOLS, rules: QUESTION_RULES });
      named = stderr.mock.calls.map(([line]) => String(line)).sort();
    } finally {
      stderr.mockRestore();
    }
    expect(seen).toEqual([[]]);
    // Each removal is named.
    expect(named).toEqual(
      [".git", "locked/.git", "sub/.git"].map(
        (p) => `sibyl-bench: removed a .git before a turn: ${join(cwd, p)}\n`,
      ),
    );
    // Through the link nothing was touched; the link itself stays.
    expect(existsSync(join(outside, ".git"))).toBe(true);
    expect(existsSync(join(cwd, "linked"))).toBe(true);
    // A .git made between turns is gone before the next one.
    mkdirSync(join(cwd, ".git"));
    const quiet = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await rt.resume({ sessionId: "s1", cwd, prompt: "p", tools: QUESTION_TOOLS });
    } finally {
      quiet.mockRestore();
    }
    expect(seen).toEqual([[], []]);
  });

  it("refuses a turn whose cwd is outside the run root (R2): it never scrubs elsewhere", async () => {
    const elsewhere = join(tmp, "elsewhere");
    mkdirSync(join(elsewhere, ".git"), { recursive: true });
    const fake = fakeSpawn((child) => child.exit(0, fixtureStdout));
    const rt = benchRuntimes(l, pilot, { spawn: fake.spawnFn, iso }).forRole(
      "answer-C",
      l.ws.question("C", 1, "perf-K1"),
    );
    await expect(
      rt.start({ cwd: elsewhere, prompt: "p", tools: QUESTION_TOOLS, rules: QUESTION_RULES }),
    ).rejects.toThrow(/outside the run root/);
    expect(fake.calls).toEqual([]);
    expect(existsSync(join(elsewhere, ".git"))).toBe(true);
  });

  it("a compacting role compacts at the window it is given (arm B's, P19); no other role takes one", async () => {
    const windows: Array<string | undefined> = [];
    const fake = fakeSpawn((child, call) => {
      windows.push(call.options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
      child.exit(0, fixtureStdout);
    });
    const rt = benchRuntimes(l, pilot, { spawn: fake.spawnFn, iso });
    const run = (role: (typeof ROLES)[number], cwd: string, compactWindow?: number) => {
      mkdirSync(cwd, { recursive: true });
      return rt
        .forRole(role, cwd, { compactWindow })
        .start({ cwd, prompt: "p", tools: QUESTION_TOOLS, rules: QUESTION_RULES });
    };
    await run("generalist", l.ws.generalist, 960_000);
    await run("answer-B", l.ws.generalist, 960_000);
    await run("task-B", l.ws.generalist);
    expect(windows).toEqual(["960000", "960000", "250000"]);
    expect(() =>
      rt.forRole("answer-C", l.ws.question("C", 1, "perf-K1"), { compactWindow: 1 }),
    ).toThrow(/answer-C does not compact/);
    expect(() => rt.forRole("answer-B", l.ws.generalist, { compactWindow: 0 })).toThrow(
      /bad compaction window/,
    );
  });
});

describe("a role's turn cap", () => {
  it("forRole takes a lower turn cap for one runtime (the preflight's turn-cap probe)", async () => {
    const fake = fakeSpawn((child) => child.exit(0, fixtureStdout));
    const rt = benchRuntimes(l, pilot, { spawn: fake.spawnFn, iso });
    const cwd = join(l.root, "preflight", "turncap");
    mkdirSync(cwd, { recursive: true });
    await rt
      .forRole("specialist", cwd, { maxTurns: 1 })
      .start({ cwd, prompt: "p", tools: QUESTION_TOOLS, rules: QUESTION_RULES });
    await rt
      .forRole("specialist", cwd)
      .start({ cwd, prompt: "p", tools: QUESTION_TOOLS, rules: QUESTION_RULES });
    expect(fake.calls.map((c) => valueAfter(c.args, "--max-turns"))).toEqual(["1", "60"]);
    expect(() => rt.forRole("specialist", cwd, { maxTurns: 0 })).toThrow(/bad turn cap/);
  });
});

describe("the CLI tap in every role's runtime", () => {
  it("every role's meter entry holds the CLI's cache-write split and cost (G6 cost ruling)", async () => {
    const fake = fakeSpawn((child) => child.exit(0, fixtureStdout));
    const rt = benchRuntimes(l, pilot, { spawn: fake.spawnFn, iso });
    const roles = [
      ["answer-C", l.ws.question("C", 1, "perf-K1")],
      ["answer-B", l.ws.generalist],
      ["coordinator", l.ws.question("A", 1, "perf-K1")],
    ] as const;
    for (const [role, cwd] of roles) {
      mkdirSync(cwd, { recursive: true });
      const mcpConfig = role === "coordinator" ? join(l.coord, "x.mcp.json") : undefined;
      await rt
        .forRole(role, cwd, mcpConfig ? { mcpConfig } : {})
        .start({ cwd, prompt: "p", tools: QUESTION_TOOLS, rules: QUESTION_RULES });
    }
    await rt.forRole("judge", l.root).judge({ systemPrompt: "s", prompt: "p", jsonSchema: {} });
    const entries = readJsonl<MeterEntry>(l.files.usage);
    expect(entries).toHaveLength(4);
    for (const e of entries.slice(0, 3)) {
      expect(e.usage).toMatchObject({ cacheCreation5m: 0, cacheCreation1h: 2777 });
      expect(e.cliCostUsd).toBe(0.0417);
    }
    // The judge reports no session id: unattributable, so no split (M7).
    expect(entries[3].usage).not.toHaveProperty("cacheCreation1h");
  });
});

describe("the bench MCP server", () => {
  const meterEnv = () => ({
    SIBYL_HOME: l.sibylHome,
    SIBYL_BENCH_METER_LOG: l.files.usage,
    SIBYL_BENCH_METER_TAG: JSON.stringify({ phase: "answer", arm: "A", rep: 1, id: "perf-K1" }),
    SIBYL_BENCH_LAYOUT: layoutEnv(l),
    SIBYL_BENCH_LIVE_TMP: iso.tmpRoot,
  });

  async function toolsOf(server: McpServer) {
    const client = new Client({ name: "test", version: "1" });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    await client.close();
    return tools;
  }

  it("the bench MCP server exposes the same tools as Sibyl's", async () => {
    const bench = await toolsOf(
      wireBenchServer({ ...iso.env, ...meterEnv() }, fakeSpawn().spawnFn),
    );
    const home = join(tmp, "sibyl-ref");
    const store = new IndexStore(openDb(indexDbPath(home)));
    const runtime = new FakeRuntime();
    const config = DEFAULT_CONFIG;
    const reference = createServer({
      store,
      broker: new Broker({ store, runtime, config, home, ownerSessionId: () => "o" }),
      registrar: new Registrar({ store, runtime, config, home, currentSession: () => undefined }),
      config,
      currentSessionId: () => "o",
    });
    const sibyl = await toolsOf(reference);
    expect(bench.map((t) => t.name)).toEqual(sibyl.map((t) => t.name));
    expect(bench).toEqual(sibyl);
    expect(bench.map((t) => t.name)).toEqual(
      expect.arrayContaining(COORDINATOR_ALLOW.map((name) => name.replace("mcp__sibyl__", ""))),
    );
    expect(existsSync(indexDbPath(l.sibylHome))).toBe(true);
  });

  it("refuses a missing or real-home SIBYL_HOME, a missing meter log and a bad tag", () => {
    const spawn = fakeSpawn().spawnFn;
    const env = { ...iso.env, ...meterEnv() };
    expect(() => wireBenchServer({ ...env, SIBYL_HOME: undefined }, spawn)).toThrow(
      /SIBYL_HOME is not set/,
    );
    expect(() =>
      wireBenchServer({ ...env, SIBYL_HOME: join(realHome(), ".sibyl") }, spawn),
    ).toThrow(/SIBYL_HOME is in the real home/);
    expect(() => wireBenchServer({ ...env, SIBYL_BENCH_METER_LOG: "" }, spawn)).toThrow(
      /SIBYL_BENCH_METER_LOG is not set/,
    );
    expect(() => wireBenchServer({ ...env, SIBYL_BENCH_METER_TAG: "{" }, spawn)).toThrow(
      /SIBYL_BENCH_METER_TAG/,
    );
    expect(() =>
      wireBenchServer({ ...env, SIBYL_BENCH_METER_TAG: '{"phase":"lunch"}' }, spawn),
    ).toThrow(/SIBYL_BENCH_METER_TAG/);
    // m1: never /tmp/sibyl-<uid>: no live TMPDIR, a relative one, or one too long to hold run dirs.
    for (const liveTmp of [undefined, "", "tmp/sbl-x", join(iso.tmpRoot, "x".repeat(40))]) {
      expect(
        () => wireBenchServer({ ...env, SIBYL_BENCH_LIVE_TMP: liveTmp }, spawn),
        String(liveTmp),
      ).toThrow(/SIBYL_BENCH_LIVE_TMP/);
    }
  });

  it("computes its incarnation config from the run layout, never from config.json (I1)", async () => {
    // A stale config.json with no denies at all must change nothing.
    writeFileSync(
      join(l.sibylHome, "config.json"),
      JSON.stringify({ ...DEFAULT_CONFIG, extraProtectedPaths: [], extraArgs: [] }),
    );
    const ws = l.ws.specialist("performance");
    mkdirSync(ws, { recursive: true });
    const transcript = join(tmp, "src-session.jsonl");
    writeFileSync(transcript, "{}\n");
    const store = new IndexStore(openDb(indexDbPath(l.sibylHome)));
    store.addWindow(
      makeWindow("w1", { name: "performance-specialist" }, { cwd: ws, transcriptPath: transcript }),
    );
    // A .git the specialist left in its workspace: gone before the incarnation's turn (R2).
    mkdirSync(join(ws, ".git"), { recursive: true });
    let settings: { permissions: { deny: string[] } } | undefined;
    let args: readonly string[] = [];
    let gitAtSpawn: boolean | undefined;
    let childTmp: string | undefined;
    const fake = fakeSpawn((child, call) => {
      args = call.args;
      childTmp = call.options.env?.TMPDIR;
      gitAtSpawn = existsSync(join(ws, ".git"));
      settings = JSON.parse(readFileSync(valueAfter(call.args, "--settings"), "utf8"));
      child.exit(0, fixtureStdout);
    });
    // The server's own TMPDIR is its coordinator's run dir, too long to hold run dirs (m1).
    const uid = process.getuid?.() ?? 0;
    const coordinatorRunDir = join(iso.tmpRoot, `sibyl-${uid}`, "run-coord1");
    const env: NodeJS.ProcessEnv = { ...iso.env, ...meterEnv(), TMPDIR: coordinatorRunDir };
    delete env.SIBYL_INCARNATION;
    const client = new Client({ name: "test", version: "1" });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await wireBenchServer(env, fake.spawnFn).connect(serverSide);
    await client.connect(clientSide);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let opened: Awaited<ReturnType<typeof client.callTool>>;
    let named: string[];
    try {
      opened = await client.callTool({
        name: "open",
        arguments: { window: "performance-specialist" },
      });
      named = stderr.mock.calls.map(([line]) => String(line));
    } finally {
      stderr.mockRestore();
    }
    await client.close();
    expect(opened.isError ?? false).toBe(false);
    // The incarnation's run dir is under the live TMPDIR, never /tmp/sibyl-<uid> (m1).
    expect(childTmp?.startsWith(`${join(iso.tmpRoot, `sibyl-${uid}`)}/run-`)).toBe(true);
    expect(gitAtSpawn).toBe(false);
    expect(named).toContain(`sibyl-bench: removed a .git before a turn: ${join(ws, ".git")}\n`);
    const deny = settings?.permissions.deny.join("\n") ?? "";
    for (const path of [l.gen, l.results, l.ws.generalist, join(l.root, "git")]) {
      expect(deny, path).toContain(`Read(/${path}/**)`);
    }
    expect(deny).not.toContain(`Read(/${ws}/**)`);
    expect(valueAfter(args, "--max-turns")).toBe("40");
    expect(valueAfter(args, "--effort")).toBe("medium");
    // The fork was metered under the tag the coordinator's config names, with the CLI's
    // cache-write split (the server's runtime has the tap too).
    expect(readJsonl<MeterEntry>(l.files.usage)).toMatchObject([
      {
        phase: "answer",
        arm: "A",
        rep: 1,
        id: "perf-K1",
        method: "fork",
        usage: { cacheCreation5m: 0, cacheCreation1h: 2777 },
        cliCostUsd: 0.0417,
      },
    ]);
  });

  it("refuses to wire without a run layout, against another run's SIBYL_HOME, or with a required deny missing (I1)", () => {
    const spawn = fakeSpawn().spawnFn;
    const env = { ...iso.env, ...meterEnv() };
    expect(() => wireBenchServer({ ...env, SIBYL_BENCH_LAYOUT: undefined }, spawn)).toThrow(
      /SIBYL_BENCH_LAYOUT is not set/,
    );
    expect(() => wireBenchServer({ ...env, SIBYL_BENCH_LAYOUT: "{" }, spawn)).toThrow(
      /SIBYL_BENCH_LAYOUT/,
    );
    const other = runLayout("other-run", {
      realHome: fakeHome,
      base: l.base,
      repoRoot: l.repoRoot,
    });
    expect(() => wireBenchServer({ ...env, SIBYL_BENCH_LAYOUT: layoutEnv(other) }, spawn)).toThrow(
      /SIBYL_HOME .* is not the run's/,
    );
    // The preflight's own home, which holds only its probe window, is the run's too (m2).
    mkdirSync(l.preflightSibylHome, { recursive: true });
    expect(() =>
      wireBenchServer({ ...env, SIBYL_HOME: l.preflightSibylHome }, spawn),
    ).not.toThrow();
    expect(() =>
      wireBenchServer({ ...env, SIBYL_HOME: join(l.root, "preflight", "other-home") }, spawn),
    ).toThrow(/is not the run's/);
    rmSync(l.results, { recursive: true });
    expect(() => wireBenchServer(env, spawn)).toThrow(/required deny paths are missing/);
  });

  const tsx = join(REPO, "node_modules/.bin/tsx");
  const entry = join(REPO, "bench/src/harness/mcp-server-main.ts");

  it("the server entry refuses a run layout whose real home is not this account's (I1)", () => {
    const home = join(tmp, "h");
    mkdirSync(home);
    const r = spawnSync(tsx, [entry], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        ...meterEnv(),
      },
      encoding: "utf8",
      timeout: 60_000,
      input: "",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the run layout's real home .* is not this account's/);
  }, 60_000);

  it("the server entry exits 0 at once under SIBYL_INCARNATION=1", () => {
    const r = spawnSync(tsx, [entry], {
      env: { PATH: process.env.PATH, HOME: join(tmp, "h"), SIBYL_INCARNATION: "1" },
      encoding: "utf8",
      timeout: 60_000,
      input: "",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  }, 60_000);

  it("the server entry refuses to start outside a live home", () => {
    const r = spawnSync(tsx, [entry], {
      env: { PATH: process.env.PATH, HOME: realHome() },
      encoding: "utf8",
      timeout: 60_000,
      input: "",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/refusing to start a live claude child/);
  }, 60_000);
});

describe("nodePrefix", () => {
  it("follows a symlinked node to the prefix of its real binary (P8)", () => {
    // As on this machine: ~/.local/bin/node -> ~/.nvm/versions/node/<v>/bin/node.
    mkdirSync(join(tmp, "nvm/v22/bin"), { recursive: true });
    writeFileSync(join(tmp, "nvm/v22/bin/node"), "");
    mkdirSync(join(tmp, "local/bin"), { recursive: true });
    symlinkSync(join(tmp, "nvm/v22/bin/node"), join(tmp, "local/bin/node"));
    expect(nodePrefix(join(tmp, "local/bin/node"))).toBe(join(tmp, "nvm/v22"));
    expect(nodePrefix()).toBe(dirname(dirname(realpathSync(process.execPath))));
  });
});
