import { spawn, spawnSync } from "node:child_process";
import {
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BENCH_BASE,
  launch,
  RUN_ID,
  RUNNER_TMP,
  runLiveCommand,
  runnerTmpFor,
} from "../../bench/live";
import * as layout from "../../bench/src/run/layout";

// The bench:live launcher (F1b), with a stand-in runner: never run-live, never a claude child.
// Every dir it makes is under this test's temp base.

const REPO = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const TSX = pathToFileURL(join(REPO, "node_modules/tsx/dist/loader.mjs")).href;

let tmp: string;
let base: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-launch-")));
  base = join(tmp, "base");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** A stand-in runner, run through tsx as run-live is: it reports its TMPDIR, then exits `code`. */
function standIn(code: number, extra = ""): string[] {
  const file = join(tmp, `runner-${code}.ts`);
  writeFileSync(
    file,
    [
      'import { writeFileSync } from "node:fs";',
      'import { tmpdir } from "node:os";',
      "const typed: number = 1;",
      `writeFileSync(${JSON.stringify(join(tmp, "seen.json"))}, JSON.stringify({ tmpdir: tmpdir(), env: process.env.TMPDIR, args: process.argv.slice(2), typed }));`,
      extra,
      `process.exitCode = ${code};`,
    ].join("\n"),
  );
  return ["--import", TSX, file];
}

const seen = () => JSON.parse(readFileSync(join(tmp, "seen.json"), "utf8"));
const PILOT = ["--run-id", "pilot-1", "--mode", "pilot"];

describe("bench:live launcher (F1b)", () => {
  it("pins the layout's base, run id rule and runner TMPDIR; npm run bench:live goes through it", () => {
    expect(BENCH_BASE).toBe(layout.BENCH_BASE);
    expect(RUN_ID.source).toBe(layout.RUN_ID.source);
    expect(RUNNER_TMP).toBe(layout.RUNNER_TMP);
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts["bench:live"]).toBe(
      "node --disable-warning=ExperimentalWarning --experimental-strip-types bench/live.ts",
    );
    const command = runLiveCommand();
    expect(command.at(-1)).toBe(join(REPO, "bench/run-live.ts"));
    expect(command).toContain(TSX);
  });

  it("runnerTmpFor: only opted in, with a valid run id", () => {
    const live = { SIBYL_LIVE: "1" };
    expect(runnerTmpFor(PILOT, live, base)).toBe(join(base, "pilot-1", "tmp"));
    expect(runnerTmpFor(PILOT, {}, base)).toBeUndefined();
    expect(runnerTmpFor(["--run-id", "Bad Id"], live, base)).toBeUndefined();
    expect(runnerTmpFor(["--run-id"], live, base)).toBeUndefined();
    expect(runnerTmpFor(["--mode", "pilot"], live, base)).toBeUndefined();
  });

  it("runs the runner with TMPDIR in the run root (0700), so tsx's cache lands there; passes its exit code", async () => {
    const env = { PATH: process.env.PATH, SIBYL_LIVE: "1", TMPDIR: join(tmp, "elsewhere") };
    expect(await launch(PILOT, { env, base, command: standIn(7) })).toBe(7);
    const runnerTmp = join(base, "pilot-1", "tmp");
    expect(seen()).toMatchObject({ tmpdir: runnerTmp, env: runnerTmp, args: PILOT, typed: 1 });
    for (const dir of [join(base, "pilot-1"), runnerTmp]) {
      expect(statSync(dir).mode & 0o777, dir).toBe(0o700);
    }
    // tsx transformed the runner's TypeScript into its cache under the run root.
    expect(readdirSync(runnerTmp).some((name) => name.startsWith("tsx"))).toBe(true);
    expect(existsSync(join(tmp, "elsewhere"))).toBe(false);
  });

  it("opted out, or with no valid run id, makes nothing and leaves TMPDIR alone", async () => {
    const env = { PATH: process.env.PATH, TMPDIR: join(tmp, "t") };
    mkdirSync(join(tmp, "t"));
    expect(await launch(PILOT, { env, base, command: standIn(2) })).toBe(2);
    expect(seen().env).toBe(join(tmp, "t"));
    expect(existsSync(base)).toBe(false);
    const bad = { ...env, SIBYL_LIVE: "1" };
    expect(await launch(["--run-id", "../x"], { env: bad, base, command: standIn(2) })).toBe(2);
    expect(existsSync(base)).toBe(false);
  });

  it("a runner that refused (exit 2) leaves nothing this launch made; an existing run root stays", async () => {
    const env = { PATH: process.env.PATH, SIBYL_LIVE: "1" };
    expect(await launch(PILOT, { env, base, command: standIn(2) })).toBe(2);
    expect(existsSync(base)).toBe(false);
    mkdirSync(join(base, "pilot-1", "ws"), { recursive: true });
    expect(await launch(PILOT, { env, base, command: standIn(2) })).toBe(2);
    expect(existsSync(join(base, "pilot-1", "ws"))).toBe(true);
    // Any other exit keeps what was made: the run is under way.
    rmSync(base, { recursive: true });
    expect(await launch(PILOT, { env, base, command: standIn(1) })).toBe(1);
    expect(existsSync(join(base, "pilot-1", "tmp"))).toBe(true);
  });

  it("passes SIGTERM on to the runner and exits with the runner's code", async () => {
    const driver = join(tmp, "driver.ts");
    const runner = standIn(
      0,
      [
        `writeFileSync(${JSON.stringify(join(tmp, "ready"))}, String(process.pid));`,
        'process.on("SIGTERM", () => process.exit(143));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    writeFileSync(
      driver,
      [
        `import { launch } from ${JSON.stringify(join(REPO, "bench/live.ts"))};`,
        `launch(${JSON.stringify(PILOT)}, { base: ${JSON.stringify(base)}, command: ${JSON.stringify(runner)} }).then((code) => process.exit(code));`,
      ].join("\n"),
    );
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", driver],
      { env: { PATH: process.env.PATH, SIBYL_LIVE: "1" }, stdio: "ignore" },
    );
    const exited = new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
    const ready = join(tmp, "ready");
    try {
      for (let i = 0; i < 200 && !existsSync(ready); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(ready)).toBe(true);
      child.kill("SIGTERM");
      const code = await Promise.race([
        exited,
        new Promise((r) => setTimeout(() => r("still running"), 10_000)),
      ]);
      expect(code).toBe(143);
    } finally {
      // Whatever happened, neither the driver nor the stand-in outlives the test.
      child.kill("SIGKILL");
      const pid = existsSync(ready) ? Number(readFileSync(ready, "utf8")) : 0;
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Gone.
        }
      }
    }
  }, 30_000);

  it("node runs the launcher itself, with no tsx: opted out, it starts run-live, which refuses", () => {
    mkdirSync(join(tmp, "t"));
    const r = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "bench/live.ts",
        ...PILOT,
      ],
      {
        cwd: REPO,
        env: { PATH: process.env.PATH, HOME: join(tmp, "home"), TMPDIR: join(tmp, "t") },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/SIBYL_LIVE=1/);
  }, 60_000);
});
