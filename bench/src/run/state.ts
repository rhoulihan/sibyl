import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { RunErrorKind } from "../../../src/runtime/types";
import type { GradeValue } from "../../../src/verify/judge";
import type { Arm, Specialist, TaskId } from "../core/types";
import { checkRunId } from "./layout";
import type { Mode } from "./scope";

/**
 * The live steps, in the order they run (the one place they are defined, ruling P15). `preflight`
 * comes before every other child (ruling P4): it proves the sandbox, the MCP wiring, the usage
 * accounting and the grading wrap on a few cheap calls, and any failure stops the run.
 */
export const STEPS = [
  "gen",
  "preflight",
  "calibrate",
  "build",
  "register",
  "smoke",
  "answer",
  "tasks",
  "extract",
  "judge",
  "report",
] as const;
export type StepName = (typeof STEPS)[number];

/** Where a run stands: saved after every completed unit of work, so a rerun resumes. */
export type RunState = {
  runId: string;
  mode: Mode;
  seed: string;
  steps: Partial<Record<StepName, "done">>;
  specialists: Partial<
    Record<
      Specialist,
      {
        sessionId: string;
        done: number;
        catchUp: boolean;
        handoffWords?: number;
        /** Why HANDOFF.md cannot be used (F3): `is missing`, `is empty`, `is a hard link`, … */
        handoffProblem?: string;
        coverage?: number;
        contextTokens?: number;
        /** Turns that stopped at their turn cap and stand (F2): `prompt 7: turn cap`. */
        stopped?: string[];
      }
    >
  >;
  generalist: {
    sessionId: string | null;
    done: number;
    catchUps: Specialist[];
    compactions?: number;
    invalid?: string;
    contextTokens?: number;
    /** The share of the scope's KB files the generalist read in full (F3): below 1 stops the run. */
    coverage?: number;
    /** Arm B's compaction window, fixed when the generalist starts (`bCompactWindow`). */
    window?: number;
    /** Turns that stopped at their turn cap and stand, as for the specialists. */
    stopped?: string[];
  };
  windows: Partial<Record<Specialist, { id: string; name: string }>>;
  /** The CLI version (`claude --version`) the preflight passed on (m5). */
  preflightClaudeVersion?: string;
  /** The spot-check sheet as written: how many entries it must have (M6). */
  spotCheck?: { entries: number };
};

/** A coordinator task's grade: the functional test, one constraint test per specialist. */
export type TaskGrade = {
  functional: boolean;
  constraints: Partial<Record<Specialist, boolean>>;
  pass: boolean;
  summary: string;
};

export type AnswerRecord = {
  arm: Arm;
  rep: number;
  qid: string;
  candidate: string | null;
  error: string | null;
  errorKind: RunErrorKind | null;
  durationMs: number;
  /** The try that produced it: its usage entries carry the same attempt id (ruling I3). */
  attempt: string;
  /** Why a failed answer stopped short, when it can be told (ruling I2; a full context). */
  reason?: "turn cap" | "context full";
  opened?: Specialist[];
  leftovers?: number;
};

export type TaskRecord = {
  arm: Arm;
  rep: number;
  taskId: TaskId;
  grade: TaskGrade | null;
  error: string | null;
  durationMs: number;
  /** The try that produced it: its usage entries carry the same attempt id (ruling I3). */
  attempt: string;
  /** Why a failed session stopped short, when it can be told (ruling I2; a full context). */
  reason?: "turn cap" | "context full";
  opened?: Specialist[];
  /** The session's error kind; null when it ended cleanly. */
  errorKind?: RunErrorKind | null;
  /** Arm A: how many copies its coordinator left open (released by the runner). */
  leftovers?: number;
  /** Why the workspace could not be graded as it stood (`failed-tampered: …`); its grade fails. */
  tampered?: string;
};

