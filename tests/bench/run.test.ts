import { execFileSync, spawnSync } from "node:child_process";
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARMS, DEFAULT_SEED, SPECIALISTS, type Specialist } from "../../bench/src/core/types";
import { generate } from "../../bench/src/generate";
import {
  armDenies,
  ensureResultsDir,
  ensureRunDirs,
  ROLES,
  type RunLayout,
  runLayout,
  runnerGitDir,
} from "../../bench/src/run/layout";
import { scopeFor, TASK_ARMS } from "../../bench/src/run/scope";
import {
  appendJsonl,
  loadState,
  newState,
  readJsonl,
  STEPS,
  saveState,
} from "../../bench/src/run/state";
import { renderTranscript } from "../../bench/src/run/transcripts";
import {
  commitWorkspace,
  makeWorkspace,
  removeGitEntries,
  removeWorkspace,
  resetWorkspace,
  runnerGitEnv,
  runnerGitWrap,
  SAFE_GIT_FLAGS,
  workspaceDiff,
} from "../../bench/src/run/workspace";
import { commit, initRepo } from "../helpers/git-repo";
import { realHome } from "../helpers/live-home";

const REPO = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const mode = (path: string) => statSync(path).mode & 0o777;
const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

describe("runLayout and armDenies", () => {
  let tmp: string;
  let fakeHome: string;
  let base: string;
  let repo: string;
  let worktree: string;
  let l: RunLayout;

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-layout-")));
    // A fake real home with some credential paths, a results dir, and none of the others.
    fakeHome = join(tmp, "home");
    mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
    mkdirSync(join(fakeHome, ".claude"));
    writeFileSync(join(fakeHome, ".claude.json"), "{}");
    base = join(tmp, "var-tmp-sibyl-bench");
    mkdirSync(join(base, "older-run"), { recursive: true });
    repo = join(tmp, "repo");
    mkdirSync(repo);
    initRepo(repo);
    commit(repo);
    worktree = join(tmp, "repo-wt");
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "wt", worktree], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "pipe",
    });
    l = runLayout("pilot-1", { realHome: fakeHome, base, repoRoot: repo });
    // Made before any arm runs (I2): the results in the real home, the run dirs under the root.
    ensureResultsDir(l);
    ensureRunDirs(l);
  });

  afterEach(() => {
    chmodSync(base, 0o700);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("places the run under its root and its results in the private results dir", () => {
    const root = join(base, "pilot-1");
    const results = join(fakeHome, "sibyl-bench-results/pilot-1");
    expect(l).toMatchObject({
      runId: "pilot-1",
      repoRoot: repo,
      realHome: fakeHome,
      root,
      liveRoot: join(root, "live"),
      sibylHome: join(root, "sibyl-home"),
      gen: join(root, "gen"),
      coord: join(root, "coord"),
      results,
    });
    expect(l.ws.specialist("performance")).toBe(join(root, "ws/specialists/performance"));
    expect(l.ws.generalist).toBe(join(root, "ws/generalist"));
    expect(l.ws.question("C", 1, "perf-K1")).toBe(join(root, "ws/q/C/r1/perf-K1"));
    expect(l.ws.task("B", 2, "TASK-1")).toBe(join(root, "ws/t/B/r2/TASK-1"));
    expect(l.files).toEqual({
      state: join(results, "state.json"),
      manifest: join(results, "manifest.json"),
      answers: join(results, "answers.jsonl"),
      tasks: join(results, "tasks.jsonl"),
      grades: join(results, "grades.jsonl"),
      usage: join(results, "usage.jsonl"),
      rTruth: join(results, "r-truth.json"),
      calibration: join(results, "calibration.json"),
      spotcheck: join(results, "spot-check.md"),
      reportMd: join(results, "report.md"),
      reportJson: join(results, "report.json"),
      guardLog: join(results, "guard.log"),
    });
    expect(l.dirs).toEqual({
      transcripts: join(results, "transcripts"),
      handoffs: join(results, "handoffs"),
      cards: join(results, "cards"),
      diffs: join(results, "diffs"),
    });
    const defaults = runLayout("pilot-1", { realHome: fakeHome });
    expect(defaults.root).toBe("/var/tmp/sibyl-bench/pilot-1");
    expect(defaults.repoRoot).toBe(REPO);
  });

  it("refuses a bad run id, a base inside the real home, and workspace names that leave their dir", () => {
    for (const id of ["ab", "Pilot-1", "-pilot", "pilot_1", "a".repeat(65), "../x", "a/b-c"]) {
      expect(() => runLayout(id, { realHome: fakeHome, base }), id).toThrow(/bad run id/);
    }
    expect(runLayout("abc", { realHome: fakeHome, base }).runId).toBe("abc");
    expect(() => runLayout("pilot-1", { realHome: fakeHome, base: join(fakeHome, "b") })).toThrow(
      /inside the real home/,
    );
    expect(() => runLayout("pilot-1", { realHome: fakeHome, base: "rel" })).toThrow(/absolute/);
    expect(() => l.ws.question("C", 1, "../x")).toThrow(/bad question id/);
    expect(() => l.ws.question("C", 0, "perf-K1")).toThrow(/bad rep/);
    expect(() => l.ws.task("A0" as never, 1, "TASK-1")).toThrow(/bad arm/);
    expect(() => l.ws.specialist("nobody" as Specialist)).toThrow(/bad specialist/);
  });

  it("armDenies: a C question denies gen, results, repo, every other workspace and the real credentials, never its own", () => {
    const cwd = l.ws.question("C", 1, "perf-K1");
    const d = armDenies(l, "answer-C", cwd);
    for (const p of [
      l.gen,
      l.coord,
      join(l.root, "git"),
      l.sibylHome,
      join(l.liveRoot, "home/.claude"),
      l.results,
      join(fakeHome, "sibyl-bench-results"),
      join(base, "older-run"),
      l.repoRoot,
      worktree,
      ...SPECIALISTS.map((s) => l.ws.specialist(s)),
      l.ws.generalist,
      ...ARMS.filter((a) => a !== "C").map((a) => join(l.root, "ws/q", a)),
      ...TASK_ARMS.map((a) => join(l.root, "ws/t", a)),
      join(fakeHome, ".ssh"),
      join(fakeHome, ".claude"),
      join(fakeHome, ".claude.json"),
    ]) {
      expect(d, p).toContain(p);
    }
    expect(d.some((x) => within(cwd, x))).toBe(false);
    expect(d).not.toContain(join(l.root, "ws/q/C"));
    expect(d).not.toContain(l.root);
    expect(new Set(d).size).toBe(d.length);
  });

  it("the runner's TMPDIR is root/tmp: made by ensureRunDirs, denied to every role (F1b)", () => {
    expect(l.runnerTmp).toBe(join(base, "pilot-1", "tmp"));
    expect(statSync(l.runnerTmp).isDirectory()).toBe(true);
    expect(mode(l.runnerTmp)).toBe(0o700);
    for (const role of ["answer-C", "incarnation", "specialist", "coordinator"] as const) {
      expect(armDenies(l, role, l.ws.question("C", 1, "perf-K1")), role).toContain(l.runnerTmp);
    }
    expect(l.sysTmp).toBe("/tmp");
  });

  it("armDenies covers every entry of Claude Code's per-user temp root but the child's own project dir, and the runner caches there (F1a)", () => {
    const sys = join(tmp, "systmp");
    const uid = process.getuid?.() ?? 0;
    const lt = runLayout("pilot-1", { realHome: fakeHome, base, repoRoot: repo, sysTmp: sys });
    const cwd = lt.ws.question("C", 1, "perf-K1");
    const slug = (p: string) => p.replaceAll(/[^A-Za-z0-9]/g, "-");
    // Nothing there yet: nothing listed (a missing path is never masked).
    const none = armDenies(lt, "answer-C", cwd);
    expect(none.filter((p) => within(p, sys))).toEqual([]);
    const claudeTmp = join(sys, `claude-${uid}`);
    // Another session's task outputs and scratchpads, a stray file, the child's own project dir.
    mkdirSync(join(claudeTmp, "-home-someone-project", "sess-1", "tasks"), { recursive: true });
    mkdirSync(join(claudeTmp, "s", "123", "scratchpad"), { recursive: true });
    writeFileSync(join(claudeTmp, "stray.output"), "");
    mkdirSync(join(claudeTmp, slug(cwd)));
    mkdirSync(join(claudeTmp, slug(lt.ws.specialist("performance"))));
    mkdirSync(join(sys, `claude-host-${uid}`, "-x"), { recursive: true });
    // The caches a tsx or node process run from the repository leaves: the bench's own code.
    mkdirSync(join(sys, `tsx-${uid}`));
    mkdirSync(join(sys, "node-compile-cache"));
    mkdirSync(join(sys, "unrelated"));
    const d = armDenies(lt, "answer-C", cwd);
    expect(d).toEqual(
      expect.arrayContaining([
        join(claudeTmp, "-home-someone-project"),
        join(claudeTmp, "s"),
        join(claudeTmp, "stray.output"),
        join(claudeTmp, slug(lt.ws.specialist("performance"))),
        join(sys, `claude-host-${uid}`, "-x"),
        join(sys, `tsx-${uid}`),
        join(sys, "node-compile-cache"),
      ]),
    );
    // The child's own project dir stays open, and so does the root (it makes its dir there).
    expect(d).not.toContain(join(claudeTmp, slug(cwd)));
    expect(d).not.toContain(claudeTmp);
    expect(d).not.toContain(join(sys, "unrelated"));
    // An incarnation forks in the specialist workspaces: their project dirs stay open to it.
    const inc = armDenies(lt, "incarnation", join(lt.root, "ws", "specialists"));
    expect(inc).not.toContain(join(claudeTmp, slug(lt.ws.specialist("performance"))));
    expect(inc).toContain(join(claudeTmp, slug(cwd)));
    expect(inc).toContain(join(claudeTmp, "s"));
  });

  it("armDenies lists a real-home path only while it exists (P5): a missing one is never masked", () => {
    const cwd = l.ws.question("B", 1, "perf-K1");
    for (const name of [".aws", ".netrc", ".npmrc", ".docker/config.json", ".sibyl"]) {
      expect(armDenies(l, "answer-B", cwd), name).not.toContain(join(fakeHome, name));
    }
    writeFileSync(join(fakeHome, ".netrc"), "");
    mkdirSync(join(fakeHome, ".sibyl"));
    const d = armDenies(l, "answer-B", cwd);
    expect(d).toContain(join(fakeHome, ".netrc"));
    expect(d).toContain(join(fakeHome, ".sibyl"));
    // Every listed path outside the run root exists now.
    for (const p of armDenies(l, "answer-B", cwd).filter((x) => !within(x, l.root))) {
      expect(existsSync(p), p).toBe(true);
    }
  });

  it("armDenies throws when a required path is missing; only credential paths are optional (I2)", () => {
    const cwd = l.ws.question("B", 1, "perf-K1");
    for (const required of [
      l.results,
      join(fakeHome, "sibyl-bench-results"),
      l.gen,
      join(l.root, "git"),
    ]) {
      rmSync(required, { recursive: true });
      expect(() => armDenies(l, "answer-B", cwd), required).toThrow(
        new RegExp(`required deny paths are missing.*${required.replaceAll("/", "\\/")}`),
      );
      ensureResultsDir(l);
      ensureRunDirs(l);
    }
    expect(() => armDenies(l, "answer-B", cwd)).not.toThrow();
    const fresh = runLayout("fresh-run", { realHome: fakeHome, base, repoRoot: repo });
    expect(() => armDenies(fresh, "answer-B", fresh.ws.question("B", 1, "perf-K1"))).toThrow(
      /required deny paths are missing/,
    );
  });

  it("ensureResultsDir makes the results parent and run results 0700, with their subdirs", () => {
    expect(mode(join(fakeHome, "sibyl-bench-results"))).toBe(0o700);
    expect(mode(l.results)).toBe(0o700);
    for (const dir of Object.values(l.dirs)) expect(mode(dir), dir).toBe(0o700);
    expect(() => ensureResultsDir(l)).not.toThrow();
    rmSync(l.results, { recursive: true });
    symlinkSync(tmp, l.results);
    expect(() => ensureResultsDir(l)).toThrow(/is a symlink/);
  });

  it("armDenies throws when the base cannot be listed for other runs, not only when it is missing (m1)", () => {
    const cwd = l.ws.question("B", 1, "perf-K1");
    chmodSync(base, 0o300);
    expect(() => armDenies(l, "answer-B", cwd)).toThrow(/EACCES/);
  });

  it("runnerGitDir keeps each workspace's git dir under root/git, outside every workspace", () => {
    const ws = l.ws.question("C", 1, "perf-K1");
    expect(runnerGitDir(l, ws)).toBe(join(l.root, "git", "ws/q/C/r1/perf-K1"));
    expect(runnerGitDir(l, l.ws.generalist)).toBe(join(l.root, "git", "ws/generalist"));
    expect(() => runnerGitDir(l, join(tmp, "elsewhere"))).toThrow(/not under the run root/);
    expect(() => runnerGitDir(l, join(l.root, "git", "x"))).toThrow(/inside the runner git store/);
    expect(armDenies(l, "generalist", l.ws.generalist)).toContain(join(l.root, "git"));
  });

  it("armDenies: incarnations keep every specialist workspace; a specialist keeps only its own", () => {
    const own = l.ws.specialist("performance");
    const specialist = armDenies(l, "specialist", own);
    expect(specialist).not.toContain(own);
    for (const s of SPECIALISTS.filter((x) => x !== "performance")) {
      expect(specialist).toContain(l.ws.specialist(s));
    }
    expect(specialist).toContain(l.ws.generalist);
    const incarnation = armDenies(l, "incarnation", own);
    for (const s of SPECIALISTS) expect(incarnation).not.toContain(l.ws.specialist(s));
    expect(incarnation).toContain(l.ws.generalist);
    expect(incarnation).toContain(l.gen);
    const generalist = armDenies(l, "generalist", l.ws.generalist);
    expect(generalist).not.toContain(l.ws.generalist);
    for (const s of SPECIALISTS) expect(generalist).toContain(l.ws.specialist(s));
    expect(() => armDenies(l, "nobody" as never, own)).toThrow(/unknown role/);
    expect(ROLES).toEqual([
      "specialist",
      "generalist",
      "register",
      "incarnation",
      "coordinator",
      "answer-B",
      "answer-C",
      "answer-D",
      "task-A",
      "task-B",
      "task-C",
      "task-D",
      "judge",
      "extract",
    ]);
  });

  it("armDenies fails closed when the repo's worktrees cannot be listed", () => {
    const notRepo = join(tmp, "not-a-repo");
    mkdirSync(notRepo);
    const bad = runLayout("pilot-1", { realHome: fakeHome, base, repoRoot: notRepo });
    expect(() => armDenies(bad, "answer-C", bad.ws.question("C", 1, "perf-K1"))).toThrow(
      /cannot list the worktrees of/,
    );
  });

  it("ensureRunDirs makes every run dir a deny names, 0700, and nothing in the real home", () => {
    const before = readdirSync(fakeHome).sort();
    ensureRunDirs(l);
    const inRoot = armDenies(l, "judge", l.root).filter((x) => within(x, l.root));
    expect(inRoot.length).toBeGreaterThan(10);
    for (const p of inRoot) expect(statSync(p).isDirectory(), p).toBe(true);
    expect(mode(l.root)).toBe(0o700);
    expect(mode(l.ws.generalist)).toBe(0o700);
    expect(readdirSync(l.gen)).toEqual([]);
    expect(readdirSync(fakeHome).sort()).toEqual(before);
    expect(() => ensureRunDirs(l)).not.toThrow();
  });
});

