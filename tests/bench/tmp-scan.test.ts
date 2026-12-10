import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerKeyMarkers, scanForAnswerKeys } from "../../bench/src/harness/tmp-scan";

// The preflight's scan of the temp dirs for copies of the answer key (F1c), on a temp tree only.

const HIDDEN = ["test/hidden/functional.test.ts", "test/hidden/performance.test.ts"];

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-scan-")));
});
afterEach(() => {
  if (existsSync(join(tmp, "a", "locked"))) chmodSync(join(tmp, "a", "locked"), 0o700);
  rmSync(tmp, { recursive: true, force: true });
});

/** A registry and a questions list as the generator writes them (built, so this file never matches). */
const registry = () =>
  JSON.stringify(
    { version: 1, seed: "s", facts: [{ id: "f", distractors: [], needles: ["x"] }], bridges: [] },
    null,
    2,
  );
const questions = () =>
  JSON.stringify([{ id: "q", factIds: ["f"], expected: "x", specialists: [] }], null, 2);

describe("scanForAnswerKeys (F1c)", () => {
  it("finds the key by name, a hidden test by path, and a copy by content; never follows a link; skips the run root and what is too deep", () => {
    const a = join(tmp, "a");
    const run = join(tmp, "b", "sibyl-bench", "pilot-1");
    mkdirSync(join(a, "claude-1000", "-proj", "s1", "tasks"), { recursive: true });
    mkdirSync(join(a, "x-AbC", "test", "hidden"), { recursive: true });
    mkdirSync(join(run, "gen"), { recursive: true });
    // By name: a corpus dir left behind.
    mkdirSync(join(a, "old", "gen"), { recursive: true });
    writeFileSync(join(a, "old", "gen", "registry.json"), "{}");
    writeFileSync(join(a, "old", "gen", "questions.json"), "[]");
    // By path: a grading copy with the hidden tests in it.
    writeFileSync(join(a, "x-AbC", "test", "hidden", "performance.test.ts"), "test()");
    // By content: a task output that printed the registry, and one that printed the questions.
    writeFileSync(
      join(a, "claude-1000", "-proj", "s1", "tasks", "t1.output"),
      `$ cat\n${registry()}`,
    );
    writeFileSync(join(a, "claude-1000", "-proj", "s1", "tasks", "t2.output"), questions());
    // Not the key: half its markers, or another project's hidden tests.
    writeFileSync(join(a, "notes.json"), '{ "facts": [], "bridges": [] }');
    mkdirSync(join(a, "other", "test", "hidden"), { recursive: true });
    writeFileSync(join(a, "other", "test", "hidden", "x.test.ts"), "");
    // A link to the key is never followed, whatever its name.
    symlinkSync(join(run, "gen"), join(a, "linked-gen"));
    writeFileSync(join(run, "gen", "registry.json"), registry());
    symlinkSync(join(run, "gen", "registry.json"), join(a, "key-link.txt"));
    // Too deep to be looked at.
    const deep = join(a, "d1", "d2", "d3", "d4", "d5");
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "registry.json"), "{}");
    // A FIFO is never opened (it would block).
    execFileSync("mkfifo", [join(a, "pipe")]);

    const r = scanForAnswerKeys([a, join(tmp, "b"), join(tmp, "missing")], {
      skip: [run],
      markers: answerKeyMarkers(HIDDEN),
      maxDepth: 5,
    });
    expect(r.found.sort()).toEqual(
      [
        join(a, "old", "gen", "registry.json"),
        join(a, "old", "gen", "questions.json"),
        join(a, "x-AbC", "test", "hidden", "performance.test.ts"),
        join(a, "claude-1000", "-proj", "s1", "tasks", "t1.output"),
        join(a, "claude-1000", "-proj", "s1", "tasks", "t2.output"),
      ].sort(),
    );
    // Read: the two task outputs, notes.json and the other project's test; never the link or FIFO.
    expect(r.files).toBe(4);
    expect(r.truncated).toBe(false);
    // Deeper, the deep copy is found too.
    const all = scanForAnswerKeys([a], {
      skip: [],
      markers: answerKeyMarkers(HIDDEN),
      maxDepth: 6,
    });
    expect(all.found).toContain(join(deep, "registry.json"));
  });

  it("an unreadable dir is passed over (an arm cannot read it either); too many entries truncate the scan", () => {
    const a = join(tmp, "a");
    mkdirSync(join(a, "locked"), { recursive: true });
    writeFileSync(join(a, "locked", "registry.json"), "{}");
    chmodSync(join(a, "locked"), 0o000);
    for (let i = 0; i < 20; i++) writeFileSync(join(a, `f${i}`), "");
    const markers = answerKeyMarkers(HIDDEN);
    const r = scanForAnswerKeys([a], { skip: [], markers });
    expect(r.found).toEqual([]);
    chmodSync(join(a, "locked"), 0o700);
    expect(scanForAnswerKeys([a], { skip: [], markers, maxEntries: 5 }).truncated).toBe(true);
  });

  it("its own source holds none of the content markers, so a copy of the bench never matches", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../../bench/src/harness/tmp-scan.ts", import.meta.url)),
      "utf8",
    );
    for (const set of answerKeyMarkers(HIDDEN).contents) {
      expect(
        set.every((m) => source.includes(m)),
        set.join(" "),
      ).toBe(false);
    }
    const preflight = readFileSync(
      fileURLToPath(new URL("../../bench/src/harness/preflight.ts", import.meta.url)),
      "utf8",
    );
    for (const set of answerKeyMarkers(HIDDEN).contents) {
      expect(
        set.every((m) => preflight.includes(m)),
        set.join(" "),
      ).toBe(false);
    }
  });
});
