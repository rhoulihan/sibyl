import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Broker } from "../../src/broker/broker";
import { type Config, DEFAULT_CONFIG } from "../../src/core/config";
import { indexDbPath } from "../../src/core/paths";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";
import { ClaudeCliRuntime } from "../../src/runtime/claude-cli";
import type { IncarnationRuntime, RunResult } from "../../src/runtime/types";
import { analyzeTranscript, findTranscript } from "../../src/transcript/transcript";
import { LIVE, seedSession } from "../helpers/live";
import { liveSpawn } from "../helpers/live-home";
import { useLiveHome } from "../helpers/live-suite";
import { makeWindow } from "../helpers/windows";

// Runs the real `claude` CLI on the Claude subscription (never --bare, never an API key).
// Opt in with SIBYL_LIVE=1; every session it creates is deleted. Every child runs in a throwaway
// home inside a guard (useLiveHome), so transcripts land in its config dir, never the real one.
//
// The consult-cache fix: an incarnation's open and asks send one request configuration, so the
// window one copy writes to the prompt cache is read by every later call of every copy. It prints
// a read/write table per call; pass `--silent=false` to see it when the test passes.

const NAME = "cache-probe-7310";
/** A turn may write at most this share of the window to the cache once the window is cached. */
const MAX_WRITE_SHARE = 0.1;
/** A call that reads the cached window reads at least this share of it. */
const MIN_READ_SHARE = 0.9;

/** One model call: its API response id and token usage. */
interface Call {
  id: string;
  input: number;
  read: number;
  write: number;
  output: number;
}

/** One broker turn: the RunResult's totals and the model calls it added to the transcript. */
interface Turn {
  label: string;
  usage: RunResult["usage"];
  calls: Call[];
}

/**
 * The real model calls in a transcript, in order, one per API response: streaming writes a line
 * per content block, each with the response's usage. `<synthetic>` lines are skipped.
 */
function modelCalls(path: string): Call[] {
  const byId = new Map<string, Call>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const message = entry?.message as Record<string, unknown> | undefined;
    const usage = message?.usage as Record<string, number> | undefined;
    if (entry?.type !== "assistant" || !usage || message?.model === "<synthetic>") continue;
    const id = String(message?.id ?? entry.requestId ?? entry.uuid);
    byId.set(id, {
      id,
      input: usage.input_tokens ?? 0,
      read: usage.cache_read_input_tokens ?? 0,
      write: usage.cache_creation_input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
    });
  }
  return [...byId.values()];
}

