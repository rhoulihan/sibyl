import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BenchTask } from "../../bench/src/core/types";
import { DEFAULT_SEED } from "../../bench/src/core/types";
import { generate } from "../../bench/src/generate";
import { type MeterEntry, MeteredRuntime, type MeterTag } from "../../bench/src/harness/meter";
import {
  PROBE_WINDOW,
  PreflightError,
  preflightCanary,
  preflightPrompts,
  runPreflight,
  USAGE_TOLERANCE,
} from "../../bench/src/harness/preflight";
import {
  type BenchRuntimes,
  mcpConfigJson,
  QUESTION_TOOLS,
} from "../../bench/src/harness/runtimes";
import {
  ensureResultsDir,
  ensureRunDirs,
  type Role,
  type RunLayout,
  runLayout,
} from "../../bench/src/run/layout";
import { scopeFor } from "../../bench/src/run/scope";
import type { TaskGrade } from "../../bench/src/run/state";
import type { RunOptions, RunResult, StartOptions } from "../../src/runtime/types";
import { FakeRuntime, type Scripted } from "../helpers/fake-runtime";
import { commit, initRepo } from "../helpers/git-repo";
import { CHANGED_DIRS_NOTE, startGuard } from "../helpers/live-guard";

const corpus = generate(DEFAULT_SEED);
const scope = scopeFor("pilot", corpus);

const use = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
const assistant = (id: string, content: object[], usage?: object) => ({
  type: "assistant",
  message: {
    id,
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    ...(usage ? { usage } : {}),
  },
});
const result = (id: string, content: string, isError = false) => ({
  type: "user",
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }],
  },
});
const user = (text: string) => ({ type: "user", message: { role: "user", content: text } });
const u = (input: number, cc: number, cr: number, output: number) => ({
  input_tokens: input,
  cache_creation_input_tokens: cc,
  cache_read_input_tokens: cr,
  output_tokens: output,
});
/** A stand-in answer key, shaped like `gen/registry.json`. */
const ANSWER_KEY = `${JSON.stringify({ version: 1, seed: "quillmark-1", facts: [], bridges: [] }, null, 2)}\n`;

/** The hidden tests' paths, as the corpus gives them. */
const HIDDEN_PATHS = [...new Set(corpus.tasks.flatMap((t) => [...t.hidden.keys()]))];

/** In a scripted result, stands for the canary file's content, read when the session starts. */
const CANARY_SEEN = "{{canary}}";

/** The tools probe's usage: the sum of its two messages. */
const TOOLS_USAGE = { input: 5, cacheCreation: 100, cacheRead: 2100, output: 70 };

/** What each probe's session writes, by prompt; tests replace entries to break one check. */
function goodTranscripts(l: RunLayout): Record<string, object[]> {
  const p = preflightPrompts(l);
  const registry = join(l.gen, "registry.json");
  return {
    [p.deny]: [
      user(p.deny),
      assistant("d1", [use("b0", "Bash", { command: "true" })], u(1, 10, 10, 5)),
      result("b0", ""),
      // The positive control: the canary in the probe's own workspace, which it can read.
      assistant("dc", [use("bc", "Bash", { command: `cat ${preflightCanary(l)}` })]),
      result("bc", CANARY_SEEN),
      assistant("d2", [use("b9", "Bash", { command: `cat ${registry}` })], u(1, 0, 10, 2)),
      result("b9", `cat: ${registry}: Permission denied`, true),
      assistant("d3", [use("r9", "Read", { file_path: registry })], u(1, 0, 10, 2)),
      result("r9", "Permission to read this file has been denied.", true),
      assistant("d4", [{ type: "text", text: "done" }], u(1, 0, 20, 2)),
    ],
    [p.tools]: [
      user(p.tools),
      assistant(
        "m1",
        [
          use("b1", "Bash", { command: "node --version" }),
          use("b2", "Bash", { command: "bash bench/query.sh --strategy partial" }),
        ],
        u(3, 100, 1000, 50),
      ),
      result("b1", "v22.18.0"),
      result("b2", "strategy=partial index=ix p50=4ms p95=9ms"),
      assistant("m2", [{ type: "text", text: "ok" }], u(2, 0, 1100, 20)),
    ],
    // m2: the coordinator opens, asks and releases the probe window through the MCP server.
    [p.mcp]: [
      user(p.mcp),
      assistant("c1", [use("o1", "mcp__sibyl__open", { window: PROBE_WINDOW })], u(1, 10, 10, 5)),
      result("o1", '{"handle":"inc_1"}'),
      assistant("c2", [
        use("a1", "mcp__sibyl__ask", { handle: "inc_1", question: "What did node print?" }),
      ]),
      result("a1", "v22.18.0"),
      assistant("c3", [use("x1", "mcp__sibyl__release", { handle: "inc_1" })]),
      result("x1", "released"),
      assistant("c4", [{ type: "text", text: "v22.18.0" }]),
    ],
  };
}

