import { execFileSync, spawn, spawnSync } from "node:child_process";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repoCommit, runLive } from "../../bench/run-live";
import { DEFAULT_COST_WEIGHTS, type MeterEntry } from "../../bench/src/harness/meter";
import { incarnationConfig } from "../../bench/src/harness/runtimes";
import { type RunLayout, runLayout } from "../../bench/src/run/layout";
import { readJsonl } from "../../bench/src/run/state";
import { CALIBRATION_PATH } from "../../bench/src/steps/judge";
import { commit, initRepo } from "../helpers/git-repo";
import { realHome } from "../helpers/live-home";

// The live entry point end to end, with a stub `claude` (never the real CLI): a PATH of the
// stub's dir, /usr/bin and /bin, which hold no `claude`; a fake real home with a dummy
// credentials file; a temp bench base and a stub repository. Nothing touches the real home,
// /var/tmp or the real results dir.
//
// Every live run is its own process (a driver calling `runLive`) inside bwrap with a private
// /tmp: the live home's TMPDIR (`/tmp/sbl-…`, fixed by the harness) then never races the other
// test files' /tmp checks, and the run's own /tmp leak check runs against a real /tmp.

const REPO = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const LOCK = JSON.parse(readFileSync(join(REPO, "bench/corpus.lock.json"), "utf8"));
const SYSTEM_DIRS = ["/usr/bin", "/bin"];
const BWRAP = "/usr/bin/bwrap";

let tmp: string;
let home: string;
let base: string;
let repo: string;
let stub: string;
let testPath: string;

/** Writes the stub `claude`: `--version`, or a JSON result as `<stub>/mode` says. */
function writeStub(dir: string): void {
  const script = `#!${process.execPath}
const fs = require("node:fs");
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
if (args.includes("--version")) { const v = dir + "/version"; process.stdout.write((fs.existsSync(v) ? fs.readFileSync(v, "utf8").trim() : "9.9.9 (stub)") + "\\n"); process.exit(0); }
const mode = fs.readFileSync(dir + "/mode", "utf8").trim();
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, home: process.env.HOME, config: process.env.CLAUDE_CONFIG_DIR }) + "\\n");
  if (mode === "hang") { fs.writeFileSync(dir + "/hang.pid", String(process.pid)); setInterval(() => {}, 1000); return; }
  const zero = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
  if (mode === "limit") {
    process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "Claude AI usage limit reached|1765000000", session_id: "", usage: zero }));
    process.exit(1);
  }
  const labels = new Map(JSON.parse(fs.readFileSync(${JSON.stringify(CALIBRATION_PATH)}, "utf8")).map((c) => [c.candidate, c.label]));
  const items = input.split("\\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l.trim().replace(/,$/, "")));
  const grades = items.map((i) => ({ id: i.id, grade: labels.get(i.candidate) || "miss", reason: "stub" }));
  const usage = { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 7, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10 } };
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", session_id: "00000000-0000-4000-8000-0000000000aa", usage, structured_output: { grades }, total_cost_usd: 0.01 }));
});
`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claude"), script);
  chmodSync(join(dir, "claude"), 0o755);
  writeFileSync(join(dir, "mode"), "ok\n");
}

const setMode = (mode: "ok" | "limit" | "hang") => writeFileSync(join(stub, "mode"), `${mode}\n`);
const stubCalls = () =>
  existsSync(join(stub, "calls.jsonl"))
    ? readFileSync(join(stub, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; home: string; config: string })
    : [];

const layout = (runId: string): RunLayout =>
  runLayout(runId, { realHome: home, base, repoRoot: repo, sysTmp: join(tmp, "systmp") });

const PILOT = (runId: string, ...more: string[]) => ["--run-id", runId, "--mode", "pilot", ...more];

/** A no-op preflight: the real one probes the sandbox with a model; the gate still needs it. */
const NOOP_PREFLIGHT = "{ preflight: async () => {} }";

/**
 * A driver that runs `runLive` with a fake real home, a temp base and a stub repo (plus `extra`
 * options), and with the step functions `fns` (TypeScript source; it may use `fs`, `spawn`,
 * `runLive`, `o` and `report(value)`, which saves a value for the test to read: `reported()`).
 */