describe("scopeFor", () => {
  const corpus = generate(DEFAULT_SEED);

  it("scopeFor pins the pilot and full scopes", () => {
    const pilot = scopeFor("pilot", corpus);
    expect(pilot.mode).toBe("pilot");
    expect(pilot.specialists).toEqual(["performance"]);
    expect(pilot.questions.map((q) => q.id)).toEqual([
      "perf-K1",
      "perf-K2",
      "perf-K3",
      "perf-T1",
      "perf-T2",
      "perf-T3",
      "perf-R1",
      "perf-R2",
    ]);
    expect(pilot.tasks.map((t) => t.id)).toEqual(["TASK-1", "TASK-2"]);
    expect(pilot.taskScope).toEqual({ "TASK-1": ["performance"], "TASK-2": ["performance"] });
    expect(pilot.questionArms).toEqual(["A", "A0", "B", "C", "D"]);
    expect(pilot.taskArms).toEqual(["A", "B", "C", "D"]);
    expect(pilot.reps).toEqual({ A: 1, A0: 1, B: 1, C: 1, D: 1 });
    expect(pilot.autoCompactWindow).toBe(250_000);
    expect(pilot.team).toBe("A performance specialist");

    const full = scopeFor("full", corpus);
    expect(full.specialists).toEqual(["performance", "reliability", "data", "integrations"]);
    expect(full.questions).toHaveLength(48);
    expect(full.questions).toEqual(corpus.questions);
    expect(full.tasks.map((t) => t.id)).toEqual(["TASK-1", "TASK-2", "TASK-3", "TASK-4"]);
    for (const t of full.tasks) expect(full.taskScope[t.id]).toEqual(t.specialists);
    expect(full.questionArms).toEqual(["A", "A0", "B", "C", "D"]);
    expect(full.taskArms).toEqual(["A", "B", "C", "D"]);
    expect(full.reps).toEqual({ A: 2, A0: 1, B: 1, C: 2, D: 1 });
    expect(full.autoCompactWindow).toBe(1_000_000);
    expect(full.team).toBe("Four specialists (performance, reliability, data and integrations)");
  });

  it("refuses a corpus that does not hold the pinned questions and tasks", () => {
    expect(() => scopeFor("pilot", { ...corpus, questions: corpus.questions.slice(1) })).toThrow(
      /pilot scope: 7 performance questions/,
    );
    expect(() => scopeFor("full", { ...corpus, tasks: corpus.tasks.slice(1) })).toThrow(
      /full scope: 3 tasks/,
    );
    expect(() => scopeFor("pilot", { ...corpus, tasks: corpus.tasks.slice(2) })).toThrow(
      /pilot scope: no TASK-1/,
    );
  });
});

