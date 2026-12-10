import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { releaseIncarnation } from "../../../src/broker/release";
import type { IndexStore } from "../../../src/index/store";
import type { RunErrorKind, RunResult } from "../../../src/runtime/types";
import { findTranscript, projectsRoot } from "../../../src/transcript/transcript";
import type { Arm, Usage } from "../core/types";
import type { LoadedCorpus } from "../generate";
import {
  isUsageLimit,
  type MeterEntry,
  type MeteredRuntime,
  type MeterTag,
  sameAttempt,
} from "../harness/meter";
import { type BenchRuntimes, incarnationConfig } from "../harness/runtimes";
import { type RunLayout, runnerGitDir } from "../run/layout";
import type { Scope } from "../run/scope";
import { dropRecords, type RunState, readJsonl } from "../run/state";
import { turnsSince } from "../run/transcripts";
import { makeWorkspace, removeWorkspace, type WorkspaceSpec } from "../run/workspace";

// What every live step shares: the run's context, the pause rules (a usage limit, a call that used
// no tokens, three failed results in a row: ruling P7), and the session and workspace chores each
// arm repeats: copying a transcript, making a fresh workspace, cleaning up however a unit ends.

/** Everything a step needs. `saveState` writes `state` to the run's state file. */
export type StepContext = {
  layout: RunLayout;
  scope: Scope;
  corpus: LoadedCorpus;
  state: RunState;
  saveState(): void;
  rt: BenchRuntimes;
  store: IndexStore;
  log(line: string): void;
  /** Counts failed results in a row across the run's answers (ruling P7). */
  breaker: FailureBreaker;
};

/**
 * The run stops here and resumes on a rerun of the same command (exit 3): a usage or rate limit,
 * a login problem, a call that used no tokens, or three failed results in a row. Whatever unit of
 * work was under way records nothing.
 */
export class PausedError extends Error {
  constructor(why: string) {
    super(`paused: ${why}`);
    this.name = "PausedError";
  }
}

/** An arm that cannot be run validly (arm B whose generalist never compacted: ruling P13). */
export class ArmInvalidError extends Error {
  constructor(
    readonly arm: Arm,
    readonly reason: string,
  ) {
    super(`arm ${arm} invalid: ${reason}`);
    this.name = "ArmInvalidError";
  }
}

