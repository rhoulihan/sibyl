import type {
  IncarnationRuntime,
  JudgeOptions,
  RunOptions,
  RunResult,
  StartOptions,
} from "../../src/runtime/types";

type RunMethod = "fork" | "resume" | "start" | "judge";

/** The text of every unscripted reply. */
export const FAKE_REPLY = "fake reply";

export type FakeCall =
  | { method: "fork" | "resume"; options: RunOptions }
  | { method: "start"; options: StartOptions }
  | { method: "judge"; options: JudgeOptions }
  | { method: "discard"; sessionId: string };

/**
 * A scripted result. `hang: true` makes the call resolve only once its signal aborts, as an
 * aborted error, like a turn killed mid-run.
 */
export type Scripted = Partial<RunResult> & { hang?: boolean };

/**
 * An in-memory IncarnationRuntime for tests. It records every call, options and signal included.
 * `fork` returns ids `fork-1`, `fork-2`, … and `start` ids `start-1`, … unless the call gives
 * `newSessionId`; `resume` keeps the id it was given; `judge` reports an empty id. Each call uses
 * the next result scripted for its method, else a successful plain-text reply, `FAKE_REPLY`.
 */
export class FakeRuntime implements IncarnationRuntime {
  readonly calls: FakeCall[] = [];
  /** How long each run takes to resolve. */
  delayMs: number;
  private readonly scripted: Record<RunMethod, Scripted[]> = {
    fork: [],
    resume: [],
    start: [],
    judge: [],
  };
  private forks = 0;
  private starts = 0;

  constructor(options: { delayMs?: number } = {}) {
    this.delayMs = options.delayMs ?? 0;
  }

  /** Queues results for the next calls of `method`, used in order. */
  script(method: RunMethod, ...results: Scripted[]): this {
    this.scripted[method].push(...results);
    return this;
  }

  /** Makes the next call of `method` fail with `message`. */
  fail(method: RunMethod, message = "injected failure"): this {
    return this.script(method, { isError: true, errorMessage: message, errorKind: "failed" });
  }

  fork(options: RunOptions): Promise<RunResult> {
    this.forks += 1;
    this.calls.push({ method: "fork", options });
    return this.run("fork", options.signal, options.newSessionId ?? `fork-${this.forks}`);
  }

  resume(options: RunOptions): Promise<RunResult> {
    this.calls.push({ method: "resume", options });
    return this.run("resume", options.signal, options.sessionId);
  }

  start(options: StartOptions): Promise<RunResult> {
    this.starts += 1;
    this.calls.push({ method: "start", options });
    return this.run("start", options.signal, options.newSessionId ?? `start-${this.starts}`);
  }

  judge(options: JudgeOptions): Promise<RunResult> {
    this.calls.push({ method: "judge", options });
    return this.run("judge", options.signal, "");
  }

  async discard(sessionId: string): Promise<void> {
    this.calls.push({ method: "discard", sessionId });
  }

  attachCommand(sessionId: string, cwd: string): string {
    return `fake-attach ${sessionId} in ${cwd}`;
  }

  private async run(
    method: RunMethod,
    signal: AbortSignal | undefined,
    sessionId: string,
  ): Promise<RunResult> {
    const { hang, ...scripted } = this.scripted[method].shift() ?? {};
    const result: RunResult = {
      sessionId,
      text: FAKE_REPLY,
      structured: null,
      usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
      isError: false,
      errorMessage: null,
      errorKind: null,
      permissionDenials: [],
      durationMs: this.delayMs,
      warnings: [],
      ...scripted,
    };
    if (hang) {
      await aborted(signal);
      return { ...result, text: "", isError: true, errorMessage: "aborted", errorKind: "aborted" };
    }
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return result;
  }
}

/** Resolves once `signal` aborts; never, without one. */
function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) resolve();
    else signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}
