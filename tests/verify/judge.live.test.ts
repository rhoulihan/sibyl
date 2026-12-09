import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, DEFAULT_CONFIG } from "../../src/core/config";
import { claudeConfigDir } from "../../src/isolation/settings";
import { ClaudeCliRuntime, type SpawnFn } from "../../src/runtime/claude-cli";
import type { JudgeOptions, RunResult } from "../../src/runtime/types";
import { findTranscript, projectsRoot } from "../../src/transcript/transcript";
import { judgeAnswers } from "../../src/verify/judge";
import { LIVE } from "../helpers/live";
import { liveSpawn } from "../helpers/live-home";
import { useLiveHome } from "../helpers/live-suite";

// Runs the real `claude` CLI on the Claude subscription (never --bare, never an API key).
// Opt in with SIBYL_LIVE=1. A judge saves no session, which this test checks. Every child runs in
// a throwaway home inside a guard (useLiveHome), never against the real one.

// Spike S3's labelled set: Q1 and its candidates Q1-paraphrase (match) and Q1-wrong (miss).
const Q1 = "Where are refunds posted, and through which module?";
const Q1_EXPECTED = "To the REFUND_LEDGER table, via src/ledger/refunds.ts.";
const Q1_PARAPHRASE =
  "The code in src/ledger/refunds.ts writes each refund as a row in the refund ledger table (REFUND_LEDGER).";
const Q1_WRONG = "Refunds are posted to the PAYMENT_ADJUSTMENTS table by src/billing/adjust.ts.";

/** Where Claude Code would keep the sessions of a run in `cwd`. */
const projectDir = (cwd: string) => join(projectsRoot(), cwd.replaceAll(/[^A-Za-z0-9]/g, "-"));

/** The judge's results, as `judgeAnswers` got them. */
class RecordingRuntime extends ClaudeCliRuntime {
  readonly results: RunResult[] = [];
  override async judge(o: JudgeOptions): Promise<RunResult> {
    const result = await super.judge(o);
    this.results.push(result);
    return result;
  }
}

describe.skipIf(!LIVE)("judgeAnswers against the real claude CLI", () => {
  const config: Config = { ...DEFAULT_CONFIG, timeoutMs: 180_000 };
  const live = useLiveHome();
  let home: string;
  // The runtime reports a judge's session id as "", so the ids the CLI printed and the cwds it
  // ran in are read off the spawned processes, to check that nothing was saved under them.
  let cliSessionIds: string[];
  let cwds: string[];
  let runtime: RecordingRuntime;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sibyl-home-"));
    vi.stubEnv("SIBYL_HOME", home);
    cliSessionIds = [];
    cwds = [];
    const spawnFn: SpawnFn = (command, args, options) => {
      const child = liveSpawn(command, args, options);
      cwds.push(String(options.cwd));
      let stdout = "";
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.on("close", () => {
        try {
          const id = JSON.parse(stdout).session_id;
          if (typeof id === "string") cliSessionIds.push(id);
        } catch {
          // No JSON result: the test fails on the missing id.
        }
      });
      return child;
    };
    runtime = new RecordingRuntime(config, spawnFn);
  });

  afterEach(async () => {
    // Nothing should be there; if a CLI version saves anyway, remove it all the same.
    for (const id of cliSessionIds) await runtime.discard(id);
    for (const cwd of cwds) rmSync(projectDir(cwd), { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("grades S3's Q1 paraphrase match and Q1 wrong miss, and leaves no session behind", async () => {
    const verdict = await judgeAnswers(
      runtime,
      [
        { question: Q1, expected: Q1_EXPECTED, candidate: Q1_PARAPHRASE },
        { question: Q1, expected: Q1_EXPECTED, candidate: Q1_WRONG },
      ],
      { timeoutMs: config.timeoutMs },
    );
    console.log(
      `verdict ${JSON.stringify(verdict)}; ${runtime.results
        .map((r) => `${Math.round(r.durationMs)} ms, ${r.usage.input}+${r.usage.cacheRead} in`)
        .join("; ")}; cli session ids ${cliSessionIds.join(", ")}`,
    );

    expect(verdict.grades.map((g) => g.grade)).toEqual(["match", "miss"]);
    expect(verdict.pass).toBe(false);
    expect(verdict.error).toBeNull();
    expect(runtime.results).toHaveLength(verdict.judgeCalls);
    for (const result of runtime.results) {
      expect(result.errorMessage).toBeNull();
      expect(findTranscript(result.sessionId)).toBeUndefined();
    }

    // --no-session-persistence: no transcript, no session-env entry, no project dir for the cwd.
    const configDir = claudeConfigDir(process.env, homedir());
    expect(configDir).toBe(live().configDir);
    expect(cliSessionIds).toHaveLength(verdict.judgeCalls);
    for (const id of cliSessionIds) {
      expect(findTranscript(id)).toBeUndefined();
      expect(existsSync(join(configDir, "session-env", id))).toBe(false);
    }
    for (const cwd of cwds) {
      expect(existsSync(cwd)).toBe(false);
      expect(existsSync(projectDir(cwd))).toBe(false);
    }
  }, 600_000);
});
