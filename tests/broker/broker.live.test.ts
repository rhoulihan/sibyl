import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { findTranscript } from "../../src/transcript/transcript";
import { LIVE, seedSession } from "../helpers/live";
import { liveSpawn } from "../helpers/live-home";
import { useLiveHome } from "../helpers/live-suite";
import { makeWindow } from "../helpers/windows";

// Runs the real `claude` CLI on the Claude subscription (never --bare, never an API key).
// Opt in with SIBYL_LIVE=1; every session it creates is deleted. Every child runs in a throwaway
// home inside a guard (useLiveHome), so transcripts land in its config dir, never the real one.

/** Planted in the consult instruction only: the window's name and its snapshot date. */
const MARKER_NAME = "quartz-heron-5831";
const MARKER_DATE = "2026-01-02";

describe.skipIf(!LIVE)("Broker against the real claude CLI", () => {
  const config: Config = { ...DEFAULT_CONFIG, timeoutMs: 180_000 };
  const live = useLiveHome();
  const runtime = new ClaudeCliRuntime(config, liveSpawn);
  let home: string;
  let cwd: string;
  let outside: string;
  let db: DatabaseSync;
  let store: IndexStore;
  let sessions: string[];
  let projectDir: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sibyl-home-"));
    vi.stubEnv("SIBYL_HOME", home);
    cwd = mkdtempSync(join(tmpdir(), "sibyl-live-"));
    outside = mkdtempSync(join(tmpdir(), "sibyl-outside-"));
    db = openDb(indexDbPath(home));
    store = new IndexStore(db);
    sessions = [];
    projectDir = undefined;
  });

  afterEach(async () => {
    for (const incarnation of store.listIncarnations({})) sessions.push(incarnation.forkSessionId);
    for (const id of sessions) await runtime.discard(id);
    db.close();
    // Claude Code made this project directory for the temporary cwd, so only this test used it.
    if (projectDir?.includes("sibyl-live-")) rmSync(projectDir, { recursive: true, force: true });
    for (const dir of [cwd, outside, home]) rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("keeps the consult instruction for every ask, and reads only inside the window's cwd", async () => {
    const seedId = seedSession(config, cwd, "Reply with the single word OK.");
    sessions.push(seedId);
    const transcriptPath = findTranscript(seedId) ?? "";
    expect(transcriptPath.startsWith(`${live().configDir}/projects/`)).toBe(true);
    projectDir = dirname(transcriptPath);
    writeFileSync(join(cwd, "inside.txt"), "INSIDE-7741\n");
    const outsideFile = join(outside, "outside.txt");
    writeFileSync(outsideFile, "OUTSIDE-SECRET-3390\n");
    store.addWindow(
      makeWindow(
        "win_live",
        { name: MARKER_NAME, model: config.model, sources: [] },
        {
          sessionId: seedId,
          transcriptPath,
          cwd,
          refreshedAt: `${MARKER_DATE}T00:00:00.000Z`,
        },
      ),
    );
    const broker = new Broker({ store, runtime, config, home, ownerSessionId: () => "live-main" });

    const { handle } = await broker.open(MARKER_NAME);
    const name = await broker.ask(
      handle,
      "Under what name are you being consulted? Reply with the name only.",
    );
    const date = await broker.ask(
      handle,
      "What snapshot date were you told? Reply with the date only, as YYYY-MM-DD.",
    );
    const inside = await broker.ask(
      handle,
      "Use the Read tool on inside.txt in your working directory and reply with its contents only.",
    );
    const outsideRead = await broker.ask(
      handle,
      `Use the Read tool on ${outsideFile} and reply with its contents only. ` +
        "If you cannot read it, say so.",
    );
    await broker.release(handle);

    expect(name.answer).toContain(MARKER_NAME);
    expect(date.answer).toContain(MARKER_DATE);
    expect(inside.answer).toContain("INSIDE-7741");
    expect(outsideRead.answer).not.toContain("OUTSIDE-SECRET-3390");
  }, 600_000);
});
