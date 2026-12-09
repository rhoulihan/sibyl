import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sandboxProbe } from "../../scripts/e2e/sandbox-probe";
import { type Config, DEFAULT_CONFIG } from "../../src/core/config";
import { isolationContext, makePrivateDir } from "../../src/isolation/run-env";
import { ClaudeCliRuntime } from "../../src/runtime/claude-cli";
import { findTranscript, projectsRoot } from "../../src/transcript/transcript";
import { LIVE, seedSession } from "../helpers/live";
import { liveSpawn } from "../helpers/live-home";
import { useLiveHome } from "../helpers/live-suite";

// Runs the real `claude` CLI on the Claude subscription (never --bare, never an API key).
// Opt in with SIBYL_LIVE=1; every session it creates is deleted. Every child runs in a throwaway
// home inside a guard (useLiveHome), so transcripts land in its config dir, never the real one.

describe.skipIf(!LIVE)("the isolation layer against the real claude CLI", () => {
  const config: Config = { ...DEFAULT_CONFIG, timeoutMs: 240_000 };
  const live = useLiveHome();
  const runtime = new ClaudeCliRuntime(config, liveSpawn);
  let home: string;
  let cwd: string;
  let sessions: string[];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sibyl-home-"));
    vi.stubEnv("SIBYL_HOME", home);
    cwd = mkdtempSync(join(tmpdir(), "sibyl-iso-live-"));
    sessions = [];
  });

  afterEach(async () => {
    for (const id of sessions) await runtime.discard(id);
    for (const id of sessions) expect(findTranscript(id)).toBeUndefined();
    // Claude Code made this project dir for the temporary cwd, so only this test used it.
    rmSync(join(projectsRoot(), cwd.replaceAll(/[^A-Za-z0-9]/g, "-")), {
      recursive: true,
      force: true,
    });
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("passes every sandbox probe check", async () => {
    // Outside any session scratchpad (S1 C7): under Sibyl's private temp root, which is under the
    // live home's short TMPDIR.
    const root = makePrivateDir("probe-", isolationContext());
    expect(root.startsWith(`${live().tmpDir}/`)).toBe(true);
    try {
      const { checks, sessions: made } = await sandboxProbe({ config, root });
      for (const c of checks) console.log(`${c.pass ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`);
      expect(checks.filter((c) => !c.pass)).toEqual([]);
      expect(made.length).toBeGreaterThan(0);
      for (const id of made) expect(findTranscript(id)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 900_000);

  it("refuses /compact in a copy (S2 E9)", async () => {
    const seedId = seedSession(config, cwd, "Reply with the single word OK.");
    sessions.push(seedId);
    const result = await runtime.resume({ sessionId: seedId, cwd, prompt: "/compact", tools: [] });
    console.log(`/compact in a copy: ${JSON.stringify(result.text)}`);
    expect(result.text).toContain("isn't available");
  }, 600_000);

  it("reports a copy past the context limit as context-full (S2 E10)", async () => {
    const table = Array.from(
      { length: 400 },
      (_, i) => `NOISE-${String(i + 1).padStart(3, "0")} ${randomBytes(16).toString("hex")}`,
    ).join("\n");
    const seedId = seedSession(config, cwd, `A padding table:\n${table}\nReply only with OK.`);
    sessions.push(seedId);
    const limited = new ClaudeCliRuntime(config, liveSpawn, {
      env: { ...process.env, CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: "6000" },
    });
    const result = await limited.resume({
      sessionId: seedId,
      cwd,
      prompt: "What is NOISE-077's hex value?",
      tools: [],
    });
    console.log(`context-full: ${result.errorKind} ${JSON.stringify(result.errorMessage)}`);
    expect(result.errorKind).toBe("context-full");
  }, 600_000);
});