/** `text` on one line, cut to `max` characters: for messages and logs. */
export const excerpt = (text: string | null | undefined, max = 200) =>
  (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Error kinds the runner itself signals: its per-turn timeout, its abort (ruling R1). */
const RUNNER_ABORTS: ReadonlyArray<RunErrorKind | null> = ["timeout", "aborted"];

const tokens = (u: Usage) => u.input + u.cacheRead + u.cacheCreation + u.output;

/**
 * Why a call's result pauses the run, or null (rulings P7, R1): its error names a usage limit or a
 * login problem in the CLI's words (`isUsageLimit`), or it used no tokens at all, which is how a
 * logged-out or limited CLI fails when it words the error otherwise. Only an abort the runner
 * itself signalled may use nothing without a pause: a `timeout` or `aborted` result, or, with
 * `runnerAborted`, any call cut off because the runner aborted the session that made it. A full
 * context never pauses, whatever its usage: it is deterministic, a rerun hits the same wall, so it
 * is the arm's miss (`context full`).
 */
export function pauseReason(
  r: Pick<RunResult, "errorMessage" | "errorKind" | "usage">,
  o: { runnerAborted?: boolean } = {},
): string | null {
  if (r.errorKind === "context-full") return null;
  if (isUsageLimit(r.errorMessage)) {
    return `a usage limit, an API failure or a login problem: ${excerpt(r.errorMessage)}`;
  }
  if (o.runnerAborted || RUNNER_ABORTS.includes(r.errorKind)) return null;
  if (tokens(r.usage) === 0) {
    const why = r.errorMessage === null ? "no error" : excerpt(r.errorMessage);
    return `a call used no tokens (${why}): the CLI may be logged out or limited`;
  }
  return null;
}

/** A failed run shorter than this did no work: the CLI failed before the model did anything. */
const SYSTEMIC_MS = 1000;

/**
 * Whether a `failed` result looks systemic, not like the arm's own miss (ruling I2): it produced
 * no output, ended within a second, or its error is a limit's words. A turn cap, any failure
 * after real work, and any other error kind (a full context above all) are not systemic: each is
 * recorded as the arm's answer, and resets the breaker's count.
 */
export function systemicFailure(
  r: Pick<RunResult, "errorKind" | "errorMessage" | "usage" | "durationMs">,
): boolean {
  if (r.errorKind !== "failed") return false;
  return r.usage.output === 0 || r.durationMs < SYSTEMIC_MS || isUsageLimit(r.errorMessage);
}

/** How the CLI may word a `--max-turns` stop (the pilot's preflight records the real wording). */
const TURN_CAP = /max(imum)?[ _-]?(number of )?turns/i;

/** Why a turn stopped short, when it can be told: recorded beside the arm's miss. */
export type StopReason = "turn cap" | "context full";

/**
 * Why a turn stopped short, when it can be told: `context full` for a full context; `turn cap`
 * for a failed turn whose error names the turn limit, or whose transcript shows at least
 * `maxTurns` model turns after `prompt` (ruling I2); else undefined.
 */
export function stopReason(
  r: Pick<RunResult, "errorKind" | "errorMessage">,
  transcript: string | undefined,
  prompt: string,
  maxTurns: number | null,
): StopReason | undefined {
  if (r.errorKind === "context-full") return "context full";
  if (r.errorKind !== "failed") return undefined;
  if (TURN_CAP.test(r.errorMessage ?? "")) return "turn cap";
  if (maxTurns !== null && transcript && turnsSince(transcript, prompt) >= maxTurns) {
    return "turn cap";
  }
  return undefined;
}

/** Where a unit's record goes, and its attempt: what the breaker un-records when it trips. */
export type RecordRef = { file: string; attempt: string };

/**
 * Counts systemic failures (`systemicFailure`) in a row; any other outcome resets the count. The
 * third pauses the run (rulings P7, R1): it throws `PausedError` before the third is recorded,
 * after removing the records of the earlier ones in the streak, so a rerun answers them again
 * instead of keeping them as misses.
 */
export class FailureBreaker {
  static readonly LIMIT = 3;
  private streak: Array<RecordRef | undefined> = [];

  /** Notes one outcome before it is recorded, with where its record will go, if anywhere. */
  note(systemic: boolean, record?: RecordRef): void {
    if (!systemic) {
      this.streak = [];
      return;
    }
    if (this.streak.length + 1 < FailureBreaker.LIMIT) {
      this.streak.push(record);
      return;
    }
    const recorded = this.streak.filter((r): r is RecordRef => r !== undefined);
    this.streak = [];
    for (const file of new Set(recorded.map((r) => r.file))) {
      const attempts = new Set(recorded.filter((r) => r.file === file).map((r) => r.attempt));
      dropRecords<{ attempt?: unknown }>(
        file,
        (rec) => typeof rec.attempt === "string" && attempts.has(rec.attempt),
      );
    }
    throw new PausedError(
      `${FailureBreaker.LIMIT} failed results in a row that look systemic; ` +
        "they are not recorded and are run again on resume",
    );
  }
}

/**
 * Runs one turn under `tag` and returns its result. Throws `PausedError` when the result pauses
 * the run (`pauseReason`), or when it is the breaker's third systemic failure in a row (a turn
 * with no record: a build turn).
 */
export async function runTurn(
  rt: MeteredRuntime,
  tag: MeterTag,
  call: () => Promise<RunResult>,
  breaker?: FailureBreaker,
): Promise<RunResult> {
  const result = await rt.withTag(tag, call);
  const why = pauseReason(result);
  if (why) throw new PausedError(why);
  breaker?.note(systemicFailure(result));
  return result;
}

/** `tag` with a fresh attempt id (ruling P6), so lookups see only this try's usage entries. */
export function attempt(tag: Omit<MeterTag, "attempt">): MeterTag {
  return { ...tag, attempt: randomUUID() };
}

/**
 * Throws `PausedError` when any usage entry of `tag`'s attempt pauses the run: the calls a step
 * makes through a broker, or an MCP server makes for a coordinator, are seen only in the log.
 * `runnerAborted`: the runner aborted the session those calls served (`pauseReason`).
 */
export function pauseFromLog(
  l: RunLayout,
  tag: MeterTag,
  o: { runnerAborted?: boolean } = {},
): void {
  for (const entry of readJsonl<MeterEntry>(l.files.usage)) {
    if (!sameAttempt(entry, tag)) continue;
    const why = pauseReason(entry, o);
    if (why) throw new PausedError(why);
  }
}

/** The transcript of session `id` in the live config dir's projects, or undefined. */
export function transcriptOf(id: string): string | undefined {
  return findTranscript(id, projectsRoot());
}

/** Copies session `id`'s transcript to `dest`; false when the session left none. */
export function copyTranscript(id: string, dest: string): boolean {
  const source = transcriptOf(id);
  if (!source) return false;
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  copyFileSync(source, dest);
  return true;
}

/**
 * Makes `ws` afresh from `spec` (whatever an earlier, interrupted try left there goes first) with
 * its runner git dir, and returns that git dir.
 */
export function freshWorkspace(l: RunLayout, ws: string, spec: WorkspaceSpec): string {
  const gitDir = runnerGitDir(l, ws);
  removeWorkspace(ws, gitDir);
  makeWorkspace(ws, spec, gitDir);
  return gitDir;
}

/**
 * Removes every workspace under `ws/<kind>/<arm>` (questions `q`, tasks `t`) and its runner git
 * dir. Each unit removes its own when it ends; this removes what a killed process left, so no
 * later rep can read an earlier one's work (its role keeps that dir readable). The arm dir stays:
 * every deny list names it.
 */
export function clearTransient(l: RunLayout, kind: "q" | "t", arm: Arm): void {
  const dir = join(l.root, "ws", kind, arm);
  let reps: string[] = [];
  try {
    reps = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const rep of reps) {
    const ws = join(dir, rep);
    removeWorkspace(ws, runnerGitDir(l, ws));
  }
}

/** An error's message, whatever was thrown. */
export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs `work`, then every cleanup in order, each one whatever the others did. When `work` threw,
 * a cleanup's error is logged and `work`'s error is rethrown (a pause stays a pause); when it did
 * not, the first cleanup error is thrown.
 */
export async function withCleanup<T>(
  log: (line: string) => void,
  work: () => Promise<T>,
  ...cleanups: Array<() => unknown>
): Promise<T> {
  const runCleanups = async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  };
  let value: T;
  try {
    value = await work();
  } catch (error) {
    for (const e of await runCleanups()) log(`cleanup failed after an error: ${message(e)}`);
    throw error;
  }
  const errors = await runCleanups();
  if (errors.length > 0) throw errors[0];
  return value;
}