function writeDriver(fns: string, extra: Record<string, unknown> = {}): string {
  const driver = join(tmp, `driver-${Math.random().toString(36).slice(2)}.ts`);
  const o = {
    env: { SIBYL_LIVE: "1" },
    realHome: home,
    base,
    repoRoot: repo,
    sysTmp: join(tmp, "systmp"),
    liveEnv: {},
    ...extra,
  };
  writeFileSync(
    driver,
    [
      'import * as fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      `import { runLive } from ${JSON.stringify(join(REPO, "bench/run-live.ts"))};`,
      `fs.writeFileSync(${JSON.stringify(join(tmp, "driver.pid"))}, String(process.pid));`,
      `const report = (value: unknown) => fs.writeFileSync(${JSON.stringify(join(tmp, "reported.json"))}, JSON.stringify(value));`,
      `const o = { ...${JSON.stringify(o)}, fns: ${fns} };`,
      "void spawn;",
      "void report;",
      "runLive(process.argv.slice(2), o).then((code) => process.exit(code));",
    ].join("\n"),
  );
  return driver;
}

const reported = () => JSON.parse(readFileSync(join(tmp, "reported.json"), "utf8"));

/**
 * The command that runs a driver: under bwrap, with a private /tmp and the test dir bound in;
 * or, with `sandbox: false`, as a plain process (only for a run that refuses before its live
 * session, so it makes nothing in /tmp: a process in a sibling bwrap cannot read another's
 * `/proc/<pid>/environ`, which the reaping of a crashed run's children checks).
 */
function command(driver: string, args: string[], sandbox = true): [string, string[]] {
  if (!sandbox) return [process.execPath, ["--import", "tsx", driver, ...args]];
  return [
    BWRAP,
    [
      "--dev-bind",
      "/",
      "/",
      "--tmpfs",
      "/tmp",
      "--bind",
      tmp,
      tmp,
      "--die-with-parent",
      "--",
      process.execPath,
      "--import",
      "tsx",
      driver,
      ...args,
    ],
  ];
}

const driverEnv = () => ({
  PATH: testPath,
  HOME: home,
  SIBYL_LIVE: "1",
  // tsx's cache, kept across this test's runs (the private /tmp is new each time).
  TMPDIR: join(tmp, "t"),
});

