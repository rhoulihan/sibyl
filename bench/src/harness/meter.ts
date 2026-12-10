import type {
  IncarnationRuntime,
  JudgeOptions,
  RunErrorKind,
  RunOptions,
  RunResult,
  StartOptions,
} from "../../../src/runtime/types";
import type { Arm, Usage } from "../core/types";
import { appendJsonl } from "../run/state";
import { type CliExit, type CliTap, cacheWriteSplit, cliCostUsd } from "./cli-tap";

export type { Usage };

/**
 * Relative prices per token, input = 1: a config value (the manifest records the run's; the
 * report may be given others). `cacheWriteUnsplit` prices cache writes the CLI did not split by
 * TTL.
 */
export type CostWeights = {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheWriteUnsplit: number;
  cacheRead: number;
  output: number;
  /** What weight 1 costs: US dollars per million input tokens, for API-equivalent figures. */
  inputUsdPerMTok: number;
  /** Where the prices come from, and when they were checked. */
  source: string;
};

/**
 * Claude Opus 5.5's prices relative to input (G6 ruling, checked against the pricing page on
 * 2026-12-09): 5-minute cache write 1.25, 1-hour cache write 2.0, cache read 0.05, output 5, at
 * $4 per million input tokens. A cache write the CLI does not split is weighted as a 1-hour one,
 * 2.0: the dearer reading, which counts against arm A, the arm that writes the most cache.
 */
export const DEFAULT_COST_WEIGHTS: CostWeights = {
  input: 1,
  cacheWrite5m: 1.25,
  cacheWrite1h: 2,
  cacheWriteUnsplit: 2,
  cacheRead: 0.05,
  output: 5,
  inputUsdPerMTok: 4,
  source: "platform.claude.com/docs/en/about-claude/pricing, 2026-12-09",
};

const ZERO: Usage = { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 };

const hasSplit = (u: Usage) => u.cacheCreation5m !== undefined || u.cacheCreation1h !== undefined;

/** The cache writes of `u` with no TTL split: all of them when the CLI gave no split. */
export function unsplitCacheWrites(u: Usage): number {
  if (!hasSplit(u)) return u.cacheCreation;
  return Math.max(0, u.cacheCreation - (u.cacheCreation5m ?? 0) - (u.cacheCreation1h ?? 0));
}

/** The usage priced in input-token equivalents under `w` (default `DEFAULT_COST_WEIGHTS`). */
export function weightedCost(u: Usage, w: CostWeights = DEFAULT_COST_WEIGHTS): number {
  return (
    u.input * w.input +
    (u.cacheCreation5m ?? 0) * w.cacheWrite5m +
    (u.cacheCreation1h ?? 0) * w.cacheWrite1h +
    unsplitCacheWrites(u) * w.cacheWriteUnsplit +
    u.cacheRead * w.cacheRead +
    u.output * w.output
  );
}

/** The sum of `us`; the TTL split is carried (missing parts as 0) when any of them has one. */
export function sumUsage(us: Usage[]): Usage {
  const total = us.reduce(
    (a, u) => ({
      input: a.input + u.input,
      cacheRead: a.cacheRead + u.cacheRead,
      cacheCreation: a.cacheCreation + u.cacheCreation,
      output: a.output + u.output,
    }),
    { ...ZERO },
  );
  if (!us.some(hasSplit)) return total;
  return {
    ...total,
    cacheCreation5m: us.reduce((n, u) => n + (u.cacheCreation5m ?? 0), 0),
    cacheCreation1h: us.reduce((n, u) => n + (u.cacheCreation1h ?? 0), 0),
  };
}

/**
 * How the CLI and the API word a plan's usage limit, an overload, a server or connection failure,
 * or a login problem (ruling P7 widens the plan's pattern; I1 narrows it to CLI- and API-shaped
 * text; F2 widens it again, in those shapes). The corpus talks about Ferrolink's rate limit, HTTP
 * 429 and 503, overloads, connection errors and timeouts, and a failed turn's error can carry the
 * model's own text, so a bare "rate limit", "limit reached", "429", "connection error" or "timed
 * out" never matches: only the CLI's sentences (`limit reached` with its reset note or `|<epoch>`
 * marker), `API Error: <status or failure>`, a line that is only the CLI's failure, and the API's
 * error types.
 */
const PAUSE_PATTERN = new RegExp(
  [
    "usage limit reached",
    "(5-hour|weekly|session|opus|sonnet) limit reached",
    "\\blimit reached\\s*(?:[|∙·•]|[.!]?\\s*(?:your limit|resets?\\b))",
    "limit will reset",
    "hit your (\\w+ )?limit",
    "reached your usage limit",
    "API Error:\\s*(401|403|429|5\\d\\d)\\b",
    "API Error:\\s*(Connection error|Request timed out)",
    "^\\s*(Connection error|Request timed out)\\.?\\s*$",
    "\\b(rate_limit|overloaded|authentication|permission)_error\\b",
    "please run /login",
    "invalid api key",
    "oauth token (has )?(expired|been revoked)",
    "credit balance is too low",
  ].join("|"),
  "im",
);