/**
 * Releases every incarnation still open in the store, whoever opened it, discarding its fork with
 * the incarnation role's runtime; returns how many it released. Before an answer it clears what a
 * killed run left (no copy that saw another question is ever reused); after a coordinator, what
 * the coordinator left open (Review Focus 3).
 */
export async function releaseOpen(ctx: StepContext): Promise<number> {
  const l = ctx.layout;
  const open = ctx.store.listIncarnations({ status: "open" });
  if (open.length === 0) return 0;
  const d = {
    store: ctx.store,
    runtime: ctx.rt.forRole("incarnation", join(l.root, "ws", "specialists")),
    config: incarnationConfig(l),
  };
  let released = 0;
  for (const { handle } of open) {
    if (await releaseIncarnation(d, handle)) released += 1;
  }
  return released;
}

/** How one arm session went: its result, its wall time, and why it stopped, if told. */
export type SessionOutcome = { result: RunResult; durationMs: number; reason?: StopReason };

/** The attempt id of `tag`; every unit's tag has one (`attempt`). */
export function attemptOf(tag: MeterTag): string {
  if (!tag.attempt) throw new Error("a unit's meter tag has no attempt id");
  return tag.attempt;
}

/**
 * One turn in a fresh session of `rt`, a start or a fork, whose new id `run` is given (`prompt`
 * is what it sends): its wall time is the turn's alone; then the pause rules (its result, its
 * attempt's usage entries, the breaker, with the unit's record going to `recordsTo`), why it
 * stopped (`stopReason`, against `maxTurns`), its transcript copied to `transcriptTo`, and the
 * session discarded however it ends. Arms B, C and D answer and work this way.
 */
export async function oneSession(
  ctx: StepContext,
  o: {
    rt: MeteredRuntime;
    tag: MeterTag;
    prompt: string;
    maxTurns: number | null;
    transcriptTo: string;
    recordsTo: string;
    run: (sessionId: string) => Promise<RunResult>;
  },
): Promise<SessionOutcome> {
  const sessionId = randomUUID();
  return withCleanup(
    ctx.log,
    async () => {
      const started = performance.now();
      const result = await o.rt.withTag(o.tag, () => o.run(sessionId));
      const durationMs = Math.round(performance.now() - started);
      const why = pauseReason(result);
      if (why) throw new PausedError(why);
      pauseFromLog(ctx.layout, o.tag);
      ctx.breaker.note(systemicFailure(result), {
        file: o.recordsTo,
        attempt: attemptOf(o.tag),
      });
      const reason = stopReason(result, transcriptOf(sessionId), o.prompt, o.maxTurns);
      copyTranscript(sessionId, o.transcriptTo);
      return { result, durationMs, ...(reason ? { reason } : {}) };
    },
    () => o.rt.discard(sessionId),
  );
}
