import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../../src/core/config";
import { indexDbPath, launchStatePath, sibylHome, windowDir } from "../../src/core/paths";

describe("loadConfig", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sibyl-config-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const writeConfig = (text: string) => writeFileSync(join(home, "config.json"), text);

  it("returns the defaults when there is no config file", () => {
    expect(loadConfig(home)).toEqual(DEFAULT_CONFIG);
  });

  it("merges known keys over the defaults and drops unknown keys", () => {
    writeConfig(JSON.stringify({ idleMinutes: 15, bogus: 1 }));
    const config = loadConfig(home);
    expect(config.idleMinutes).toBe(15);
    expect(config).not.toHaveProperty("bogus");
    expect(config).toEqual({ ...DEFAULT_CONFIG, idleMinutes: 15 });
  });

  it("returns the defaults when the file is not valid JSON", () => {
    writeConfig("{ not json");
    expect(loadConfig(home)).toEqual(DEFAULT_CONFIG);
  });

  it("returns the defaults when the file is not a JSON object", () => {
    writeConfig("[1, 2, 3]");
    expect(loadConfig(home)).toEqual(DEFAULT_CONFIG);
  });

  it("ignores a value whose type does not match the default", () => {
    writeConfig(JSON.stringify({ idleMinutes: "15", extraArgs: "--x", model: "m" }));
    expect(loadConfig(home)).toEqual({ ...DEFAULT_CONFIG, model: "m" });
  });

  it("returns a copy that callers cannot use to change the defaults", () => {
    loadConfig(home).extraArgs.push("--mutated");
    expect(loadConfig(home).extraArgs).not.toContain("--mutated");
  });
});

describe("DEFAULT_CONFIG", () => {
  it("holds the defaults: Phase 1's, with no extra args, and the Phase 2 job keys", () => {
    expect(DEFAULT_CONFIG).toEqual({
      model: "claude-opus-5-5",
      idleMinutes: 60,
      snoozePrompts: 10,
      cooldownPrompts: 5,
      maxCandidates: 3,
      minScore: 3,
      maxAnswerChars: 8000,
      claudeBin: "claude",
      extraArgs: [],
      timeoutMs: 300000,
      redactionSupported: true,
      jobTimeoutMinutes: 120,
      jobResultDays: 7,
      jobTurnTimeoutMs: 1_800_000,
      extraProtectedPaths: [],
    });
  });

  it("reads the extra protected paths from config.json", () => {
    const home = mkdtempSync(join(tmpdir(), "sibyl-config-"));
    try {
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({ extraProtectedPaths: ["~/vault"], jobResultDays: 3 }),
      );
      expect(loadConfig(home)).toMatchObject({
        extraProtectedPaths: ["~/vault"],
        jobResultDays: 3,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("paths", () => {
  it("uses SIBYL_HOME when it is set", () => {
    expect(sibylHome({ SIBYL_HOME: "/x" })).toBe("/x");
  });

  it("falls back to ~/.sibyl when SIBYL_HOME is unset or empty", () => {
    expect(sibylHome({})).toBe(join(homedir(), ".sibyl"));
    expect(sibylHome({ SIBYL_HOME: "" })).toBe(join(homedir(), ".sibyl"));
  });

  it("builds the data-home file paths", () => {
    expect(indexDbPath("/h")).toBe(join("/h", "index.db"));
    expect(windowDir("/h", "win_1")).toBe(join("/h", "windows", "win_1"));
    expect(launchStatePath("/h", "s1")).toBe(join("/h", "state", "launch", "s1.json"));
  });
});