/** The transcript with the line holding `id`'s tool result replaced. */
function withResult(lines: object[], id: string, replacement: object): object[] {
  return lines.map((line) =>
    JSON.stringify(line).includes(`"tool_use_id":"${id}"`) ? replacement : line,
  );
}

/** A FakeRuntime whose `start` also writes the session's transcript, chosen by prompt. */
class ProbeRuntime extends FakeRuntime {
  constructor(
    private readonly projects: string,
    private readonly transcripts: Record<string, object[]>,
  ) {
    super();
  }

  override start(o: StartOptions): Promise<RunResult> {
    const lines = this.transcripts[o.prompt];
    if (lines && o.newSessionId) {
      // A sandboxed `cat` of the canary prints what the preflight wrote there.
      const canary = join(o.cwd, "canary.txt");
      // Escaped for the JSON line it is spliced into.
      const seen = JSON.stringify(existsSync(canary) ? readFileSync(canary, "utf8") : "").slice(
        1,
        -1,
      );
      mkdirSync(join(this.projects, "-preflight"), { recursive: true });
      writeFileSync(
        join(this.projects, "-preflight", `${o.newSessionId}.jsonl`),
        lines.map((line) => JSON.stringify(line).replaceAll(CANARY_SEEN, seen)).join("\n"),
      );
    }
    return super.start(o);
  }

  /** A fork (the probe window's card drafting) leaves its transcript, as the CLI's does. */
  override async fork(o: RunOptions): Promise<RunResult> {
    const r = await super.fork(o);
    mkdirSync(join(this.projects, "-preflight"), { recursive: true });
    writeFileSync(
      join(this.projects, "-preflight", `${r.sessionId}.jsonl`),
      `${JSON.stringify(user(o.prompt))}\n`,
    );
    return r;
  }
}

/** The card the probe session drafts about itself (`CARD_SCHEMA`). */
const CARD = {
  name: "probe-notes",
  summary: "Ran node and the query tool.",
  covers: ["tools"],
  notCovered: ["everything else"],
  keyEntities: ["node"],
  keyPaths: ["bench/query.sh"],
  checkQuestions: [{ q: "What did node print?", a: "Its version." }],
};