describe.skipIf(!LIVE)("consult prompt cache against the real claude CLI", () => {
  const config: Config = { ...DEFAULT_CONFIG, timeoutMs: 240_000 };
  const live = useLiveHome();
  const runtime = new ClaudeCliRuntime(config, liveSpawn);
  /** Every fork or resume result, in order. */
  const results: RunResult[] = [];
  const recorder: IncarnationRuntime = {
    fork: async (o) => {
      results.push(await runtime.fork(o));
      return results[results.length - 1];
    },
    resume: async (o) => {
      results.push(await runtime.resume(o));
      return results[results.length - 1];
    },
    start: (o) => runtime.start(o),
    judge: (o) => runtime.judge(o),
    discard: (id) => runtime.discard(id),
    attachCommand: (id, cwd) => runtime.attachCommand(id, cwd),
  };
  let home: string;
  let cwd: string;
  let db: DatabaseSync;
  let store: IndexStore;
  let sessions: string[];
  let projectDir: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sibyl-home-"));
    vi.stubEnv("SIBYL_HOME", home);
    cwd = mkdtempSync(join(tmpdir(), "sibyl-live-"));
    db = openDb(indexDbPath(home));
    store = new IndexStore(db);
    sessions = [];
    projectDir = undefined;
  });

  afterEach(async () => {
    for (const incarnation of store.listIncarnations({})) sessions.push(incarnation.forkSessionId);
    db.close();
    try {
      for (const id of sessions) await runtime.discard(id);
      for (const id of sessions) expect(findTranscript(id)).toBeUndefined();
    } finally {
      // Claude Code made this project directory for the temporary cwd, so only this test used it.
      if (projectDir?.includes("sibyl-live-")) rmSync(projectDir, { recursive: true, force: true });
      for (const dir of [cwd, home]) rmSync(dir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it("reads the window from the cache on every ask, and on every open after the first", async () => {
    // Random hex, so no earlier run has this window cached. Measured 2026-12-09: a 47K-token
    // seed, 50K tokens with the consult turn's system prompt and tools.
    const table = Array.from(
      { length: 1500 },
      (_, i) => `NOISE-${String(i + 1).padStart(4, "0")} ${randomBytes(16).toString("hex")}`,
    ).join("\n");
    const seedId = seedSession(config, cwd, `A padding table:\n${table}\nReply only with OK.`);
    sessions.push(seedId);
    const transcriptPath = findTranscript(seedId) ?? "";
    expect(transcriptPath.startsWith(`${live().configDir}/projects/`)).toBe(true);
    projectDir = dirname(transcriptPath);
    store.addWindow(
      makeWindow(
        "win_cache",
        { name: NAME, model: config.model, sources: [] },
        { sessionId: seedId, transcriptPath, cwd },
      ),
    );
    const seedCalls = new Set(modelCalls(transcriptPath).map((call) => call.id));
    const brokerFor = (owner: string) =>
      new Broker({ store, runtime: recorder, config, home, ownerSessionId: () => owner });

    const turns: Turn[] = [];
    /** Runs one turn of the copy behind `handle` and records the model calls it added. */
    const measure = async (label: string, handle: () => string, run: () => Promise<unknown>) => {
      await run();
      const fork = store.getIncarnation(handle())?.forkSessionId ?? "";
      const path = findTranscript(fork) ?? "";
      const seen = new Set([...seedCalls, ...turns.flatMap((t) => t.calls.map((c) => c.id))]);
      const calls = modelCalls(path).filter((call) => !seen.has(call.id));
      turns.push({ label, usage: results[results.length - 1].usage, calls });
    };

    const b1 = brokerFor("live-main-1");
    const b2 = brokerFor("live-main-2");
    let h1 = "";
    let h2 = "";
    await measure(
      "F1 open",
      () => h1,
      async () => {
        h1 = (await b1.open(NAME)).handle;
      },
    );
    const openReply = results[0].structured;
    await measure(
      "F1 ask",
      () => h1,
      () => b1.ask(h1, "What is the hex value of NOISE-0007? Reply with it only."),
    );
    await measure(
      "F2 open",
      () => h2,
      async () => {
        h2 = (await b2.open(NAME)).handle;
      },
    );
    await measure(
      "F2 ask",
      () => h2,
      () => b2.ask(h2, "What is the hex value of NOISE-1442? Reply with it only."),
    );
    await b1.release(h1);
    await b2.release(h2);

    // Every turn's model calls were found in its transcript, before any is read.
    for (const turn of turns) expect(turn.calls.length, turn.label).toBeGreaterThan(0);
    const first = turns[0].calls[0];
    const window = first.input + first.read + first.write;
    const pct = (n: number) => `${((100 * n) / window).toFixed(1)}%`;
    console.log(`open reply (structured): ${JSON.stringify(openReply)}`);
    console.log(
      `window: ${window} tokens on F1's first call (seed context ${analyzeTranscript(transcriptPath).contextTokens})`,
    );
    console.log("turn     | call | input | cache read | cache write | write % of window | output");
    for (const turn of turns) {
      turn.calls.forEach((call, i) => {
        console.log(
          `${turn.label.padEnd(8)} | ${i + 1}    | ${call.input} | ${call.read} | ${call.write} | ${pct(call.write)} | ${call.output}`,
        );
      });
      const u = turn.usage;
      console.log(
        `${turn.label.padEnd(8)} | all  | ${u.input} | ${u.cacheRead} | ${u.cacheCreation} | ${pct(u.cacheCreation)} | ${u.output}  (RunResult)`,
      );
    }

    const [f1Open, f1Ask, f2Open, f2Ask] = turns;
    // The seed ran without tools, so F1's open is the first call with the consult prefix: it
    // writes the window. This also shows the measurement sees a write when there is one.
    expect(f1Open.usage.cacheCreation).toBeGreaterThan(window / 2);
    // Every later call reads the window, and no later turn writes it again.
    for (const turn of [f1Ask, f2Open, f2Ask]) {
      expect(turn.calls[0].read).toBeGreaterThanOrEqual(window * MIN_READ_SHARE);
      expect(turn.usage.cacheCreation).toBeLessThan(window * MAX_WRITE_SHARE);
    }
  }, 900_000);
});
