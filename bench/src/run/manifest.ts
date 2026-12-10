import { existsSync, readFileSync } from "node:fs";
import type { CostWeights } from "../harness/meter";
import type { Role } from "./layout";
import type { Mode } from "./scope";

/** One process that worked on the run: a start, or a resume of the same command. */
export type RunProcess = {
  at: string;
  pid: number;
  claudeVersion: string;
  repoCommit: string;
  steps: string[];
  arms: string[];
};

/**
 * What a run was, written when its first process starts (`manifest.json` in the results dir); each
 * later process appends itself to `processes`. The report prints it beside the numbers.
 */
export type RunManifest = {
  runId: string;
  mode: Mode;
  seed: string;
  corpusDigest: string;
  repoCommit: string;
  claudeVersion: string;
  model: string;
  effort: string;
  limits: Partial<Record<Role, { maxTurns: number | null; timeoutMs: number }>>;
  /** Arm B's compaction window at the start (the full run's is fixed after the build: P19). */
  autoCompactWindow: number;
  /** The run's cost weights (a config value; the report may be given others). */
  costWeights: CostWeights;
  startedAt: string;
  processes: RunProcess[];
};

/** The manifest at `path`, or undefined when there is none. A file that does not parse throws. */
export function readManifest(path: string): RunManifest | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RunManifest;
  } catch {
    throw new Error(`run manifest ${path} does not parse: fix or remove it`);
  }
}