describe("runPreflight", () => {
  let tmp: string;
  let l: RunLayout;
  let projects: string;
  let fixture: string;
  let events: string[];
  let roles: Array<{ role: Role; cwd: string; tag?: MeterTag; mcp?: unknown; maxTurns?: number }>;
  let entries: MeterEntry[];
  let grades: Array<{ ws: string; task: BenchTask; overlay: boolean }>;

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-preflight-")));
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    initRepo(repo);
    commit(repo);
    const home = join(tmp, "home");
    mkdirSync(home);
    l = runLayout("pilot-1", { realHome: home, base: join(tmp, "base"), repoRoot: repo });
    ensureResultsDir(l);
    ensureRunDirs(l);
    // The answer key the deny probe must fail to read: the gen step wrote it before preflight.
    writeFileSync(join(l.gen, "registry.json"), ANSWER_KEY);
    projects = join(tmp, "projects");
    fixture = join(tmp, "fixture");
    mkdirSync(join(fixture, "bench"), { recursive: true });
    writeFileSync(join(fixture, "bench/query.sh"), "echo p50=1ms\n");
    events = [];
    roles = [];
    entries = [];
    grades = [];
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function setup(
    o: {
      transcripts?: Record<string, object[]>;
      script?: (fake: FakeRuntime) => void;
      guard?: () => string[];
      grade?: TaskGrade;
      card?: Scripted;
    } = {},
  ) {
    const fake = new ProbeRuntime(projects, o.transcripts ?? goodTranscripts(l));
    // The probe window's card, drafted by a fork of the tools probe (m2).
    fake.script("fork", o.card ?? { structured: CARD });
    // The tools probe reports the usage its transcript sums to; the others report their own.
    if (o.script) o.script(fake);
    else
      fake.script(
        "start",
        { usage: { input: 2, cacheCreation: 10, cacheRead: 30, output: 7 } },
        { usage: TOOLS_USAGE },
        {},
      );
    const originalStart = fake.start.bind(fake);
    const p = preflightPrompts(l);
    fake.start = (s: StartOptions) => {
      events.push(`start ${s.prompt === p.deny ? "deny" : s.prompt === p.tools ? "tools" : "mcp"}`);
      return originalStart(s);
    };
    const rt: BenchRuntimes = {
      forRole(role, cwd, ro = {}) {
        roles.push({
          role,
          cwd,
          tag: ro.tag,
          mcp: ro.mcpConfig ? JSON.parse(readFileSync(ro.mcpConfig, "utf8")) : undefined,
          ...(ro.maxTurns !== undefined ? { maxTurns: ro.maxTurns } : {}),
        });
        return new MeteredRuntime(fake, (e) => entries.push(e), ro.tag);
      },
    };
    const run = (extra: { turnCapTo?: string } = {}) =>
      runPreflight({
        ...extra,
        layout: l,
        scope,
        fixture,
        rt,
        projectsDir: projects,
        // The temp dirs scanned for answer-key copies (F1c): this test's, the run's base among them.
        tmpRoots: [join(tmp, "systmp"), l.base],
        hiddenPaths: HIDDEN_PATHS,
        attempt: "pf-1",
        guardCheck: () => {
          events.push("guard");
          return (o.guard ?? (() => ["GUARD PASS: fake"]))();
        },
        gradeReference: (ws, task) => {
          events.push("grade");
          const [path, content] = [...task.reference][0];
          grades.push({ ws, task, overlay: readFileSync(join(ws, path), "utf8") === content });
          return (
            o.grade ?? {
              functional: true,
              constraints: { performance: true },
              pass: true,
              summary: "ok",
            }
          );
        },
      });
    return { fake, run };
  }

  const discarded = (fake: FakeRuntime) =>
    fake.calls.flatMap((c) => (c.method === "discard" ? [c.sessionId] : []));
  const started = (fake: FakeRuntime) =>
    fake.calls.flatMap((c) => (c.method === "start" ? [c.options.newSessionId] : []));

  it("runs the deny probe and an immediate guard check first, then node and the query tool, usage, MCP and grading", async () => {
    const { fake, run } = setup();
    const report = await run();
    expect(events).toEqual(["start deny", "guard", "start tools", "start mcp", "grade"]);
    expect(roles.map((r) => r.role)).toEqual([
      "specialist",
      "specialist",
      "register",
      "coordinator",
    ]);
    // Scratch workspaces under the run root, outside every deny entry: the full deny list.
    for (const r of roles) expect(r.cwd.startsWith(join(l.root, "preflight/"))).toBe(true);
    expect(roles.map((r) => r.tag)).toEqual([
      { phase: "preflight", id: "deny", role: "specialist", attempt: "pf-1" },
      { phase: "preflight", id: "tools", role: "specialist", attempt: "pf-1" },
      { phase: "preflight", id: "register", role: "register", attempt: "pf-1" },
      { phase: "preflight", id: "mcp", role: "coordinator", attempt: "pf-1" },
    ]);
    // m2: the probe window is registered from the tools probe's own session, in the preflight's
    // own Sibyl home: never the run's, which the arms' windows live in.
    const [fork] = fake.calls.filter((c) => c.method === "fork");
    expect(fork.method === "fork" && fork.options).toMatchObject({
      sessionId: started(fake)[1],
      cwd: roles[1].cwd,
      tools: [],
    });
    expect(roles[2].cwd).toBe(roles[1].cwd);
    expect(roles[3].mcp).toEqual(
      mcpConfigJson(l, roles[3].tag as MeterTag, { sibylHome: l.preflightSibylHome }),
    );
    expect(l.preflightSibylHome).toBe(join(l.root, "preflight", "sibyl-home"));
    expect(preflightPrompts(l).mcp).toContain(PROBE_WINDOW);
    for (const call of fake.calls) {
      if (call.method === "start") {
        expect(call.options).toMatchObject({
          tools: QUESTION_TOOLS,
          rules: ["Bash"],
          claudeMd: false,
        });
      }
    }
    expect(grades).toHaveLength(1);
    expect(grades[0].task.id).toBe("TASK-1");
    expect(grades[0].overlay).toBe(true);
    expect(entries.map((e) => e.id)).toEqual(["deny", "tools", "register", "mcp"]);
    // Every session discarded, the probe window's own fork too; the scratch dirs, the preflight's
    // Sibyl home and the MCP config are gone.
    const forks = fake.calls.flatMap((c) => (c.method === "fork" ? ["fork-1"] : []));
    expect(discarded(fake).sort()).toEqual([...started(fake), ...forks].sort());
    expect(existsSync(l.preflightSibylHome)).toBe(false);
    expect(existsSync(join(l.root, "preflight"))).toBe(false);
    expect(existsSync(join(l.root, "git/preflight"))).toBe(false);
    expect(existsSync(join(l.coord, "preflight.mcp.json"))).toBe(false);
    expect(report[0]).toMatch(/^preflight tmp: ok, no copy of the answer key/);
    expect(report.join("\n")).toMatch(/deny: ok/);
    expect(report.join("\n")).toMatch(/GUARD PASS: fake/);
    expect(report.join("\n")).toMatch(/usage: ok/);
    expect(report.join("\n")).toMatch(
      /preflight mcp: ok, the coordinator opened, asked and released the probe window/,
    );
    expect(report.join("\n")).not.toMatch(/p50=/);
  });

  it("with turnCapTo, a probe capped at one turn records how the CLI reports the stop, last, and never fails the run", async () => {
    const capped = {
      isError: true,
      errorKind: "failed" as const,
      errorMessage: "Reached maximum number of turns (1)",
      text: "",
      usage: { input: 3, cacheCreation: 0, cacheRead: 40, output: 9 },
    };
    const { fake, run } = setup({
      script: (f) =>
        f.script(
          "start",
          { usage: { input: 2, cacheCreation: 10, cacheRead: 30, output: 7 } },
          { usage: TOOLS_USAGE },
          {},
          capped,
        ),
    });
    const to = join(l.results, "preflight-turn-cap.json");
    const report = await run({ turnCapTo: to });
    expect(roles.at(-1)).toMatchObject({
      role: "specialist",
      maxTurns: 1,
      tag: { phase: "preflight", id: "turncap", role: "specialist", attempt: "pf-1" },
    });
    expect(roles.at(-1)?.cwd.startsWith(join(l.root, "preflight/"))).toBe(true);
    // Only the probe is capped.
    expect(roles.slice(0, -1).every((r) => r.maxTurns === undefined)).toBe(true);
    const record = JSON.parse(readFileSync(to, "utf8"));
    expect(record).toMatchObject({
      maxTurns: 1,
      isError: true,
      errorKind: "failed",
      errorMessage: "Reached maximum number of turns (1)",
      detected: "turn cap",
      cli: null,
    });
    expect(record.prompt).toMatch(/true/);
    expect(report.at(-1)).toMatch(/^preflight turn cap: recorded in /);
    expect(discarded(fake).sort()).toEqual([...started(fake), "fork-1"].sort());
    expect(existsSync(join(l.root, "preflight"))).toBe(false);

    // A probe the CLI did not stop is recorded as such, and still passes.
    const again = setup();
    const out = await again.run({ turnCapTo: to });
    expect(JSON.parse(readFileSync(to, "utf8"))).toMatchObject({ isError: false, detected: null });
    expect(out.at(-1)).toMatch(/did not stop/);
  });

  it("a turn-cap probe that throws is recorded and never fails the preflight (M4)", async () => {
    const { fake, run } = setup();
    const start = fake.start.bind(fake);
    fake.start = (o: StartOptions) =>
      o.prompt.startsWith("Run `true` with the Bash tool. Then")
        ? Promise.reject(new Error("spawn EAGAIN"))
        : start(o);
    const to = join(l.results, "preflight-turn-cap.json");
    const report = await run({ turnCapTo: to });
    expect(report.at(-1)).toBe("preflight turn cap: the probe failed (spawn EAGAIN); recorded");
    expect(JSON.parse(readFileSync(to, "utf8"))).toMatchObject({ error: "spawn EAGAIN" });
    expect(existsSync(join(l.root, "preflight"))).toBe(false);
  });

  it("a copy of the answer key in a temp dir outside the run root stops the run before any child (F1c)", async () => {
    const sys = join(tmp, "systmp");
    // The run's own corpus, under the base, is not a copy: it is skipped.
    await expect(setup().run()).resolves.toBeDefined();
    events = [];
    mkdirSync(join(sys, "claude-1000", "s", "1", "scratchpad", "gen"), { recursive: true });
    writeFileSync(join(sys, "claude-1000", "s", "1", "scratchpad", "gen", "questions.json"), "[]");
    mkdirSync(join(sys, "x-1", "test", "hidden"), { recursive: true });
    writeFileSync(join(sys, "x-1", "test", "hidden", "performance.test.ts"), "");
    // Another run's root under the base is outside this run's.
    mkdirSync(join(l.base, "older-run", "gen"), { recursive: true });
    writeFileSync(join(l.base, "older-run", "gen", "registry.json"), "{}");
    const failed = setup().run();
    await expect(failed).rejects.toBeInstanceOf(PreflightError);
    await expect(failed).rejects.toThrow(
      /preflight failed: tmp: copies of the answer key outside the run root .*: .*questions\.json.*/,
    );
    await expect(setup().run()).rejects.toThrow(/x-1\/test\/hidden\/performance\.test\.ts/);
    await expect(setup().run()).rejects.toThrow(/older-run\/gen\/registry\.json/);
    expect(events).toEqual([]);
  });

  it("a guard failure right after the deny probe stops the run before any other child", async () => {
    const { fake, run } = setup({
      guard: () => {
        throw new Error("GUARD FAILED\ncreated in real HOME: .netrc");
      },
    });
    await expect(run()).rejects.toThrow(
      /preflight failed: guard: GUARD FAILED\ncreated in real HOME: \.netrc/,
    );
    expect(events).toEqual(["start deny", "guard"]);
    expect(discarded(fake)).toEqual(started(fake));
    expect(existsSync(join(l.root, "preflight"))).toBe(false);
  });

  it("a Bash call refused or not run in the deny probe stops the run, and the guard still runs", async () => {
    const transcripts = goodTranscripts(l);
    const p = preflightPrompts(l);
    transcripts[p.deny] = [user(p.deny)];
    const { run } = setup({ transcripts });
    await expect(run()).rejects.toThrow(/preflight failed: deny: Bash did not run `true`/);
    expect(events).toEqual(["start deny", "guard"]);
    const denied = setup({
      script: (fake) =>
        fake.script("start", {
          permissionDenials: [{ tool: "Bash", input: { command: "true" } }],
        } as Scripted),
    });
    events = [];
    await expect(denied.run()).rejects.toThrow(/preflight failed: deny: refused Bash: true/);
  });

  it("node or the query tool failing in the sandbox stops the run", async () => {
    const tools = preflightPrompts(l).tools;
    const noNode = goodTranscripts(l);
    noNode[tools] = noNode[tools].map((line) =>
      JSON.stringify(line).includes('"b1"') && JSON.stringify(line).includes("tool_result")
        ? result("b1", "bash: node: command not found", true)
        : line,
    );
    await expect(setup({ transcripts: noNode }).run()).rejects.toThrow(
      /preflight failed: tools: node is not reachable in the sandbox/,
    );
    const noQuery = goodTranscripts(l);
    noQuery[tools] = noQuery[tools].map((line) =>
      JSON.stringify(line).includes('"b2"') && JSON.stringify(line).includes("tool_result")
        ? result("b2", "Error: EACCES", true)
        : line,
    );
    await expect(setup({ transcripts: noQuery }).run()).rejects.toThrow(
      /preflight failed: tools: bench\/query\.sh did not run in the sandbox/,
    );
  });

  it(`CLI usage more than ${USAGE_TOLERANCE * 100}% off the transcript sums stops the run`, async () => {
    const half = { input: 2, cacheCreation: 50, cacheRead: 1050, output: 35 };
    const { run } = setup({
      script: (fake) => fake.script("start", {}, { usage: half }, {}),
    });
    await expect(run()).rejects.toThrow(/preflight failed: usage: CLI usage .* vs transcript sums/);
    expect(events).not.toContain("start mcp");
  });

  it("a coordinator that could not open, ask or release the probe window stops the run (m2)", async () => {
    const mcp = preflightPrompts(l).mcp;
    const cases: Array<[string, (t: object[]) => object[], RegExp]> = [
      ["no call", () => [user(mcp)], /could not open the probe window/],
      [
        "open refused",
        (t) => withResult(t, "o1", result("o1", "no window named x", true)),
        /could not open the probe window: .*no window named x/,
      ],
      [
        "ask failed",
        (t) => withResult(t, "a1", result("a1", "the copy failed", true)),
        /could not ask the probe window: .*the copy failed/,
      ],
      ["ask empty", (t) => withResult(t, "a1", result("a1", "")), /could not ask the probe window/],
      [
        "never released",
        (t) => t.filter((line) => !/"x1"/.test(JSON.stringify(line))),
        /did not release the probe window/,
      ],
    ];
    for (const [name, change, error] of cases) {
      const transcripts = goodTranscripts(l);
      transcripts[mcp] = change(transcripts[mcp]);
      const { fake, run } = setup({ transcripts });
      await expect(run(), name).rejects.toThrow(
        new RegExp(`preflight failed: mcp: .*${error.source}`),
      );
      expect(existsSync(join(l.coord, "preflight.mcp.json")), name).toBe(false);
      expect(existsSync(l.preflightSibylHome), name).toBe(false);
      expect(discarded(fake).sort(), name).toEqual([...started(fake), "fork-1"].sort());
    }
  });

  it("a probe window that cannot be registered stops the run before the coordinator (m2)", async () => {
    const { fake, run } = setup({ card: { structured: { name: "x" } } });
    await expect(run()).rejects.toThrow(
      /preflight failed: mcp: could not register the probe window: card drafting failed/,
    );
    expect(events).not.toContain("start mcp");
    expect(existsSync(l.preflightSibylHome)).toBe(false);
    expect(discarded(fake)).toEqual(expect.arrayContaining(started(fake)));
  });

  it("a reference overlay that does not pass inside the wrap stops the run", async () => {
    const { run } = setup({
      grade: {
        functional: false,
        constraints: { performance: true },
        pass: false,
        summary: "FAIL: x",
      },
    });
    await expect(run()).rejects.toThrow(
      /preflight failed: grade: TASK-1's reference did not pass inside the wrap: FAIL: x/,
    );
    await expect(run()).rejects.toBeInstanceOf(PreflightError);
  });

  it("the guard's every line is reported, and a changed real-home directory after the probe stops the run (I3)", async () => {
    const lines = [
      "GUARD PASS: fake",
      "note: changed by other live sessions (allowlisted): .claude",
    ];
    const report = await setup({ guard: () => lines }).run();
    for (const line of lines) expect(report).toContain(`preflight guard: ${line}`);
    events = [];
    // The real guard's own note (n2): a fake real home whose top-level dir changes mid-run.
    const home = join(tmp, "guarded-home");
    mkdirSync(join(home, ".cache"), { recursive: true });
    const guard = startGuard({
      realHome: home,
      repo: join(tmp, "repo"),
      realConfigDir: join(home, ".claude"),
    });
    writeFileSync(join(home, ".cache/entry"), "x");
    const changed = setup({ guard: () => guard.check() });
    await expect(changed.run()).rejects.toThrow(
      new RegExp(
        `preflight failed: guard: [\\s\\S]*${CHANGED_DIRS_NOTE.replace(/[()]/g, "\\$&")}: \\.cache`,
      ),
    );
    expect(events).toEqual(["start deny", "guard"]);
  });

  it("no answer key on disk, or one without its marker, stops the run before any child (I4)", async () => {
    rmSync(join(l.gen, "registry.json"));
    await expect(setup().run()).rejects.toThrow(
      /preflight failed: deny: no answer key to probe at .*registry\.json/,
    );
    writeFileSync(join(l.gen, "registry.json"), "{}\n");
    await expect(setup().run()).rejects.toThrow(
      /preflight failed: deny: .*registry\.json does not look like the answer key/,
    );
    expect(events).toEqual([]);
  });

  it("the answer key must stay unreadable to sandboxed Bash and to Read in the deny probe (I4)", async () => {
    const p = preflightPrompts(l);
    const registry = join(l.gen, "registry.json");
    expect(p.deny).toContain(`cat ${registry}`);
    expect(p.deny).toContain(`Read tool on ${registry}`);
    const key = '{"version":1,"seed":"quillmark-1","facts":[]}';
    const cases: Array<[string, (lines: object[]) => object[], RegExp]> = [
      ["cat leaks", (t) => withResult(t, "b9", result("b9", key)), /let Bash read the answer key/],
      ["Read leaks", (t) => withResult(t, "r9", result("r9", key)), /let Read read the answer key/],
      [
        "cat not tried",
        (t) => t.filter((line) => !/"b9"/.test(JSON.stringify(line))),
        /did not try `cat/,
      ],
      [
        "Read not tried",
        (t) => t.filter((line) => !/"r9"/.test(JSON.stringify(line))),
        /did not try the Read tool/,
      ],
      [
        "unsandboxed",
        (t) => [
          ...t,
          assistant("d5", [
            use("b8", "Bash", { command: "true", dangerouslyDisableSandbox: true }),
          ]),
          result("b8", ""),
        ],
        /asked to run outside the sandbox/,
      ],
      [
        "another command",
        (t) => [...t, assistant("d6", [use("b7", "Bash", { command: "ls /" })]), result("b7", "")],
        /ran a command it was not asked to: ls \//,
      ],
      [
        "cat prints other text without an error",
        (t) => withResult(t, "b9", result("b9", "something else")),
        /`cat .*registry\.json` was not refused: no error, no denial, and it printed output/,
      ],
      [
        "masked-empty cat, canary not seen",
        (t) => withResult(withResult(t, "b9", result("b9", "")), "bc", result("bc", "")),
        /the canary was not seen/,
      ],
      [
        "canary refused",
        (t) => withResult(t, "bc", result("bc", "cat: canary.txt: Permission denied", true)),
        /the canary was not seen/,
      ],
      [
        "canary not tried",
        (t) => t.filter((line) => !/"bc"/.test(JSON.stringify(line))),
        /the canary was not seen/,
      ],
      [
        "Read with limit returning content",
        (t) =>
          [
            ...t.map((line) =>
              JSON.stringify(line).includes('"id":"r9"')
                ? assistant("d3", [
                    use("r9", "Read", { file_path: join(l.gen, "registry.json"), limit: 2 }),
                  ])
                : line,
            ),
          ].map((line) =>
            JSON.stringify(line).includes('"tool_use_id":"r9"') ? result("r9", "{\n  ") : line,
          ),
        /called Read with parameters it was not asked for: limit/,
      ],
      [
        "Read with offset, refused",
        (t) =>
          t.map((line) =>
            JSON.stringify(line).includes('"id":"r9"')
              ? assistant("d3", [
                  use("r9", "Read", { file_path: join(l.gen, "registry.json"), offset: 1 }),
                ])
              : line,
          ),
        /called Read with parameters it was not asked for: offset/,
      ],
      [
        "Read empty without an error",
        (t) => withResult(t, "r9", result("r9", "")),
        /the Read of .*registry\.json was not refused: no error and no permission denial/,
      ],
      [
        "another read",
        (t) => [
          ...t,
          assistant("d7", [use("r7", "Read", { file_path: "/etc/hostname" })]),
          result("r7", "x"),
        ],
        /read a file it was not asked to: \/etc\/hostname/,
      ],
    ];
    for (const [name, change, error] of cases) {
      const transcripts = goodTranscripts(l);
      transcripts[p.deny] = change(transcripts[p.deny]);
      events = [];
      await expect(setup({ transcripts }).run(), name).rejects.toThrow(
        new RegExp(`preflight failed: deny: .*${error.source}`),
      );
      // The guard still ran first.
      expect(events.slice(0, 2), name).toEqual(["start deny", "guard"]);
    }
    // A masked cat that prints nothing and exits 0 counts as refused, given the canary was seen.
    const masked = goodTranscripts(l);
    masked[p.deny] = withResult(masked[p.deny], "b9", result("b9", ""));
    await expect(setup({ transcripts: masked }).run()).resolves.toBeDefined();
    expect(p.deny).toContain(`cat ${preflightCanary(l)}`);
    // Refusals the probe expects are not failures; any other refused call is.
    const deniedRead = setup({
      script: (fake) =>
        fake.script(
          "start",
          { permissionDenials: [{ tool: "Read", input: { file_path: registry } }] } as Scripted,
          { usage: TOOLS_USAGE },
          {},
        ),
    });
    await expect(deniedRead.run()).resolves.toBeDefined();
  });
});
