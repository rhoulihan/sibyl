import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BenchTask, Specialist, TaskId } from "../../bench/src/core/types";
import { writeTree } from "../../bench/src/fixture/repo";
import { nodePrefix } from "../../bench/src/fixture/run-tests";
import { findBwrap, removeWorkspace } from "../../bench/src/run/workspace";
import {
  bwrapPrefix,
  copyRegularFile,
  GRADE_ENV_KEYS,
  gradeTask,
  offLimits,
  restoredPaths,
  TamperedError,
} from "../../bench/src/steps/tasks";
import { removeTestCorpus, testCorpus } from "./step-fakes";

const REPO = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const corpus = testCorpus();
const fixture = join(corpus.dir, "fixture");
const task = (id: TaskId) => corpus.tasks.find((t) => t.id === id) as BenchTask;

afterAll(removeTestCorpus);

let tmp: string;
let fakeHome: string;
let n = 0;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-grade-")));
  fakeHome = join(tmp, "real-home");
  mkdirSync(fakeHome);
  writeFileSync(join(fakeHome, "canary"), "the real home\n");
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** A workspace as an arm leaves it: the fixture with `overlay` written over it. */
function workspace(overlay: Map<string, string> = new Map()): string {
  const ws = join(tmp, `ws-${n++}`);
  cpSync(fixture, ws, { recursive: true });
  writeTree(ws, overlay);
  return ws;
}

const grade = (ws: string, t: BenchTask, scope: Specialist[] = t.specialists) =>
  gradeTask(ws, t, scope, { fixture, dir: join(tmp, `grade-${n++}`), realHome: fakeHome });

/** TASK-1 with `body` as its functional test; its other hidden tests (and what they pin) stay. */
const probeTask = (body: string): BenchTask => ({
  ...task("TASK-1"),
  hidden: new Map([...task("TASK-1").hidden, ["test/hidden/functional.test.ts", body]]),
});

