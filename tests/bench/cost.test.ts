import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliTap, cacheWriteSplit } from "../../bench/src/harness/cli-tap";
import {
  DEFAULT_COST_WEIGHTS,
  type MeterEntry,
  MeteredRuntime,
  sumUsage,
  unsplitCacheWrites,
  weightedCost,
} from "../../bench/src/harness/meter";
import { DEFAULT_CONFIG } from "../../src/core/config";
import { ClaudeCliRuntime } from "../../src/runtime/claude-cli";
import { fakeSpawn, fixtureStdout } from "../helpers/fake-spawn";

// Ruling (G6, pricing verified 2026-12-09): Opus 5.5 relative to input: 5-minute cache write
// 1.25, 1-hour cache write 2.0, cache read 0.05, output 5. A cache write the CLI does not split is
// weighted 2.0, against arm A.

describe("cost weights", () => {
  it("the defaults are the verified prices, with their source", () => {
    expect(DEFAULT_COST_WEIGHTS).toEqual({
      input: 1,
      cacheWrite5m: 1.25,
      cacheWrite1h: 2,
      cacheWriteUnsplit: 2,
      cacheRead: 0.05,
      output: 5,
      inputUsdPerMTok: 4,
      source: "platform.claude.com/docs/en/about-claude/pricing, 2026-12-09",
    });
  });

  it("a split cache write is weighted by its two TTLs", () => {
    const u = {
      input: 10,
      cacheRead: 1000,
      cacheCreation: 300,
      output: 20,
      cacheCreation5m: 100,
      cacheCreation1h: 200,
    };
    expect(weightedCost(u)).toBeCloseTo(10 + 50 + 125 + 400 + 100);
    expect(unsplitCacheWrites(u)).toBe(0);
  });

  it("an unsplit cache write is weighted 2.0 (conservative against arm A) and counted", () => {
    const u = { input: 10, cacheRead: 1000, cacheCreation: 300, output: 20 };
    expect(weightedCost(u)).toBeCloseTo(10 + 50 + 600 + 100);
    expect(unsplitCacheWrites(u)).toBe(300);
  });

  it("a split that covers only part of the writes weights the rest as unsplit", () => {
    const u = { input: 0, cacheRead: 0, cacheCreation: 300, output: 0, cacheCreation5m: 100 };
    expect(weightedCost(u)).toBeCloseTo(125 + 400);
    expect(unsplitCacheWrites(u)).toBe(200);
  });

  it("weights are a config value: other weights price the same usage differently", () => {
    const u = { input: 10, cacheRead: 1000, cacheCreation: 300, output: 20 };
    const w = { ...DEFAULT_COST_WEIGHTS, cacheRead: 0.1, cacheWriteUnsplit: 1.25 };
    expect(weightedCost(u, w)).toBeCloseTo(10 + 100 + 375 + 100);
  });

  it("sums carry the split only when some usage has it", () => {
    const plain = { input: 1, cacheRead: 2, cacheCreation: 3, output: 4 };
    expect(sumUsage([plain, plain])).toEqual({
      input: 2,
      cacheRead: 4,
      cacheCreation: 6,
      output: 8,
    });
    const split = { ...plain, cacheCreation5m: 1, cacheCreation1h: 2 };
    const sum = sumUsage([plain, split]);
    expect(sum).toEqual({
      input: 2,
      cacheRead: 4,
      cacheCreation: 6,
      output: 8,
      cacheCreation5m: 1,
      cacheCreation1h: 2,
    });
    // The plain usage's 3 writes stay unsplit in the sum.
    expect(unsplitCacheWrites(sum)).toBe(3);
  });
});

describe("the CLI tap", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-tap-")));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const iso = () => ({
    env: { PATH: process.env.PATH, HOME: tmp, CLAUDE_CONFIG_DIR: join(tmp, ".claude") },
    homeDir: tmp,
    sandbox: () => ({ available: true, reason: null }),
    tmpRoot: tmp,
  });

  it("reads the 5m/1h split from the CLI's usage", () => {
    expect(cacheWriteSplit(JSON.parse(fixtureStdout))).toEqual({
      cacheCreation5m: 0,
      cacheCreation1h: 2777,
    });
    expect(
      cacheWriteSplit({ usage: { cache_creation_input_tokens: 5 } } as Record<string, unknown>),
    ).toBeUndefined();
    expect(cacheWriteSplit(undefined)).toBeUndefined();
  });

  it("the meter records the CLI's split, its cost and exit; without a split none is recorded", async () => {
    const outputs = [fixtureStdout, fixtureStdout];
    const { spawnFn } = fakeSpawn((child) => child.exit(0, outputs.shift() ?? ""));
    const tap = new CliTap();
    const entries: MeterEntry[] = [];
    const runtime = new MeteredRuntime(
      new ClaudeCliRuntime({ ...DEFAULT_CONFIG, model: "m" }, tap.wrap(spawnFn), iso()),
      (e) => entries.push(e),
      { phase: "answer" },
      tap,
    );
    await runtime.start({
      cwd: tmp,
      prompt: "p",
      tools: [],
      newSessionId: "00000000-0000-4000-8000-000000000042",
    });
    expect(entries[0].usage).toEqual({
      input: 6,
      cacheRead: 18240,
      cacheCreation: 2777,
      output: 31,
      cacheCreation5m: 0,
      cacheCreation1h: 2777,
    });
    expect(entries[0].cliCostUsd).toBe(0.0417);
    expect(runtime.lastExit?.code).toBe(0);
    expect(runtime.lastExit?.json?.terminal_reason).toBe("completed");
    // A judge reports no session id: its exit cannot be attributed (M7), so it gets no split
    // (its writes are weighted 2.0) and no CLI cost, though the CLI printed both.
    await runtime.judge({ systemPrompt: "s", prompt: "p", jsonSchema: {} });
    expect(entries[1].usage).toEqual({
      input: 6,
      cacheRead: 18240,
      cacheCreation: 2777,
      output: 31,
    });
    expect(entries[1]).not.toHaveProperty("cliCostUsd");
    expect(runtime.lastExit).toBeUndefined();
    expect(weightedCost(entries[1].usage)).toBeCloseTo(6 + 18240 * 0.05 + 2777 * 2 + 31 * 5);
  });

  it("a call that fails to spawn is metered without a split, and the tap holds nothing stale", async () => {
    const tap = new CliTap();
    const entries: MeterEntry[] = [];
    const failing = tap.wrap(() => {
      throw new Error("spawn ENOENT");
    });
    const runtime = new MeteredRuntime(
      new ClaudeCliRuntime({ ...DEFAULT_CONFIG, model: "m" }, failing, iso()),
      (e) => entries.push(e),
      { phase: "answer" },
      tap,
    );
    await runtime.start({ cwd: tmp, prompt: "p", tools: [] });
    expect(entries[0].isError).toBe(true);
    expect(entries[0].usage).toEqual({ input: 0, cacheRead: 0, cacheCreation: 0, output: 0 });
    expect(runtime.lastExit).toBeUndefined();
  });
});
