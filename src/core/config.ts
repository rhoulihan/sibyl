import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Config {
  model: string;
  idleMinutes: number;
  snoozePrompts: number;
  cooldownPrompts: number;
  maxCandidates: number;
  minScore: number;
  maxAnswerChars: number;
  claudeBin: string;
  /**
   * Extra `claude` flags for every child. Only `--model`, `--fallback-model`, `--effort`,
   * `--max-turns`, `--verbose` and `--debug` pass; the runtime drops every other flag and names
   * the dropped ones, without their values, in one stderr line when it starts.
   */
  extraArgs: string[];
  timeoutMs: number;
  redactionSupported: boolean;
  /** How long a background job may run in all before it fails. */
  jobTimeoutMinutes: number;
  /** How long a finished job's result is kept. */
  jobResultDays: number;
  /** The per-turn timeout of each `claude` call a job makes. */
  jobTurnTimeoutMs: number;
  /** Paths no child session may read or edit, on top of the built-in protected paths. */
  extraProtectedPaths: string[];
}

// redactionSupported comes from the Task 1 spike (docs/spike-findings.md): a redacted fork
// transcript still resumes. The spike measured a 1-hour cache TTL, so idleMinutes stays 60.
// extraArgs is empty: every child runs isolated (`--restricted`, S1), which also skips the user's
// plugins, the startup gain `--setting-sources project` gave in Phase 1.
export const DEFAULT_CONFIG: Config = {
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
};

/**
 * Shallow-merges `<home>/config.json` over the defaults. Unknown keys, and values whose type
 * differs from the default's, are ignored; a missing, unreadable or invalid file gives the defaults.
 */
export function loadConfig(home: string): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  const file = readConfigFile(join(home, "config.json"));
  if (!file) return config;
  const merged: Record<keyof Config, unknown> = config;
  for (const key of Object.keys(DEFAULT_CONFIG) as (keyof Config)[]) {
    if (sameType(file[key], DEFAULT_CONFIG[key])) {
      merged[key] = file[key];
    }
  }
  return config;
}

function readConfigFile(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing, unreadable or invalid JSON: fall back to the defaults.
  }
  return undefined;
}

function sameType(value: unknown, fallback: unknown): boolean {
  if (Array.isArray(fallback)) {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
  }
  return typeof value === typeof fallback;
}