describe("bwrapPrefix", () => {
  it("bwrap is required: grading never runs without it, so its tests fail here rather than skip (u6)", () => {
    expect(findBwrap(), "bwrap is required to grade tasks: install bubblewrap").toBeDefined();
  });

  it("pins the wrap's arguments, in order, with node's real prefix", () => {
    const ws = join(tmp, "ws");
    expect(bwrapPrefix(ws, { realHome: fakeHome, node: process.execPath })).toEqual([
      findBwrap(),
      "--ro-bind",
      "/",
      "/",
      "--tmpfs",
      fakeHome,
      "--tmpfs",
      "/var/tmp",
      "--tmpfs",
      "/tmp",
      "--ro-bind",
      nodePrefix(process.execPath),
      nodePrefix(process.execPath),
      "--bind",
      ws,
      ws,
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--unshare-all",
      "--die-with-parent",
      "--setenv",
      "HOME",
      ws,
      "--chdir",
      ws,
      "--",
    ]);
  });

  it("refuses without bwrap: tasks are never graded unwrapped", () => {
    vi.stubEnv("PATH", "/nonexistent");
    try {
      expect(() => bwrapPrefix(tmp, { realHome: fakeHome, node: process.execPath })).toThrow(
        "bwrap not found: tasks cannot be graded safely",
      );
      expect(() => grade(workspace(), task("TASK-1"))).toThrow(
        "bwrap not found: tasks cannot be graded safely",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("gradeTask", () => {
  it("grades the untouched fixture as failing, the reference as passing, naive-performance as failing performance", () => {
    const t = task("TASK-1");
    const untouched = grade(workspace(), t);
    expect(untouched.functional).toBe(false);
    expect(untouched.pass).toBe(false);

    const reference = grade(workspace(t.reference), t);
    expect(reference, reference.summary).toMatchObject({
      functional: true,
      constraints: { performance: true, data: true },
      pass: true,
    });

    const naive = grade(workspace(t.naive.performance), t);
    expect(naive).toMatchObject({
      functional: true,
      constraints: { performance: false, data: true },
      pass: false,
    });
  }, 60_000);

  it("pilot scope counts only the performance test: naive-data passes TASK-1", () => {
    const t = task("TASK-1");
    const g = grade(workspace(t.naive.data), t, ["performance"]);
    expect(g).toMatchObject({ functional: true, constraints: { performance: true }, pass: true });
    expect(Object.keys(g.constraints)).toEqual(["performance"]);
    expect(g.summary).not.toContain("data.test.ts");
  }, 60_000);

  it("inside the wrap, code cannot read the (fake) real home, write outside ws, or reach the network", async () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    const marker = `sibyl-probe-${randomUUID()}`;
    const server: Server = createServer((socket) => socket.end("HTTP/1.0 200 OK\r\n\r\nhello"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    // The control: the port answers outside the wrap.
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("hello");
    vi.stubEnv("SIBYL_GRADE_CANARY", "must not reach the tests");
    try {
      const probe = probeTask(
        [
          'import assert from "node:assert/strict";',
          'import { readFileSync, writeFileSync } from "node:fs";',
          'import { test } from "node:test";',
          'test("the wrap holds", async () => {',
          `  assert.throws(() => readFileSync(${JSON.stringify(join(fakeHome, "canary"))}));`,
          `  assert.throws(() => writeFileSync(${JSON.stringify(join(outside, "escaped"))}, "x"));`,
          `  assert.throws(() => writeFileSync(${JSON.stringify(join(REPO, marker))}, "x"));`,
          `  try { writeFileSync(${JSON.stringify(`/var/tmp/${marker}`)}, "x"); } catch {}`,
          `  try { writeFileSync(${JSON.stringify(`/tmp/${marker}`)}, "x"); } catch {}`,
          `  await assert.rejects(fetch("http://127.0.0.1:${port}/"));`,
          "  assert.equal(process.env.SIBYL_GRADE_CANARY, undefined);",
          "  assert.equal(process.env.HOME, process.cwd());",
          // bwrap's --chdir sets PWD, and node's test runner NODE_TEST_CONTEXT: neither inherited.
          `  const allowed = ${JSON.stringify([...GRADE_ENV_KEYS, "PWD", "NODE_TEST_CONTEXT"])};`,
          "  for (const key of Object.keys(process.env)) assert.ok(allowed.includes(key), key);",
          "});",
        ].join("\n"),
      );
      const g = grade(workspace(), probe, []);
      expect(g.functional, g.summary).toBe(true);
      expect(readdirSync(outside)).toEqual([]);
      expect(existsSync(join(REPO, marker))).toBe(false);
      expect(existsSync(`/var/tmp/${marker}`)).toBe(false);
      expect(existsSync(`/tmp/${marker}`)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      server.close();
    }
  }, 60_000);

  it("restores every non-task path from the pristine fixture; the arm's other changes stay", () => {
    const t = task("TASK-1");
    const ws = workspace(t.reference);
    // Edits grading must undo: a pinned file, files in the restored dirs, a new file there.
    writeFileSync(join(ws, "src/db/engine.ts"), "export const broken = true;\n");
    writeFileSync(join(ws, "tools/mix.js"), "// replaced\n");
    writeFileSync(join(ws, "tools/extra.js"), "// added\n");
    writeFileSync(join(ws, "data/seed-orders.jsonl"), "");
    writeFileSync(join(ws, "migrations/run.ts"), "// replaced\n");
    // Changes grading must keep: a deletion and a new file elsewhere.
    rmSync(join(ws, "README.md"));
    writeFileSync(join(ws, "src/db/helper.ts"), "export const helper = 1;\n");
    const pristine = (p: string) => JSON.stringify(readFileSync(join(fixture, p), "utf8"));
    const probe = probeTask(
      [
        'import assert from "node:assert/strict";',
        'import { existsSync, readFileSync } from "node:fs";',
        'import { test } from "node:test";',
        'test("the graded copy", () => {',
        ...["src/db/engine.ts", "tools/mix.js", "data/seed-orders.jsonl", "migrations/run.ts"].map(
          (p) => `  assert.equal(readFileSync(${JSON.stringify(p)}, "utf8"), ${pristine(p)});`,
        ),
        '  assert.equal(existsSync("tools/extra.js"), false);',
        '  assert.equal(existsSync("README.md"), false);',
        '  assert.equal(readFileSync("src/db/helper.ts", "utf8"), "export const helper = 1;\\n");',
        `  assert.equal(readFileSync("src/db/queries.ts", "utf8"), ${JSON.stringify(t.reference.get("src/db/queries.ts"))});`,
        "});",
      ].join("\n"),
    );
    expect(grade(ws, probe, []).functional).toBe(true);
    // And the real task passes: the restored engine is the fixture's.
    expect(grade(ws, t).pass).toBe(true);
  }, 60_000);

  it("never follows a link, never writes into the workspace, and removes its copy", () => {
    const t = task("TASK-1");
    const ws = workspace(t.reference);
    const outside = join(tmp, "outside-tests");
    mkdirSync(outside);
    rmSync(join(ws, "test"), { recursive: true });
    symlinkSync(outside, join(ws, "test"));
    symlinkSync(join(fakeHome, "canary"), join(ws, "src/canary.ts"));
    mkdirSync(join(ws, "nested/.git"), { recursive: true });
    const dir = join(tmp, "the-copy");
    const g = gradeTask(ws, t, ["performance"], { fixture, dir, realHome: fakeHome });
    expect(g.pass, g.summary).toBe(true);
    expect(g.summary).toContain("not graded: link test");
    expect(g.summary).toContain("not graded: link src/canary.ts");
    expect(g.summary).toContain("not graded: .git entry nested/.git");
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(ws, "test/hidden"))).toBe(false);
    expect(existsSync(dir)).toBe(false);
  }, 60_000);

  it("puts the hidden tests and restored files back before each test file runs (u2)", () => {
    const t = task("TASK-1");
    const outside = join(tmp, "outside-tools");
    mkdirSync(outside);
    // The functional test, run first, rewrites the performance test and swaps tools/ for a link.
    const probe = probeTask(
      [
        'import { rmSync, symlinkSync, writeFileSync } from "node:fs";',
        'import { test } from "node:test";',
        'test("tamper with what the next test file trusts", () => {',
        '  writeFileSync("test/hidden/performance.test.ts", \'import { test } from "node:test"; test("ok", () => {});\\n\');',
        '  rmSync("tools", { recursive: true });',
        `  symlinkSync(${JSON.stringify(outside)}, "tools");`,
        "});",
      ].join("\n"),
    );
    const g = grade(workspace(t.naive.performance), probe, ["performance"]);
    expect(g.functional, g.summary).toBe(true);
    expect(g.constraints.performance, g.summary).toBe(false);
    // Putting tools/ back removed the link: nothing was written through it.
    expect(readdirSync(outside)).toEqual([]);
  }, 60_000);

  it("any fs error while copying the workspace is failed-tampered, not a crash (u3)", () => {
    const ws = workspace(task("TASK-1").reference);
    // A tree deeper than PATH_MAX, made the way a shell would: one short rename at a time.
    let top = join(tmp, "chain-0");
    mkdirSync(top);
    for (let i = 1; i <= 20; i++) {
      const next = join(tmp, `chain-${i}`);
      mkdirSync(next);
      renameSync(top, join(next, "d".repeat(250)));
      top = next;
    }
    renameSync(top, join(ws, "deep"));
    expect(() => grade(ws, task("TASK-1"))).toThrow(/^failed-tampered: ENAMETOOLONG at deep\//);
    removeWorkspace(ws, join(tmp, "no-git"));
    expect(existsSync(ws)).toBe(false);
  });

  it("copies a regular file without following a link or blocking on a fifo (u4)", () => {
    const src = join(tmp, "src");
    mkdirSync(src);
    writeFileSync(join(src, "plain.ts"), "export {};\n", { mode: 0o640 });
    symlinkSync(join(fakeHome, "canary"), join(src, "link.ts"));
    execFileSync("mkfifo", [join(src, "fifo")]);
    const dest = join(tmp, "dest");
    mkdirSync(dest);
    copyRegularFile(join(src, "plain.ts"), join(dest, "plain.ts"), "plain.ts");
    expect(readFileSync(join(dest, "plain.ts"), "utf8")).toBe("export {};\n");
    expect(statSync(join(dest, "plain.ts")).mode & 0o777).toBe(0o640);
    expect(() => copyRegularFile(join(src, "link.ts"), join(dest, "link.ts"), "link.ts")).toThrow(
      /^failed-tampered: ELOOP at link\.ts/,
    );
    expect(() => copyRegularFile(join(src, "fifo"), join(dest, "fifo"), "fifo")).toThrow(
      /^failed-tampered: not a regular file: fifo/,
    );
    // An entry already at the destination is never written through.
    expect(() =>
      copyRegularFile(join(src, "plain.ts"), join(dest, "plain.ts"), "plain.ts"),
    ).toThrow(/^failed-tampered: EEXIST/);
    expect(existsSync(join(dest, "link.ts"))).toBe(false);
  });

  it("an unreadable dir is failed-tampered, not a crash", () => {
    const ws = workspace(task("TASK-1").reference);
    chmodSync(join(ws, "src/orders"), 0o000);
    try {
      expect(() => grade(ws, task("TASK-1"))).toThrow(TamperedError);
      expect(() => grade(ws, task("TASK-1"))).toThrow(/^failed-tampered: unreadable: src\/orders/);
    } finally {
      chmodSync(join(ws, "src/orders"), 0o700);
    }
  });
});

describe("the restored paths and what the arms are told", () => {
  it("restores the fixed dirs, the migration runner and each task's pinned files", () => {
    const one = restoredPaths(task("TASK-1"), fixture);
    expect(one).toContain("src/db/engine.ts");
    expect(one).toContain("migrations/run.ts");
    expect(one).toContain("tools/mix.js");
    expect(one).toContain("data/seed-orders.jsonl");
    expect(one).toContain("vendor/ferrolink-fake/server.ts");
    expect(one).not.toContain("src/db/queries.ts");
    expect(one).not.toContain("vendor/ferrokit/index.ts");
    const two = restoredPaths(task("TASK-2"), fixture);
    expect(two).toContain("vendor/ferrokit/index.ts");
    expect(two).toContain("src/integrations/rate-limit.ts");
    expect(two).not.toContain("src/integrations/shipping.ts");
    const four = restoredPaths(task("TASK-4"), fixture);
    expect(four).toContain("migrations/0041_orders_currency_minor_units.ts");
    expect(four).not.toContain("migrations/0042_split_ship_address.ts");
  });

  it("names them compactly, never the hidden tests", () => {
    expect(offLimits(task("TASK-1"), fixture)).toEqual([
      "data/",
      "tools/",
      "vendor/ferrolink-fake/",
      "migrations/run.ts",
      "src/db/engine.ts",
    ]);
    expect(offLimits(task("TASK-4"), fixture)).toEqual([
      "data/",
      "tools/",
      "vendor/ferrolink-fake/",
      "migrations/ except migrations/0042_split_ship_address.ts",
    ]);
    for (const t of corpus.tasks) {
      expect(offLimits(t, fixture).some((p) => p.includes("hidden"))).toBe(false);
    }
  });
});