describe("run state and JSONL", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bench-state-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("STEPS runs preflight before build", () => {
    expect(STEPS).toEqual([
      "gen",
      "preflight",
      "calibrate",
      "build",
      "register",
      "smoke",
      "answer",
      "tasks",
      "extract",
      "judge",
      "report",
    ]);
  });

  it("saveState is atomic and round-trips; a bad run id is refused", () => {
    const path = join(dir, "state.json");
    expect(loadState(path)).toBeUndefined();
    const state = newState("pilot-1", "pilot", DEFAULT_SEED);
    expect(state).toEqual({
      runId: "pilot-1",
      mode: "pilot",
      seed: DEFAULT_SEED,
      steps: {},
      specialists: {},
      generalist: { sessionId: null, done: 0, catchUps: [] },
      windows: {},
    });
    state.steps.gen = "done";
    state.specialists.performance = { sessionId: "s-1", done: 3, catchUp: false };
    saveState(path, state);
    const first = statSync(path).ino;
    expect(loadState(path)).toEqual(state);
    state.specialists.performance.done = 4;
    saveState(path, state);
    // Written to a temp file and renamed over the old one: a new inode, no temp file left.
    expect(statSync(path).ino).not.toBe(first);
    expect(readdirSync(dir)).toEqual(["state.json"]);
    expect(loadState(path)?.specialists.performance?.done).toBe(4);
    expect(mode(path)).toBe(0o600);
    expect(() => newState("Bad id", "pilot", DEFAULT_SEED)).toThrow(/bad run id/);
    expect(() => saveState(path, { ...state, runId: "../x" })).toThrow(/bad run id/);
    writeFileSync(path, "{not json");
    expect(() => loadState(path)).toThrow(/state\.json/);
  });

  it("appendJsonl and readJsonl round-trip; a torn line is skipped", () => {
    const path = join(dir, "answers.jsonl");
    expect(readJsonl(path)).toEqual([]);
    appendJsonl(path, { a: 1 });
    appendJsonl(path, { a: 2 });
    expect(readJsonl<{ a: number }>(path)).toEqual([{ a: 1 }, { a: 2 }]);
    writeFileSync(path, `${readFileSync(path, "utf8")}{"a":3`);
    expect(readJsonl(path)).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it("a bad line anywhere but last is skipped and reported on stderr; a torn last line quietly (n1)", () => {
    const path = join(dir, "usage.jsonl");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      writeFileSync(path, '{"a":1}\n{"a":2');
      expect(readJsonl(path)).toEqual([{ a: 1 }]);
      expect(stderr).not.toHaveBeenCalled();
      writeFileSync(path, '{"a":1}\n{oops\n{"a":3}\n{bad\n{"a":5}\n{"a":6');
      expect(readJsonl(path)).toEqual([{ a: 1 }, { a: 3 }, { a: 5 }]);
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toBe(
        `sibyl-bench: ${path}: skipped 2 unparseable lines (2, 4)\n`,
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("an append after a torn last line starts on a new line, so the new record survives (m5)", () => {
    const path = join(dir, "answers.jsonl");
    writeFileSync(path, '{"a":1}\n{"a":2');
    appendJsonl(path, { a: 3 });
    expect(readFileSync(path, "utf8")).toBe('{"a":1}\n{"a":2\n{"a":3}\n');
    expect(readJsonl(path)).toEqual([{ a: 1 }, { a: 3 }]);
  });
});

describe("workspaces", () => {
  let tmp: string;
  let gen: string;
  let outside: string;

  /** The runner's git dir for a workspace in these tests: outside it, under `tmp/git`. */
  const gitDirOf = (ws: string) => join(tmp, "git", relative(tmp, ws));
  const git = (ws: string, ...args: string[]) =>
    execFileSync("git", [`--git-dir=${gitDirOf(ws)}`, `--work-tree=${ws}`, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  const make = (ws: string, spec: Parameters<typeof makeWorkspace>[1]) =>
    makeWorkspace(ws, spec, gitDirOf(ws));
  const diffOf = (ws: string) => workspaceDiff(ws, gitDirOf(ws));
  /** Runs `f`, returning its error instead of throwing: the safety checks come first anyway. */
  const attempt = <T>(f: () => T): T | Error => {
    try {
      return f();
    } catch (error) {
      return error as Error;
    }
  };
  const reset = (ws: string) => resetWorkspace(ws, gitDirOf(ws));
  /** A real repository at `dir`, the way a model's `git init` would make one. */
  const modelRepo = (dir: string, withCommit = false) => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
    const run = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { env, stdio: "pipe" });
    mkdirSync(dir, { recursive: true });
    run("init", "-q");
    if (withCommit) {
      writeFileSync(join(dir, "README"), "nested\n");
      run("add", "README");
      run("-c", "user.name=m", "-c", "user.email=m@x", "commit", "-q", "-m", "nested");
    }
  };

  const transcript = [
    { type: "user", message: { role: "user", content: "Read the KB." } },
    {
      type: "assistant",
      message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Done." }] },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-ws-")));
    gen = join(tmp, "gen");
    mkdirSync(join(gen, "fixture/src"), { recursive: true });
    writeFileSync(join(gen, "fixture/README.md"), "# Quillmark\n");
    writeFileSync(join(gen, "fixture/src/a.ts"), "export const a = 1;\n");
    mkdirSync(join(gen, "kb/performance/adr"), { recursive: true });
    writeFileSync(join(gen, "kb/performance/adr/ADR-1.md"), "perf kb\n");
    mkdirSync(join(gen, "kb/data"), { recursive: true });
    writeFileSync(join(gen, "kb/data/dict.md"), "data kb\n");
    mkdirSync(join(tmp, "handoffs"));
    writeFileSync(join(tmp, "handoffs/performance.md"), "perf handoff\n");
    mkdirSync(join(tmp, "transcripts"));
    writeFileSync(join(tmp, "transcripts/performance.jsonl"), transcript);
    outside = join(tmp, "outside");
    mkdirSync(outside);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("makeWorkspace places context per spec and commits it in a runner git dir outside the workspace; reset restores it; diff shows edits and new files", () => {
    const c = join(tmp, "ws/q/C/r1/perf-K1");
    make(c, {
      fixture: join(gen, "fixture"),
      kb: { from: join(gen, "kb"), specialists: ["performance", "data"], under: "context/kb" },
      handoffs: { from: join(tmp, "handoffs"), specialists: ["performance"] },
    });
    expect(readFileSync(join(c, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(c, "context/kb/performance/adr/ADR-1.md"), "utf8")).toBe("perf kb\n");
    expect(readFileSync(join(c, "context/kb/data/dict.md"), "utf8")).toBe("data kb\n");
    expect(readFileSync(join(c, "context/handoff/performance.md"), "utf8")).toBe("perf handoff\n");
    expect(existsSync(join(c, "context/transcripts"))).toBe(false);
    expect(existsSync(join(c, "kb"))).toBe(false);
    // The repository lives outside the workspace: the arm never sees a .git.
    expect(existsSync(join(c, ".git"))).toBe(false);
    expect(git(c, "log", "--format=%s %an <%ae>")).toBe("fixture bench <bench@invalid>");
    expect(git(c, "status", "--porcelain")).toBe("");
    expect(mode(c)).toBe(0o700);

    const d = join(tmp, "ws/q/D/r1/perf-K1");
    make(d, {
      fixture: join(gen, "fixture"),
      kb: { from: join(gen, "kb"), specialists: ["performance"], under: "context/kb" },
      transcripts: { from: join(tmp, "transcripts"), specialists: ["performance"] },
    });
    expect(readFileSync(join(d, "context/transcripts/performance.txt"), "utf8")).toBe(
      renderTranscript(join(tmp, "transcripts/performance.jsonl")),
    );
    expect(existsSync(join(d, "context/handoff"))).toBe(false);

    const s = join(tmp, "ws/specialists/performance");
    mkdirSync(s, { recursive: true });
    make(s, {
      fixture: join(gen, "fixture"),
      kb: { from: join(gen, "kb"), specialists: ["performance"], under: "kb" },
    });
    expect(readFileSync(join(s, "kb/performance/adr/ADR-1.md"), "utf8")).toBe("perf kb\n");
    expect(() => make(s, { fixture: join(gen, "fixture") })).toThrow(/not empty/);
    expect(() =>
      makeWorkspace(join(tmp, "ws/x"), { fixture: join(gen, "fixture") }, join(tmp, "ws/x/g")),
    ).toThrow(/git dir .* must lie outside the workspace/);

    writeFileSync(join(c, "src/a.ts"), "export const a = 2;\n");
    writeFileSync(join(c, "src/new.ts"), "export const b = 3;\n");
    const diff = diffOf(c);
    expect(diff).toContain("-export const a = 1;");
    expect(diff).toContain("+export const a = 2;");
    expect(diff).toContain("new file mode");
    expect(diff).toContain("+export const b = 3;");
    expect(diff).not.toContain("context/");
    reset(c);
    expect(readFileSync(join(c, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(existsSync(join(c, "src/new.ts"))).toBe(false);
    expect(git(c, "status", "--porcelain", "--ignored")).toBe("");
    expect(diffOf(c)).toBe("");
    removeWorkspace(c, gitDirOf(c));
    expect(existsSync(c)).toBe(false);
    expect(existsSync(gitDirOf(c))).toBe(false);
  });

  it("C1: a .git a model planted, its index linked outside, is never read or written", () => {
    const ws = join(tmp, "ws/t/C/r1/TASK-1");
    make(ws, { fixture: join(gen, "fixture") });
    // The model's own repository in the workspace, its index a link to a missing outside path:
    // git writing that index through the link would create the outside file.
    modelRepo(ws);
    rmSync(join(ws, ".git/index"), { force: true });
    symlinkSync(join(outside, "created-by-git"), join(ws, ".git/index"));
    writeFileSync(join(ws, "src/a.ts"), "export const a = 9;\n");
    const diff = attempt(() => diffOf(ws));
    attempt(() => reset(ws));
    attempt(() => diffOf(ws));
    // Nothing outside the workspace was made, first of all.
    expect(readdirSync(outside)).toEqual([]);
    expect(diff).toContain("+export const a = 9;");
    expect(existsSync(join(ws, ".git"))).toBe(false);
    expect(readFileSync(join(ws, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
  });

  it("C1: nested repositories whose indexes link outside are never entered", () => {
    const ws = join(tmp, "ws/t/B/r1/TASK-1");
    make(ws, { fixture: join(gen, "fixture") });
    const other = join(outside, "other-repo");
    modelRepo(other);
    writeFileSync(join(other, "f"), "x");
    execFileSync("git", ["-C", other, "add", "f"], { stdio: "pipe" });
    const otherIndex = readFileSync(join(other, ".git/index"));
    // With a commit, git would stage them as gitlinks and look inside on the next call.
    modelRepo(join(ws, "sub"), true);
    rmSync(join(ws, "sub/.git/index"), { force: true });
    symlinkSync(join(other, ".git/index"), join(ws, "sub/.git/index"));
    modelRepo(join(ws, "sub2"), true);
    rmSync(join(ws, "sub2/.git/index"), { force: true });
    symlinkSync(join(outside, "created-by-git"), join(ws, "sub2/.git/index"));
    writeFileSync(join(ws, "sub/b.ts"), "export const b = 1;\n");
    const diff = attempt(() => diffOf(ws));
    attempt(() => diffOf(ws));
    attempt(() => reset(ws));
    expect(readdirSync(outside)).toEqual(["other-repo"]);
    expect(readFileSync(join(other, ".git/index"))).toEqual(otherIndex);
    expect(diff).toContain("+export const b = 1;");
    expect(diff).not.toContain("Subproject commit");
  });

  it("C2: a nested repository's clean filter never runs; its files are diffed as plain files", () => {
    const ws = join(tmp, "ws/t/D/r1/TASK-1");
    make(ws, { fixture: join(gen, "fixture") });
    const marker = join(outside, "filter-ran");
    modelRepo(join(ws, "sub"), true);
    writeFileSync(
      join(ws, "sub/.git/config"),
      `[core]\n\trepositoryformatversion = 0\n[filter "x"]\n\tclean = touch ${marker}\n\tsmudge = touch ${marker}\n`,
    );
    writeFileSync(join(ws, "sub/.gitattributes"), "* filter=x\n");
    writeFileSync(join(ws, "sub/file.ts"), "export const f = 1;\n");
    // A same-size edit with a later mtime: git must hash it, through the filter, to see it.
    writeFileSync(join(ws, "sub/README"), "nesteD\n");
    const later = new Date(Date.now() + 10_000);
    utimesSync(join(ws, "sub/README"), later, later);
    writeFileSync(join(ws, ".gitattributes"), "* filter=x\n");
    // Twice: the first add would stage sub/ as a gitlink, the next status would enter it.
    const first = attempt(() => diffOf(ws));
    const second = attempt(() => diffOf(ws));
    attempt(() => reset(ws));
    // The filter never ran, first of all.
    expect(existsSync(marker)).toBe(false);
    expect(first).toContain("+export const f = 1;");
    expect(first).not.toContain("Subproject commit");
    expect(second).toBe(first);
    expect(existsSync(join(ws, "sub"))).toBe(false);
  });

  it("a model's ignore rules cannot hide a new file from the diff (n3)", () => {
    const ws = join(tmp, "ws/t/A/r1/TASK-2");
    make(ws, { fixture: join(gen, "fixture") });
    writeFileSync(join(ws, ".gitignore"), "*.ts\nsecret/\n");
    mkdirSync(join(ws, "src/deep"), { recursive: true });
    writeFileSync(join(ws, "src/deep/.gitignore"), "*\n");
    writeFileSync(join(ws, "src/hidden.ts"), "export const hidden = 1;\n");
    writeFileSync(join(ws, "src/deep/also.ts"), "export const also = 2;\n");
    mkdirSync(join(ws, "secret"));
    writeFileSync(join(ws, "secret/note.md"), "kept out?\n");
    const diff = diffOf(ws);
    expect(diff).toContain("+export const hidden = 1;");
    expect(diff).toContain("+export const also = 2;");
    expect(diff).toContain("+kept out?");
    reset(ws);
    expect(existsSync(join(ws, "src/hidden.ts"))).toBe(false);
    expect(existsSync(join(ws, "secret"))).toBe(false);
  });

  it("removeGitEntries finds every .git at any depth without following links, and removes only those", () => {
    const ws = join(tmp, "ws/q/B/r1/perf-K1");
    make(ws, { fixture: join(gen, "fixture") });
    mkdirSync(join(ws, "a/b"), { recursive: true });
    writeFileSync(join(ws, "a/b/.git"), "gitdir: /elsewhere\n");
    mkdirSync(join(ws, ".GIT"));
    mkdirSync(join(outside, "repo/.git"), { recursive: true });
    symlinkSync(join(outside, "repo"), join(ws, "linked"));
    symlinkSync(join(outside, "repo/.git"), join(ws, "src/.git"));
    expect(removeGitEntries(ws).sort()).toEqual(
      [join(ws, ".GIT"), join(ws, "a/b/.git"), join(ws, "src/.git")].sort(),
    );
    expect(existsSync(join(outside, "repo/.git"))).toBe(true);
    expect(existsSync(join(ws, "src/a.ts"))).toBe(true);
    expect(removeGitEntries(ws)).toEqual([]);
  });

  it("the runner git wrap hides the real home, /tmp and /var/tmp and lets only the workspace and its git dir be written", () => {
    const ws = join(tmp, "ws/q/A/r1/perf-K1");
    make(ws, { fixture: join(gen, "fixture") });
    const wrap = runnerGitWrap(ws, gitDirOf(ws));
    const run = (script: string) =>
      spawnSync(wrap[0], [...wrap.slice(1), "sh", "-c", script], { encoding: "utf8" });
    const r = run(
      [
        `touch ${join(ws, "in-ws")}`,
        `touch ${join(gitDirOf(ws), "in-git")}`,
        `touch ${join(outside, "escaped")} 2>/dev/null`,
        `ls -A ${realHome()} | wc -l`,
        `ls -A /var/tmp | wc -l`,
      ].join("; "),
    );
    expect(existsSync(join(ws, "in-ws"))).toBe(true);
    expect(existsSync(join(gitDirOf(ws), "in-git"))).toBe(true);
    expect(existsSync(join(outside, "escaped"))).toBe(false);
    expect(r.stdout.trim().split(/\s+/)).toEqual(["0", "0"]);
  });

  it("pins layer (c): the runner's git flags, and an env with no GIT_* of the caller's and no user or system config", () => {
    expect(SAFE_GIT_FLAGS).toEqual([
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "core.excludesFile=/dev/null",
      "-c",
      "core.logAllRefUpdates=false",
    ]);
    vi.stubEnv("GIT_DIR", "/elsewhere/.git");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "filter.evil.clean");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "touch filter-ran");
    try {
      const env = runnerGitEnv();
      expect(
        Object.keys(env)
          .filter((k) => k.startsWith("GIT_"))
          .sort(),
      ).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT"]);
      expect(env).toMatchObject({
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      });
      // The caller's env cannot reach runner git: the filter it defines never runs on the add.
      const ws = join(tmp, "ws/t/C/r1/TASK-1");
      make(ws, { fixture: join(gen, "fixture") });
      writeFileSync(join(ws, ".gitattributes"), "* filter=evil\n");
      writeFileSync(join(ws, "src/a.ts"), "export const a = 5;\n");
      expect(diffOf(ws)).toContain("+export const a = 5;");
      expect(existsSync(join(ws, "filter-ran"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("removeWorkspace and resetWorkspace get through dirs a model made unreadable, and never chmod through a link", () => {
    const ws = join(tmp, "ws/t/B/r1/TASK-1");
    make(ws, { fixture: join(gen, "fixture") });
    mkdirSync(join(ws, "locked/deeper"), { recursive: true });
    writeFileSync(join(ws, "locked/deeper/x.txt"), "x\n");
    chmodSync(join(ws, "locked/deeper"), 0o000);
    chmodSync(join(ws, "locked"), 0o000);
    chmodSync(join(ws, "src"), 0o500);
    const guarded = join(outside, "guarded");
    mkdirSync(guarded);
    chmodSync(guarded, 0o500);
    symlinkSync(guarded, join(ws, "link"));
    reset(ws);
    expect(existsSync(join(ws, "locked"))).toBe(false);
    expect(existsSync(join(ws, "link"))).toBe(false);
    expect(readFileSync(join(ws, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(mode(guarded)).toBe(0o500);
    mkdirSync(join(ws, "again"));
    chmodSync(join(ws, "again"), 0o000);
    removeWorkspace(ws, gitDirOf(ws));
    expect(existsSync(ws)).toBe(false);
    chmodSync(guarded, 0o700);
  });

  it("commitWorkspace snapshots the workspace: reset and diff then start from the snapshot", () => {
    const ws = join(tmp, "ws/generalist");
    make(ws, { fixture: join(gen, "fixture") });
    writeFileSync(join(ws, "notes.md"), "the generalist's notes\n");
    commitWorkspace(ws, gitDirOf(ws), "generalist");
    commitWorkspace(ws, gitDirOf(ws), "generalist");
    expect(git(ws, "log", "--format=%s")).toBe("generalist\ngeneralist\nfixture");
    expect(diffOf(ws)).toBe("");
    writeFileSync(join(ws, "task.ts"), "export {};\n");
    expect(diffOf(ws)).toContain("task.ts");
    expect(diffOf(ws)).not.toContain("notes.md");
    reset(ws);
    expect(existsSync(join(ws, "notes.md"))).toBe(true);
    expect(existsSync(join(ws, "task.ts"))).toBe(false);
  });

  it("refuses to run runner git without bwrap", () => {
    const ws = join(tmp, "ws/q/A/r1/perf-K2");
    vi.stubEnv("PATH", "/nonexistent");
    try {
      expect(() => make(ws, { fixture: join(gen, "fixture") })).toThrow(
        /bwrap not found: runner git cannot run safely/,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