/** Runs the live CLI on `args` to the end; its exit code and output. */
function live(
  args: string[],
  fns = NOOP_PREFLIGHT,
  extra: Record<string, unknown> = {},
  sandbox = true,
) {
  const [cmd, cmdArgs] = command(writeDriver(fns, extra), args, sandbox);
  const r = spawnSync(cmd, cmdArgs, {
    cwd: REPO,
    env: driverEnv(),
    encoding: "utf8",
    timeout: 120_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Starts the live CLI on `args`; for signals and kills. */
function drive(args: string[], fns = NOOP_PREFLIGHT) {
  const [cmd, cmdArgs] = command(writeDriver(fns), args);
  const child = spawn(cmd, cmdArgs, { cwd: REPO, env: driverEnv(), stdio: "pipe" });
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += String(c);
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
  return {
    exited,
    stderr: () => stderr,
    pid: () => Number(readFileSync(join(tmp, "driver.pid"), "utf8")),
  };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(ready: () => boolean, what: () => string, tries = 600): Promise<void> {
  for (let i = 0; i < tries && !ready(); i++) await new Promise((r) => setTimeout(r, 100));
  expect(ready(), what()).toBe(true);
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-live-")));
  home = join(tmp, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), '{"dummy":true}\n', { mode: 0o600 });
  writeFileSync(join(home, ".bashrc"), "# fake\n");
  base = join(tmp, "base");
  repo = join(tmp, "repo");
  mkdirSync(repo);
  initRepo(repo);
  commit(repo);
  stub = join(tmp, "stub");
  writeStub(stub);
  mkdirSync(join(tmp, "t"));
  // No real claude is reachable: the stub's dir first, then system dirs that hold none.
  for (const dir of SYSTEM_DIRS) expect(existsSync(join(dir, "claude")), dir).toBe(false);
  testPath = [stub, ...SYSTEM_DIRS].join(":");
  const found = execFileSync("/bin/sh", ["-c", "command -v claude"], {
    env: { PATH: testPath },
    encoding: "utf8",
  }).trim();
  expect(found).toBe(join(stub, "claude"));
  expect(existsSync(BWRAP)).toBe(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  // A test that failed half way may leave a hanging stub: it is this test's, by its pid file.
  try {
    const pid = Number(readFileSync(join(stub, "hang.pid"), "utf8"));
    if (alive(pid)) process.kill(pid, "SIGKILL");
  } catch {
    // None.
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("run-live", () => {
  it("run-live exits 2 without SIBYL_LIVE=1 and creates no results dir", async () => {
    const runId = `optout-${process.pid}`;
    const results = join(realHome(), "sibyl-bench-results");
    const resultsBefore = existsSync(results);
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", "bench/run-live.ts", ...PILOT(runId)],
      { cwd: REPO, env: { PATH: testPath, HOME: home }, encoding: "utf8", timeout: 60_000 },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/SIBYL_LIVE=1/);
    expect(existsSync(join(results, runId))).toBe(false);
    expect(existsSync(results)).toBe(resultsBefore);
    expect(existsSync(join("/var/tmp/sibyl-bench", runId))).toBe(false);
    expect(stubCalls()).toEqual([]);

    // In process too: opted out, or opted in with bad arguments, nothing is made.
    const err: string[] = [];
    const o = { realHome: home, base, repoRoot: repo, err: (line: string) => err.push(line) };
    expect(await runLive(PILOT("x-1"), { ...o, env: {} })).toBe(2);
    expect(
      await runLive(["--run-id", "x-1", "--mode", "smoke"], { ...o, env: { SIBYL_LIVE: "1" } }),
    ).toBe(2);
    expect(readdirSync(home).sort()).toEqual([".bashrc", ".claude"]);
    expect(existsSync(base)).toBe(false);
  });

  it("run as a script, run-live refuses (exit 2, nothing made) unless TMPDIR is the run's root/tmp: start it with npm run bench:live (F1b)", () => {
    const runId = `tmpdir-${process.pid}`;
    const results = join(realHome(), "sibyl-bench-results");
    const resultsBefore = existsSync(results);
    // Opted in with the real layout: sealed, so that even a regression past the refusal could
    // write nothing real (the real home read-only, /var/tmp and /tmp private).
    const r = spawnSync(
      BWRAP,
      [
        "--dev-bind",
        "/",
        "/",
        "--ro-bind",
        realHome(),
        realHome(),
        "--tmpfs",
        "/var/tmp",
        "--tmpfs",
        "/tmp",
        "--bind",
        tmp,
        tmp,
        "--die-with-parent",
        "--",
        process.execPath,
        "--import",
        "tsx",
        "bench/run-live.ts",
        ...PILOT(runId),
      ],
      {
        cwd: REPO,
        env: { PATH: testPath, HOME: home, SIBYL_LIVE: "1", TMPDIR: join(tmp, "t") },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(
      /TMPDIR .* must be the run's \/var\/tmp\/sibyl-bench\/tmpdir-\d+\/tmp/,
    );
    expect(r.stderr).toMatch(/npm run bench:live/);
    expect(existsSync(join(results, runId))).toBe(false);
    expect(existsSync(results)).toBe(resultsBefore);
    expect(existsSync(join("/var/tmp/sibyl-bench", runId))).toBe(false);
    expect(stubCalls()).toEqual([]);
  });

  it("gen and calibrate end to end on the stub: results before the guard, manifest, config, guard, cleanup", () => {
    const r = live(PILOT("pilot-1", "--steps", "gen,preflight,calibrate"));
    expect(r.code, r.err).toBe(0);
    expect(r.err).not.toMatch(/error|failed/i);
    const l = layout("pilot-1");
    // The private results dir, made before the guard: the guard passed.
    expect(statSync(join(home, "sibyl-bench-results")).mode & 0o777).toBe(0o700);
    expect(statSync(l.results).mode & 0o777).toBe(0o700);
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(/GUARD PASS/);
    expect(r.out).toMatch(/GUARD PASS/);
    const manifest = JSON.parse(readFileSync(l.files.manifest, "utf8"));
    expect(manifest).toMatchObject({
      runId: "pilot-1",
      mode: "pilot",
      seed: "quillmark-1",
      corpusDigest: LOCK.digest,
      claudeVersion: "9.9.9 (stub)",
      model: "claude-opus-5-5",
      effort: "medium",
      autoCompactWindow: 250_000,
      costWeights: DEFAULT_COST_WEIGHTS,
    });
    expect(manifest.repoCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(manifest.limits.coordinator).toEqual({ maxTurns: 40, timeoutMs: 1_800_000 });
    expect(manifest.processes).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(l.sibylHome, "config.json"), "utf8"))).toEqual(
      JSON.parse(JSON.stringify(incarnationConfig(l))),
    );
    expect(JSON.parse(readFileSync(join(l.gen, "manifest.json"), "utf8")).digest).toBe(LOCK.digest);
    expect(JSON.parse(readFileSync(l.files.state, "utf8")).steps).toEqual({
      gen: "done",
      preflight: "done",
      calibrate: "done",
    });
    expect(JSON.parse(readFileSync(l.files.calibration, "utf8")).pass).toBe(true);
    // The judge ran in the live home, with the pinned model and effort, never --bare.
    const calls = stubCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].home).toBe(join(l.liveRoot, "home"));
    expect(calls[0].config).toBe(join(l.liveRoot, "home", ".claude"));
    expect(calls[0].args).toEqual(expect.arrayContaining(["--model", "claude-opus-5-5"]));
    expect(calls[0].args).toEqual(expect.arrayContaining(["--effort", "medium"]));
    expect(calls[0].args).not.toContain("--bare");
    // A judge's exit cannot be attributed by session id: no split, weighted 2.0 (M7).
    const calibrateEntry = readJsonl<MeterEntry>(l.files.usage)[0];
    expect(calibrateEntry).toMatchObject({ phase: "calibrate", usage: { cacheCreation: 10 } });
    expect(calibrateEntry.usage).not.toHaveProperty("cacheCreation1h");
    // Shut down: the copy, the lock, the session marker and the group files are gone.
    expect(existsSync(join(l.liveRoot, "home", ".claude", ".credentials.json"))).toBe(false);
    expect(existsSync(join(l.root, "run.lock"))).toBe(false);
    expect(existsSync(join(l.results, "session-open.json"))).toBe(false);
    expect(readdirSync(l.coord).filter((n) => n.startsWith("groups-"))).toEqual([]);
    expect(readdirSync(home).sort()).toEqual([".bashrc", ".claude", "sibyl-bench-results"]);

    // The same command again: every step done, nothing run; the manifest gains a process.
    expect(JSON.parse(readFileSync(l.files.state, "utf8")).preflightClaudeVersion).toBe(
      "9.9.9 (stub)",
    );
    expect(live(PILOT("pilot-1", "--steps", "gen,preflight,calibrate")).code).toBe(0);
    expect(stubCalls()).toHaveLength(1);
    expect(JSON.parse(readFileSync(l.files.manifest, "utf8")).processes).toHaveLength(2);
    expect(readFileSync(join(l.results, "run.log"), "utf8")).not.toMatch(/runs again/);
    // The CLI moved: the preflight runs again on resume (m5), the calibration stays done.
    writeFileSync(join(stub, "version"), "9.9.10 (stub)\n");
    expect(live(PILOT("pilot-1", "--steps", "gen,preflight,calibrate")).code).toBe(0);
    expect(readFileSync(join(l.results, "run.log"), "utf8")).toMatch(
      /preflight: it passed on CLI 9\.9\.9 \(stub\), now 9\.9\.10 \(stub\): it runs again/,
    );
    expect(JSON.parse(readFileSync(l.files.state, "utf8")).preflightClaudeVersion).toBe(
      "9.9.10 (stub)",
    );
    expect(stubCalls()).toHaveLength(1);
    rmSync(join(stub, "version"));

    // Another mode for the same run is refused.
    const other = live(["--run-id", "pilot-1", "--mode", "full", "--steps", "gen"]);
    expect(other.code).toBe(1);
    expect(other.err).toMatch(/started as pilot/);
  }, 120_000);

  it("a usage limit pauses with exit 3 and the state saved; the same command resumes", () => {
    setMode("limit");
    expect(live(PILOT("pilot-2", "--steps", "gen,preflight,calibrate")).code).toBe(3);
    const l = layout("pilot-2");
    expect(JSON.parse(readFileSync(l.files.state, "utf8")).steps).toEqual({
      gen: "done",
      preflight: "done",
    });
    expect(existsSync(l.files.calibration)).toBe(false);
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(/GUARD PASS/);
    expect(existsSync(join(l.liveRoot, "home", ".claude", ".credentials.json"))).toBe(false);
    setMode("ok");
    expect(live(PILOT("pilot-2", "--steps", "gen,preflight,calibrate")).code).toBe(0);
    expect(JSON.parse(readFileSync(l.files.state, "utf8")).steps).toEqual({
      gen: "done",
      preflight: "done",
      calibrate: "done",
    });
  }, 120_000);

  it("a guard failure exits 1 and keeps the results; a leftover in /tmp exits 1", () => {
    // The incident class: a new dotfile in the real home.
    const dotfile = `{ preflight: async () => { fs.writeFileSync(${JSON.stringify(join(home, ".bash_profile"))}, ""); } }`;
    const r = live(PILOT("pilot-3", "--steps", "gen,preflight"), dotfile);
    expect(r.code).toBe(1);
    const l = layout("pilot-3");
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(/GUARD FAILED/);
    expect(r.err).toMatch(/GUARD FAILED/);
    expect(existsSync(l.files.state)).toBe(true);
    expect(existsSync(join(l.liveRoot, "home", ".claude", ".credentials.json"))).toBe(false);
    rmSync(join(home, ".bash_profile"));

    // In the run's (private, real) /tmp.
    const leftover = `{ preflight: async () => { fs.mkdirSync("/tmp/sbl-leftover"); fs.mkdirSync("/tmp/unrelated"); } }`;
    const leak = live(PILOT("pilot-4", "--steps", "gen,preflight"), leftover);
    expect(leak.code).toBe(1);
    expect(leak.err).toMatch(/left entries in \/tmp: sbl-leftover/);
    expect(leak.err).not.toMatch(/unrelated/);
  }, 120_000);

  it("startup order: kill and crash handlers before the live home's, the lock held, the marker written, the env live, before any step", () => {
    const l = layout("pilot-5");
    const fns = `{
      preflight: async () => {
        const named = (event: string) => process.listeners(event as "exit").map((f) => f.name);
        const errs: string[] = [];
        const second = await runLive(${JSON.stringify(PILOT("pilot-5", "--steps", "gen"))}, {
          ...o,
          fns: {},
          err: (line: string) => errs.push(line),
        });
        report({
          exit: named("exit"),
          term: named("SIGTERM"),
          int: named("SIGINT"),
          hup: named("SIGHUP"),
          uncaught: named("uncaughtException"),
          rejection: named("unhandledRejection"),
          lock: fs.readFileSync(${JSON.stringify(join(l.root, "run.lock"))}, "utf8").trim(),
          pid: String(process.pid),
          marker: fs.existsSync(${JSON.stringify(join(l.results, "session-open.json"))}),
          sibylHome: process.env.SIBYL_HOME,
          home: process.env.HOME,
          runDirs: fs.existsSync(${JSON.stringify(l.gen)}) && fs.existsSync(${JSON.stringify(join(l.root, "ws", "q", "A"))}),
          second,
          secondErr: errs.join("\\n"),
        });
      },
    }`;
    const r = live(PILOT("pilot-5", "--steps", "gen,preflight"), fns);
    expect(r.code, r.err).toBe(0);
    const seen = reported();
    // Children die first: the bench's handlers come before the live home's cleanup.
    expect(seen.exit[0]).toBe("killChildrenFirst");
    expect(seen.exit.length).toBeGreaterThanOrEqual(2);
    for (const k of ["term", "int", "hup"]) {
      expect(seen[k][0], k).toBe("onBenchSignal");
      expect(seen[k].length, k).toBeGreaterThanOrEqual(2);
    }
    expect(seen.uncaught).toContain("onBenchCrash");
    expect(seen.rejection).toContain("onBenchCrash");
    expect(seen.lock).toBe(seen.pid);
    expect(seen.marker).toBe(true);
    expect(seen.sibylHome).toBe(l.sibylHome);
    expect(seen.home).toBe(join(l.liveRoot, "home"));
    expect(seen.runDirs).toBe(true);
    expect(seen.second).toBe(1);
    expect(seen.secondErr).toMatch(/in use by process/);
    // A stale lock (a process that is gone) is taken over.
    writeFileSync(join(l.root, "run.lock"), "999999999\n");
    expect(live(PILOT("pilot-5", "--steps", "gen")).code).toBe(0);
    // A takeover another process left half done blocks, naming the file (M3).
    writeFileSync(join(l.root, "run.lock"), "999999999\n");
    writeFileSync(join(l.root, "run.lock.takeover"), "999999998\n");
    const blocked = live(PILOT("pilot-5", "--steps", "gen"));
    expect(blocked.code).toBe(1);
    expect(blocked.err).toMatch(/run\.lock\.takeover/);
    rmSync(join(l.root, "run.lock.takeover"));
    expect(live(PILOT("pilot-5", "--steps", "gen")).code).toBe(0);
    expect(existsSync(join(l.root, "run.lock"))).toBe(false);
  }, 180_000);

  it("--clean removes the run root only once the report step is done and its verdict is not INCOMPLETE (I5)", () => {
    const l = layout("pilot-6");
    const first = live(PILOT("pilot-6", "--steps", "gen", "--clean"));
    expect(first.code).toBe(0);
    expect(existsSync(l.root)).toBe(true);
    expect(first.err).toMatch(/not cleaning/);
    // The real report of a run with nothing answered: INCOMPLETE, so the root stays.
    const incomplete = live(PILOT("pilot-6", "--steps", "gen,preflight,report", "--clean"));
    expect(incomplete.code).toBe(0);
    expect(existsSync(l.files.reportMd)).toBe(true);
    expect(existsSync(l.root)).toBe(true);
    expect(incomplete.err).toMatch(/not cleaning/);
    // A finished report with a verdict: the root goes, the results stay.
    const report = `{
      preflight: async () => {},
      report: async () => {
        fs.writeFileSync(${JSON.stringify(l.files.reportMd)}, "# report\\n");
        fs.writeFileSync(${JSON.stringify(l.files.reportJson)}, JSON.stringify({ verdict: { label: "PILOT SIGNAL: PASS" } }));
        return true;
      },
    }`;
    const done = live(PILOT("pilot-6", "--steps", "gen,preflight,report", "--clean"), report);
    expect(done.code, done.err).toBe(0);
    expect(existsSync(l.root)).toBe(false);
    expect(existsSync(l.files.manifest)).toBe(true);
  }, 180_000);

  it("shutdown stops every recorded child group of the run, the MCP server's too (I4)", async () => {
    const l = layout("pilot-9");
    const fns = `{
      preflight: async () => {
        // A grandchild an MCP server started and recorded, still running (deaf to SIGTERM).
        const sleeper = spawn("/bin/sh", ["-c", "trap '' TERM; sleep 60"], {
          detached: true,
          stdio: "ignore",
          env: { PATH: "/usr/bin:/bin", HOME: ${JSON.stringify(join(l.liveRoot, "home"))} },
        });
        fs.writeFileSync(${JSON.stringify(join(l.coord, "groups-424242.json"))}, JSON.stringify([sleeper.pid]));
        report({ pid: sleeper.pid });
        await new Promise((r) => setTimeout(r, 300));
      },
    }`;
    const r = live(PILOT("pilot-9", "--steps", "gen,preflight"), fns);
    expect(r.code, r.err).toBe(0);
    const { pid } = reported();
    try {
      await waitFor(
        () => !alive(pid),
        () => `the recorded group ${pid} is still running`,
        20,
      );
    } finally {
      if (alive(pid)) process.kill(-pid, "SIGKILL");
    }
    expect(existsSync(join(l.coord, "groups-424242.json"))).toBe(false);
  }, 120_000);

  it("repoCommit asks git for status without optional locks (M8)", () => {
    const bin = join(tmp, "gitbin");
    mkdirSync(bin);
    const log = join(tmp, "git-calls");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> ${log}\nexec /usr/bin/git "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
    expect(repoCommit(repo)).toMatch(/^[0-9a-f]{40}$/);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    const status = calls.filter((c) => c.includes("status"));
    expect(status.length).toBeGreaterThan(0);
    for (const c of status) expect(c).toMatch(/^--no-optional-locks /);
  });

  it("a partly written gen/ is cleared before the corpus is written; a moved lock stops the run", () => {
    const l = layout("pilot-7");
    mkdirSync(join(l.gen, "kb"), { recursive: true });
    writeFileSync(join(l.gen, "registry.json"), "{ torn");
    expect(live(PILOT("pilot-7", "--steps", "gen")).code).toBe(0);
    expect(JSON.parse(readFileSync(join(l.gen, "manifest.json"), "utf8")).digest).toBe(LOCK.digest);
    expect(readFileSync(join(l.gen, "registry.json"), "utf8")).not.toBe("{ torn");

    // A lock file whose digest moved: the default seed's corpus is refused.
    const lock = join(tmp, "lock.json");
    writeFileSync(lock, JSON.stringify({ ...LOCK, digest: "0".repeat(64) }));
    const r = live(PILOT("pilot-8", "--steps", "gen"), NOOP_PREFLIGHT, { lockPath: lock });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/differs from the lock/);
  }, 120_000);

  it("SIGTERM mid-call: children die, the credentials copy goes, the guard runs, exit 143", async () => {
    setMode("hang");
    const d = drive(PILOT("sig-1", "--steps", "gen,preflight,calibrate"));
    const pidFile = join(stub, "hang.pid");
    await waitFor(() => existsSync(pidFile), d.stderr);
    const stubPid = Number(readFileSync(pidFile, "utf8"));
    process.kill(d.pid(), "SIGTERM");
    expect(await d.exited).toBe(143);
    await waitFor(
      () => !alive(stubPid),
      () => "the stub is still running",
      50,
    );
    const l = layout("sig-1");
    expect(existsSync(join(l.liveRoot, "home", ".claude", ".credentials.json"))).toBe(false);
    expect(existsSync(join(l.root, "run.lock"))).toBe(false);
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(/GUARD PASS/);
    expect(existsSync(join(l.results, "session-open.json"))).toBe(false);
    expect(JSON.parse(readFileSync(l.files.state, "utf8")).steps).toEqual({
      gen: "done",
      preflight: "done",
    });
  }, 120_000);

  it("a crash from a timer: the guard still runs and logs, the copy and the lock go, exit 1 (I1)", async () => {
    const fns = `{
      preflight: async () => {
        // Damage, then a throw no step catches.
        fs.writeFileSync(${JSON.stringify(join(home, ".bash_profile"))}, "");
        setTimeout(() => { throw new Error("boom from a timer"); }, 50);
        await new Promise(() => {});
      },
    }`;
    const d = drive(PILOT("crash-1", "--steps", "gen,preflight"), fns);
    expect(await d.exited, d.stderr()).toBe(1);
    expect(d.stderr()).toMatch(/crashed: boom from a timer/);
    const l = layout("crash-1");
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(/GUARD FAILED[\s\S]*\.bash_profile/);
    expect(existsSync(join(l.liveRoot, "home", ".claude", ".credentials.json"))).toBe(false);
    expect(existsSync(join(l.root, "run.lock"))).toBe(false);
    expect(existsSync(join(l.results, "session-open.json"))).toBe(false);
  }, 120_000);

  it("a step that calls process.exit: the exit handler stops children, logs the guard (a failure sets exit 1), removes the copy, marker and lock (I1)", () => {
    const fns = `{
      preflight: async () => {
        fs.writeFileSync(${JSON.stringify(join(home, ".bash_profile"))}, "");
        process.exit(5);
      },
    }`;
    const r = live(PILOT("exit-1", "--steps", "gen,preflight"), fns);
    // The guard failed in the exit handler: the exit code says so.
    expect(r.code, r.err).toBe(1);
    const l = layout("exit-1");
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(/GUARD FAILED[\s\S]*\.bash_profile/);
    expect(existsSync(join(l.liveRoot, "home", ".claude", ".credentials.json"))).toBe(false);
    expect(existsSync(join(l.root, "run.lock"))).toBe(false);
    expect(existsSync(join(l.results, "session-open.json"))).toBe(false);
    rmSync(join(home, ".bash_profile"));
    // With the real home untouched the guard passes, and the step's own code stands.
    const clean = live(
      PILOT("exit-2", "--steps", "gen,preflight"),
      "{ preflight: async () => { process.exit(5); } }",
    );
    expect(clean.code).toBe(5);
    expect(readFileSync(layout("exit-2").files.guardLog, "utf8")).toMatch(/GUARD PASS/);
  }, 120_000);

  it("a torn session marker is a crash with no snapshot: refused until --ack-crash (m7)", async () => {
    const l = layout("torn-1");
    mkdirSync(l.results, { recursive: true });
    writeFileSync(join(l.results, "session-open.json"), '{ "pid": 12');
    const err: string[] = [];
    const o = {
      env: { SIBYL_LIVE: "1" },
      realHome: home,
      base,
      repoRoot: repo,
      err: (line: string) => err.push(line),
    };
    // Refused in process, before any live session: nothing to restore.
    expect(await runLive(PILOT("torn-1", "--steps", "gen"), o)).toBe(1);
    const text = err.join("\n");
    expect(text).toMatch(/session marker .* does not parse/);
    expect(text).toMatch(/no snapshot of the real home to compare/);
    expect(text).toMatch(/--ack-crash/);
    expect(existsSync(join(l.results, "session-open.json"))).toBe(true);
    expect(existsSync(join(l.root, "run.lock"))).toBe(false);
    // Acknowledged: the run goes on, and the marker it writes is whole (temp + rename).
    const fns = `{ preflight: async () => {
      const dir = ${JSON.stringify(l.results)};
      report({ marker: JSON.parse(fs.readFileSync(dir + "/session-open.json", "utf8")).pid, temps: fs.readdirSync(dir).filter((n: string) => n.startsWith("session-open.json.")) });
    } }`;
    const acked = live(PILOT("torn-1", "--steps", "gen,preflight", "--ack-crash"), fns);
    expect(acked.code, acked.err).toBe(0);
    expect(acked.err).toMatch(/acknowledged/);
    expect(reported().marker).toEqual(expect.any(Number));
    expect(reported().temps).toEqual([]);
    expect(existsSync(join(l.results, "session-open.json"))).toBe(false);
  }, 120_000);

  it("a previous session whose guard.log says GUARD FAILED blocks the next start until --ack-crash (m6)", async () => {
    const l = layout("gfail-1");
    const dotfile = `{ preflight: async () => { fs.writeFileSync(${JSON.stringify(join(home, ".bash_profile"))}, ""); } }`;
    expect(live(PILOT("gfail-1", "--steps", "gen,preflight"), dotfile).code).toBe(1);
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(/GUARD FAILED/);
    rmSync(join(home, ".bash_profile"));
    const err: string[] = [];
    const o = {
      env: { SIBYL_LIVE: "1" },
      realHome: home,
      base,
      repoRoot: repo,
      err: (line: string) => err.push(line),
    };
    const refused = await runLive(PILOT("gfail-1", "--steps", "gen"), o);
    expect(refused).toBe(1);
    expect(err.join("\n")).toMatch(/guard check logged GUARD FAILED/);
    expect(err.join("\n")).toMatch(/--ack-crash/);
    // Acknowledged once: the run goes on; its own guard check passes, so the next start is free.
    const acked = live(PILOT("gfail-1", "--steps", "gen", "--ack-crash"));
    expect(acked.code, acked.err).toBe(0);
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(
      /GUARD FAILED[\s\S]*--ack-crash: the operator acknowledged[\s\S]*GUARD PASS/,
    );
    expect(live(PILOT("gfail-1", "--steps", "gen")).code).toBe(0);
  }, 180_000);

  it("after a kill that skipped the guard, a restart refuses without --ack-crash and shows the damage; orphans are reaped (I1, I4)", async () => {
    setMode("hang");
    const d = drive(PILOT("kill-1", "--steps", "gen,preflight,calibrate"));
    const pidFile = join(stub, "hang.pid");
    await waitFor(() => existsSync(pidFile), d.stderr);
    const stubPid = Number(readFileSync(pidFile, "utf8"));
    process.kill(d.pid(), "SIGKILL");
    await d.exited;
    // SIGKILL runs no handler: the stub (its own process group) is orphaned, the marker stays.
    expect(alive(stubPid)).toBe(true);
    const l = layout("kill-1");
    expect(existsSync(join(l.results, "session-open.json"))).toBe(true);
    expect(existsSync(l.files.guardLog)).toBe(false);
    // Damage after the crash that a fresh snapshot would absorb.
    writeFileSync(join(home, ".bash_profile"), "");

    setMode("ok");
    // Unsandboxed, as in production: it refuses before any live session, so /tmp stays as is.
    const refused = live(PILOT("kill-1", "--steps", "gen,preflight"), NOOP_PREFLIGHT, {}, false);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/ended without its guard check/);
    expect(refused.err).toMatch(/created \.bash_profile/);
    expect(refused.err).toMatch(/--ack-crash/);

    // The orphan was verified as the run's and stopped; the stale copy removed; no new guard.
    await waitFor(
      () => !alive(stubPid),
      () => "the orphaned stub is still running",
      50,
    );
    expect(existsSync(join(l.liveRoot, "home", ".claude", ".credentials.json"))).toBe(false);
    expect(existsSync(l.files.guardLog)).toBe(false);
    expect(existsSync(join(l.root, "run.lock"))).toBe(false);

    // Acknowledged: a fresh guard starts and the run goes on.
    const acked = live(PILOT("kill-1", "--steps", "gen,preflight", "--ack-crash"));
    expect(acked.code, acked.err).toBe(0);
    expect(acked.err).toMatch(/acknowledged/);
    expect(readFileSync(l.files.guardLog, "utf8")).toMatch(/GUARD PASS/);
    expect(existsSync(join(l.results, "session-open.json"))).toBe(false);
  }, 180_000);
});
