import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, DEFAULT_CONFIG } from "../../src/core/config";
import { ClaudeCliRuntime } from "../../src/runtime/claude-cli";
import { findTranscript } from "../../src/transcript/transcript";
import { LIVE, seedSession } from "../helpers/live";
import { liveSpawn } from "../helpers/live-home";
import { useLiveHome } from "../helpers/live-suite";

// Runs the real `claude` CLI on the Claude subscription (never --bare, never an API key).
// Opt in with SIBYL_LIVE=1; every session it creates is deleted. Every child runs in a throwaway
// home inside a guard (useLiveHome), so transcripts land in its config dir, never the real one.

const WORD_SCHEMA = {
  type: "object",
  properties: { word: { type: "string" } },
  required: ["word"],
};

describe.skipIf(!LIVE)("ClaudeCliRuntime against the real claude CLI", () => {
  const config: Config = { ...DEFAULT_CONFIG, timeoutMs: 180_000 };
  const live = useLiveHome();
  const runtime = new ClaudeCliRuntime(config, liveSpawn);
  let home: string;
  let cwd: string;
  let created: string[];
  let projectDir: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sibyl-home-"));
    vi.stubEnv("SIBYL_HOME", home);
    cwd = mkdtempSync(join(tmpdir(), "sibyl-live-"));
    created = [];
    projectDir = undefined;
  });

  afterEach(async () => {
    for (const id of created) await runtime.discard(id);
    // Claude Code made this project directory for the temporary cwd, so only this test used it.
    if (projectDir?.endsWith(basename(cwd).replaceAll(/[^A-Za-z0-9]/g, "-"))) {
      rmSync(projectDir, { recursive: true, force: true });
    }
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("forks a session with a schema, resumes the fork, and discards both", async () => {
    const seedId = seedSession(config, cwd, "Remember the code word PELICAN-42. Reply with OK.");
    created.push(seedId);
    projectDir = dirname(findTranscript(seedId) ?? "");
    expect(projectDir.startsWith(`${live().configDir}/projects/`)).toBe(true);

    const fork = await runtime.fork({
      sessionId: seedId,
      cwd,
      prompt: "What is the code word?",
      tools: [],
      jsonSchema: WORD_SCHEMA,
    });
    if (fork.sessionId) created.push(fork.sessionId);
    expect(fork.errorMessage).toBeNull();
    expect(fork.sessionId).not.toBe(seedId);
    expect(fork.structured).toEqual({ word: "PELICAN-42" });
    expect(fork.usage.output).toBeGreaterThan(0);

    const followUp = await runtime.resume({
      sessionId: fork.sessionId,
      cwd,
      prompt: "Repeat the code word.",
      tools: [],
    });
    expect(followUp.errorMessage).toBeNull();
    expect(followUp.sessionId).toBe(fork.sessionId);
    expect(followUp.text).toContain("PELICAN-42");

    for (const id of created) await runtime.discard(id);
    for (const id of created) expect(findTranscript(id)).toBeUndefined();
  }, 600_000);
});