/**
 * Whether a call's error, in the CLI's or the API's own words, says a usage limit was hit, the API
 * is overloaded or failed (a 5xx, a connection error, a request timeout), or the CLI is not logged
 * in: the run pauses.
 */
export function isUsageLimit(message: string | null): boolean {
  return message !== null && PAUSE_PATTERN.test(message);
}

export const METER_PHASES = [
  "preflight",
  "build",
  "register",
  "smoke",
  "answer",
  "task",
  "extract",
  "calibrate",
  "judge",
] as const;

/**
 * What a metered call belongs to. `attempt` (ruling P6) tells apart the tries of one answer: a
 * paused try's entries stay in the log, and lookups for the recorded try filter on it.
 */
export type MeterTag = {
  phase: (typeof METER_PHASES)[number];
  arm?: Arm;
  rep?: number;
  id?: string;
  role?: string;
  attempt?: string;
};

export type MeterEntry = MeterTag & {
  at: string;
  method: "fork" | "resume" | "start" | "judge";
  sessionId: string;
  usage: Usage;
  durationMs: number;
  isError: boolean;
  errorKind: RunErrorKind | null;
  errorMessage: string | null;
  /** The CLI's own cost figure for the call (`total_cost_usd`), when the bench saw it. */
  cliCostUsd?: number;
};

/** Whether `e` belongs to the try `tag` names: the same phase, arm, rep, id and attempt. */
export function sameAttempt(e: MeterTag, tag: MeterTag): boolean {
  return (
    e.phase === tag.phase &&
    e.arm === tag.arm &&
    e.rep === tag.rep &&
    e.id === tag.id &&
    e.attempt === tag.attempt
  );
}

/** A sink that appends each entry as one JSON line to `path` (whose dir must exist). */
export function fileSink(path: string): (e: MeterEntry) => void {
  return (e) => appendJsonl(path, e);
}

/**
 * Meters every model call of `inner`: each `fork`, `resume`, `start` and `judge` sends one entry
 * (its CLI-JSON usage, duration and error) under the active tag to `sink`. With `tap` (the
 * `CliTap` on `inner`'s spawn function) the entry's usage also holds the CLI's cache-write split
 * by TTL and its cost figure, and `lastExit` how the call's child ended; the result the caller
 * gets is `inner`'s, unchanged. A call that throws is metered as a failed call and rethrown.
 * `discard` and `attachCommand` pass through unmetered. For sequential use: `withTag` sets the
 * tag for one piece of work at a time.
 */
export class MeteredRuntime implements IncarnationRuntime {
  private tag: MeterTag;
  /** How the last metered call's child ended, as the tap saw it; undefined without one. */
  lastExit: CliExit | undefined;

  constructor(
    private readonly inner: IncarnationRuntime,
    private readonly sink: (e: MeterEntry) => void,
    tag: MeterTag = { phase: "build" },
    private readonly tap?: CliTap,
  ) {
    this.tag = tag;
  }

  /** Runs `work` with every call metered under `tag`; the previous tag is back afterwards. */
  async withTag<T>(tag: MeterTag, work: () => Promise<T>): Promise<T> {
    const previous = this.tag;
    this.tag = tag;
    try {
      return await work();
    } finally {
      this.tag = previous;
    }
  }

  fork(o: RunOptions): Promise<RunResult> {
    return this.metered("fork", o.newSessionId ?? "", () => this.inner.fork(o));
  }

  resume(o: RunOptions): Promise<RunResult> {
    return this.metered("resume", o.sessionId, () => this.inner.resume(o));
  }

  start(o: StartOptions): Promise<RunResult> {
    return this.metered("start", o.newSessionId ?? "", () => this.inner.start(o));
  }

  judge(o: JudgeOptions): Promise<RunResult> {
    return this.metered("judge", "", () => this.inner.judge(o));
  }

  discard(sessionId: string): Promise<void> {
    return this.inner.discard(sessionId);
  }

  attachCommand(sessionId: string, cwd: string): string {
    return this.inner.attachCommand(sessionId, cwd);
  }

  private async metered(
    method: MeterEntry["method"],
    knownSessionId: string,
    call: () => Promise<RunResult>,
  ): Promise<RunResult> {
    const tag = this.tag;
    const started = performance.now();
    let result: RunResult;
    try {
      result = await call();
    } catch (error) {
      this.lastExit = this.tap?.take(knownSessionId);
      this.sink({
        ...tag,
        at: new Date().toISOString(),
        method,
        sessionId: knownSessionId,
        usage: { ...ZERO },
        durationMs: Math.round(performance.now() - started),
        isError: true,
        errorKind: "failed",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    const exit = this.tap?.take(result.sessionId);
    this.lastExit = exit;
    const cost = cliCostUsd(exit?.json);
    this.sink({
      ...tag,
      at: new Date().toISOString(),
      method,
      sessionId: result.sessionId,
      usage: { ...result.usage, ...cacheWriteSplit(exit?.json) },
      durationMs: result.durationMs,
      isError: result.isError,
      errorKind: result.errorKind,
      errorMessage: result.errorMessage,
      ...(cost === undefined ? {} : { cliCostUsd: cost }),
    });
    return result;
  }
}
