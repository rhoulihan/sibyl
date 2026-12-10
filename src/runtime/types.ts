/** One headless turn in a Claude Code session: the prompt goes in, one result comes out. */
export interface RunOptions {
  sessionId: string;
  cwd: string;
  prompt: string;
  /** Built-in tools the turn may use; an empty list gives it none. The rules' tools are added. */
  tools: string[];
  /** When set, the reply must match this JSON schema and comes back as `structured`. */
  jsonSchema?: object;
  /** The model for this turn, e.g. the one the window was saved with; else the configured one. */
  model?: string;
  /** Linted allow rules: `Bash`, `Read`, `Edit`, `Write` and `WebFetch(domain:…)`; default none. */
  rules?: string[];
  /** Copy the project's hooks into the run's settings; default false (only builds do). */
  projectHooks?: boolean;
  /**
   * For a fork or start: the new session's id, so a caller can track it before the run; default
   * a random UUID.
   */
  newSessionId?: string;
  /** The per-turn timeout; default the configured `timeoutMs`. */
  timeoutMs?: number;
  /** Aborting it kills the child's process group; the result has `errorKind` "aborted". */
  signal?: AbortSignal;
}

/** A fresh session, not a fork. `claudeMd` (default true) appends the project's memory files. */
export type StartOptions = Omit<RunOptions, "sessionId"> & { claudeMd?: boolean };

/** A fresh, unsaved, tool-less turn with its own system prompt, e.g. an answer judge. */
export interface JudgeOptions {
  systemPrompt: string;
  prompt: string;
  jsonSchema: object;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Why a turn failed: the copy's context is full (compaction is off), the sandbox a Bash rule
 * needs is missing, the reply never matched `jsonSchema` (the turn itself ran), Sibyl's own
 * per-turn timeout, an abort of the caller's signal, or anything else.
 */
export type RunErrorKind =
  | "context-full"
  | "sandbox-unavailable"
  | "no-structured-output"
  | "timeout"
  | "aborted"
  | "failed";

export interface RunResult {
  /**
   * The session the turn ran in. For a fork that failed, the id its transcript (if any) was
   * written under; empty when the CLI did not fork and reported the source session's id, and
   * for a judge, which saves no session.
   */
  sessionId: string;
  text: string;
  structured: unknown | null;
  usage: { input: number; cacheRead: number; cacheCreation: number; output: number };
  isError: boolean;
  errorMessage: string | null;
  /** Null on success. */
  errorKind: RunErrorKind | null;
  /** The tool calls the turn's permissions refused. */
  permissionDenials: Array<{ tool: string; input: unknown }>;
  /** Wall-clock time of the whole run, process startup included. */
  durationMs: number;
  /**
   * What the run's cleanup removed that the run should not have left: one
   * `removed sandbox placeholder <path>` line each (S1 C18). Usually empty.
   */
  warnings: string[];
}

/** Runs incarnations: forks of saved sessions that a broker questions and then discards. */
export interface IncarnationRuntime {
  /** Runs a turn in a new fork of `sessionId`; the result carries the fork's id, never `sessionId`. */
  fork(o: RunOptions): Promise<RunResult>;
  /** Runs a turn in `sessionId` itself. Callers store the returned id in case it changed. */
  resume(o: RunOptions): Promise<RunResult>;
  /** Runs the first turn of a fresh session (not a fork) in `o.cwd`. */
  start(o: StartOptions): Promise<RunResult>;
  /** Runs one fresh turn that saves no session, with no tools, in an empty private dir. */
  judge(o: JudgeOptions): Promise<RunResult>;
  /** Deletes the session's transcript and what Claude Code keeps beside it; a no-op if missing. */
  discard(sessionId: string): Promise<void>;
  /** A shell command that opens the session interactively in its cwd. */
  attachCommand(sessionId: string, cwd: string): string;
}

/** Incarnation tools: read and search files, nothing that writes, runs commands or uses MCP. */
export const READ_TOOLS = ["Read", "Grep", "Glob"];