export type GradeRecord = {
  arm: Arm;
  rep: number;
  qid: string;
  lineage: "registry" | "specialist" | "generalist";
  grade: GradeValue | null;
  reason: string;
  judgeError: string | null;
  /** The hash of the expected answer it was judged against: a later override makes it stale. */
  expectedHash: string;
  /** The attempt of the answer it graded: an answer recorded again makes it stale (M9). */
  attempt: string;
};

export type RTruth = {
  qid: string;
  lineage: "specialist" | "generalist";
  expected: string | null;
  quotes: string[];
  error: string | null;
  /** A human's corrected answer: it wins over `expected`. */
  override?: string;
  /** A human's exclusion: the R question leaves every arm's score (M1). */
  exclude?: boolean;
};

/** A fresh state: no step done, no session started. Throws on a bad run id. */
export function newState(runId: string, mode: Mode, seed: string): RunState {
  checkRunId(runId);
  return {
    runId,
    mode,
    seed,
    steps: {},
    specialists: {},
    generalist: { sessionId: null, done: 0, catchUps: [] },
    windows: {},
  };
}

/** The saved state, or undefined when there is none. A file that does not parse throws. */
export function loadState(path: string): RunState | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text) as RunState;
  } catch {
    throw new Error(`run state ${path} does not parse: fix or remove it`);
  }
}

/**
 * Saves `state` atomically: written (0600) to a temp file beside `path`, then renamed over it, so
 * a crash leaves the old state or the new one, never half of either. Throws on a bad run id.
 */
export function saveState(path: string, state: RunState): void {
  checkRunId(state.runId);
  writeJsonAtomic(path, state);
}

/**
 * Writes `value` as JSON to `path` (0600) through a temp file renamed into place: a crash leaves
 * the old file or the new one, never half of either.
 */
export function writeJsonAtomic(path: string, value: unknown): void {
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Whether the file at `path` exists, is not empty, and does not end in a newline. */
function endsTorn(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Appends `rec` as one JSON line (file mode 0600 when new). After a write torn by a crash (the
 * file does not end in a newline) the record starts on a new line, so it is not glued to the torn
 * one and lost with it (m5).
 */
export function appendJsonl(path: string, rec: unknown): void {
  const lead = endsTorn(path) ? "\n" : "";
  appendFileSync(path, `${lead}${JSON.stringify(rec)}\n`, { mode: 0o600 });
}

/**
 * Rewrites the JSONL file at `path` without the records `drop` matches, atomically (a temp file
 * renamed over it); lines that do not parse are kept as they are. Returns how many it dropped; a
 * missing file drops none.
 */
export function dropRecords<T>(path: string, drop: (rec: T) => boolean): number {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let dropped = 0;
  const kept = text.split("\n").filter((row) => {
    if (row.trim() === "") return false;
    try {
      if (drop(JSON.parse(row) as T)) {
        dropped += 1;
        return false;
      }
    } catch {
      // Not a record: kept as it is.
    }
    return true;
  });
  if (dropped === 0) return 0;
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, kept.map((row) => `${row}\n`).join(""), { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return dropped;
}

/**
 * Every record in a JSONL file; none when it does not exist. A line that does not parse is
 * skipped: its unit of work is missing, so a rerun redoes it. A torn last line (no newline after
 * it: a crash mid-write) is skipped quietly; any other bad line is counted and named on stderr,
 * so a usage log never undercounts silently (n1).
 */
export function readJsonl<T>(path: string): T[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const rows = text.split("\n");
  const out: T[] = [];
  const bad: number[] = [];
  for (const [i, row] of rows.entries()) {
    if (row.trim() === "") continue;
    try {
      out.push(JSON.parse(row) as T);
    } catch {
      // The last element holds what follows the last newline: a torn write, if anything.
      if (i !== rows.length - 1) bad.push(i + 1);
    }
  }
  if (bad.length > 0) {
    const lines = bad.length === 1 ? "line" : "lines";
    process.stderr.write(
      `sibyl-bench: ${path}: skipped ${bad.length} unparseable ${lines} (${bad.join(", ")})\n`,
    );
  }
  return out;
}
