import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "../core/config";
import { isPlainId } from "../core/paths";
import type { SandboxStatus } from "../isolation/rules";
import {
  type IsolatedRun,
  type IsolationContext,
  type IsolationSpec,
  isolationContext,
  makePrivateDir,
  prepareRun,
} from "../isolation/run-env";
import { detectSandbox } from "../isolation/sandbox";
import { claudeConfigDir } from "../isolation/settings";
import { findTranscript } from "../transcript/transcript";
import type {
  IncarnationRuntime,
  JudgeOptions,
  RunErrorKind,
  RunOptions,
  RunResult,
  StartOptions,
} from "./types";

/** After SIGTERM to a child's process group, how long it has to close before SIGKILL. */
export const KILL_GRACE_MS = 5_000;

/** The result key that holds the `--json-schema` reply as a parsed object (docs/spike-findings.md). */
const STRUCTURED_OUTPUT_FIELD = "structured_output";

/** How much of stderr an error message keeps: its last characters. */
const STDERR_TAIL = 500;
/** How much of stderr is kept to classify an error, a marker included. */
const STDERR_KEEP = 8_000;

/** What the CLI prints when it refuses to start without its sandbox (S1 C10). */
const SANDBOX_MISSING = "sandbox required but unavailable";

/**
 * The result subtype when the reply never matched `--json-schema`: the StructuredOutput retries
 * ran out (Claude Code 2.1.341). Matched exactly; the text alone never counts.
 */
const NO_STRUCTURED_OUTPUT = "error_max_structured_output_retries";

/**
 * The only flags `cfg.extraArgs` may add, and whether each takes a value. It is an allowlist:
 * any other flag (`--bare`, `--settings`, `--allowedTools`, `--add-dir`, `--mcp-config`, …)
 * could undo the isolation or move billing off the subscription.
 */
const EXTRA_FLAGS = new Map<string, "none" | "required" | "optional">([
  ["--model", "required"],
  ["--fallback-model", "required"],
  ["--effort", "required"],
  ["--max-turns", "required"],
  ["--verbose", "none"],
  ["--debug", "optional"],
]);

/**
 * The process group of every child still running, across all runtimes in this process: each
 * child leads its own group (`detached`), so nothing else kills it when this process dies.
 */
const liveGroups = new Set<number>();

/**
 * SIGKILLs the process group of every child still running, so none outlives this process. The
 * MCP server calls it on exit, on SIGTERM, SIGHUP and SIGINT, and when its stdin closes. Never
 * throws: a group that is already gone (ESRCH) is skipped, and so is one that cannot be killed.
 */
export function killAllChildren(): void {
  for (const group of liveGroups) {
    try {
      process.kill(-group, "SIGKILL");
    } catch {
      // ESRCH: already gone. Nothing else can be done about any other error while exiting.
    }
  }
  liveGroups.clear();
}

/** The process groups `killAllChildren` would kill now. */
export function liveChildGroups(): number[] {
  return [...liveGroups];
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

/** How a `claude` process ended: it closed, it never started, or Sibyl killed it. */
type Exit =
  | {
      kind: "closed";
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }
  | { kind: "failed"; message: string }
  | { kind: "killed"; reason: "timeout" | "aborted"; message: string };

/** One turn as the runtime runs it. */
interface Turn {
  /** The args before the isolation args: print mode, model, and how the session is chosen. */
  head: string[];
  spec: IsolationSpec;
  prompt: string;
  jsonSchema?: object;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** The id a result reports when the CLI prints none. */
  sessionId: string;
}

/**
 * Runs incarnations, builders and judges through the `claude` CLI in print mode, billed to the
 * user's Claude subscription. Every turn is a fresh `claude -p` process on the isolation layer
 * (`prepareRun`): `--restricted`, no MCP servers, only the tools the caller names plus those its
 * rules need, a generated settings file whose denies cover every protected path, compaction
 * off, a private `TMPDIR`, and an env with no API key. It never passes `--bare`, which forces
 * API-key auth.
 *
 * Each child leads its own process group (`detached`), so a timeout or an abort kills the
 * sandboxed grandchildren too: SIGTERM to the group, then SIGKILL after `KILL_GRACE_MS`. Every
 * run ends, a normal exit included, with SIGKILL to whatever is left of the group. A process that
 * is going away calls `killAllChildren` for the runs still going.
 */
export class ClaudeCliRuntime implements IncarnationRuntime {
  private sandboxStatus: SandboxStatus | undefined;
  /** The allowlisted part of `cfg.extraArgs`, which every turn appends. */
  private readonly extraArgs: string[];

  /**
   * `iso` overrides parts of the default `isolationContext()`; tests give a temp home. When the
   * allowlist drops any of `cfg.extraArgs`, one stderr line names the dropped flags, never a value.
   */
  constructor(
    private readonly cfg: Config,
    private readonly spawnFn: SpawnFn = spawn,
    private readonly iso: Partial<IsolationContext> = {},
  ) {
    const { kept, dropped } = allowedExtraArgs(cfg.extraArgs);
    this.extraArgs = kept;
    if (dropped.length > 0) {
      process.stderr.write(
        `sibyl: config extraArgs: ignored ${dropped.join(", ")} (only ${allowedFlagList()} ` +
          "pass, each with the value it needs)\n",
      );
    }
  }

  /**
   * The fork's id is chosen before it runs and passed as `--session-id`, so even a fork killed
   * before it printed its result reports the id its transcript was written under. Forks carry
   * the source's system-prompt snapshot (S1 C8), so no `CLAUDE.md` is appended.
   */
  async fork(o: RunOptions): Promise<RunResult> {
    const id = o.newSessionId ?? randomUUID();
    const result = await this.run({
      ...this.turn(o, false),
      head: [...this.head(o.model), "--resume", o.sessionId, "--fork-session", "--session-id", id],
      sessionId: id,
    });
    if (result.sessionId !== o.sessionId) return result;
    // The CLI did not fork. The id must not reach a caller: one that discards a failed fork
    // would delete the source session.
    return {
      ...result,
      sessionId: "",
      isError: true,
      errorMessage: `the fork reported the source session's id: ${o.sessionId}`,
      errorKind: "failed",
    };
  }

  /**
   * The spike found that `--resume` without `--fork-session` keeps the session id
   * (`resumeKeepsSessionId=ok`). The id is still read from the result, so if a CLI version
   * ever changes it, the caller gets the new id.
   */
  resume(o: RunOptions): Promise<RunResult> {
    return this.run({
      ...this.turn(o, false),
      head: [...this.head(o.model), "--resume", o.sessionId],
      sessionId: o.sessionId,
    });
  }

  start(o: StartOptions): Promise<RunResult> {
    const id = o.newSessionId ?? randomUUID();
    return this.run({
      ...this.turn(o, o.claudeMd ?? true),
      head: [...this.head(o.model), "--session-id", id],
      sessionId: id,
    });
  }

  /**
   * Runs in a fresh empty dir (S3: nothing is read or written there), removed afterwards. With
   * `--no-session-persistence` nothing is saved, so the result's session id is empty.
   */
  async judge(o: JudgeOptions): Promise<RunResult> {
    const started = performance.now();
    if (o.signal?.aborted) return failure("aborted", "aborted", "", started);
    const ctx = this.context();
    let dir: string;
    try {
      dir = makePrivateDir("judge-", ctx);
    } catch (error) {
      return failure(errorText(error), "failed", "", started);
    }
    try {
      const result = await this.run(
        {
          head: [
            ...this.head(o.model),
            "--no-session-persistence",
            "--system-prompt",
            o.systemPrompt,
          ],
          spec: { cwd: dir, tools: [], rules: [], projectHooks: false, claudeMd: false },
          prompt: o.prompt,
          jsonSchema: o.jsonSchema,
          timeoutMs: o.timeoutMs,
          signal: o.signal,
          sessionId: "",
        },
        ctx,
        started,
      );
      return { ...result, sessionId: "" };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Deletes the transcript, the session's side dir beside it, the project dir when that leaves
   * it empty, and the session's `session-env` entry, which a Bash-using session leaves even
   * when its transcript is already gone (S1 Cleanup).
   */
  async discard(sessionId: string): Promise<void> {
    if (!isPlainId(sessionId)) return;
    const configDir = claudeConfigDir(this.iso.env ?? process.env, this.iso.homeDir ?? homedir());
    const transcript = findTranscript(sessionId, join(configDir, "projects"));
    if (transcript) {
      await rm(transcript, { force: true });
      // The session's subagent transcripts and saved tool results live beside it, in <sessionId>/.
      await rm(join(dirname(transcript), sessionId), { recursive: true, force: true });
      try {
        rmdirSync(dirname(transcript)); // only while empty
      } catch {
        // Another session's transcript is there: keep it.
      }
    }
    await rm(join(configDir, "session-env", sessionId), { recursive: true, force: true });
  }

  attachCommand(sessionId: string, cwd: string): string {
    if (!isPlainId(sessionId)) throw new Error(`not a session id: ${sessionId}`);
    return `cd ${shellQuote(cwd)} && claude --resume ${sessionId}`;
  }

  /** The isolation context for one run: the defaults, read now, under the constructor's `iso`. */
  private context(): IsolationContext {
    const env = this.iso.env ?? process.env;
    return {
      ...isolationContext(env, this.cfg.extraProtectedPaths),
      // Detected lazily and once: a runtime that only discards (the hook's) never scans PATH.
      sandbox: () => {
        this.sandboxStatus ??= detectSandbox(env);
        return this.sandboxStatus;
      },
      ...this.iso,
    };
  }

  private head(model: string | undefined): string[] {
    return ["-p", "--output-format", "json", "--model", model ?? this.cfg.model];
  }

  /** The parts of a fork, resume or start turn that do not depend on how it picks its session. */
  private turn(
    o: Omit<RunOptions, "sessionId">,
    claudeMd: boolean,
  ): Omit<Turn, "head" | "sessionId"> {
    return {
      spec: {
        cwd: o.cwd,
        tools: o.tools,
        rules: o.rules ?? [],
        projectHooks: o.projectHooks ?? false,
        claudeMd,
      },
      prompt: o.prompt,
      jsonSchema: o.jsonSchema,
      timeoutMs: o.timeoutMs,
      signal: o.signal,
    };
  }

  /**
   * Prepares the isolated run, runs the child and, however it ended, cleans up after it: the run
   * dir, and any sandbox placeholders it left, which the result lists as warnings. Until a caller
   * shows warnings to the user, each also goes to stderr. A run that cannot be prepared, or whose
   * signal is already aborted, spawns nothing and resolves as an error rather than rejecting.
   */
  private async run(
    t: Turn,
    ctx: IsolationContext = this.context(),
    started = performance.now(),
  ): Promise<RunResult> {
    if (t.signal?.aborted) return failure("aborted", "aborted", t.sessionId, started);
    let prepared: IsolatedRun;
    try {
      prepared = prepareRun(t.spec, ctx);
    } catch (error) {
      const message = errorText(error);
      const kind = message.startsWith("sandbox unavailable") ? "sandbox-unavailable" : "failed";
      return failure(message, kind, t.sessionId, started);
    }
    let result: RunResult;
    let warnings: string[];
    try {
      const args = [
        ...t.head,
        ...prepared.args,
        ...(t.jsonSchema ? ["--json-schema", JSON.stringify(t.jsonSchema)] : []),
        ...this.extraArgs,
      ];
      const exit = await runProcess(this.spawnFn, this.cfg.claudeBin, args, {
        cwd: t.spec.cwd,
        env: prepared.env,
        prompt: t.prompt,
        timeoutMs: t.timeoutMs ?? this.cfg.timeoutMs,
        signal: t.signal,
      });
      result = toResult(exit, t.sessionId, elapsed(started));
    } finally {
      warnings = prepared.cleanup();
      for (const warning of warnings) process.stderr.write(`sibyl: ${warning}\n`);
    }
    return { ...result, warnings };
  }
}

/**
 * `kept`: the allowlisted flags in `cfg.extraArgs`, each with its value (`--flag value` or
 * `--flag=value`); everything else is dropped, a dropped flag's value too. A flag that needs a
 * value is dropped when none follows, so it never takes another flag as its value. `dropped`:
 * the name of each dropped flag, once, without its value; a dropped value is never named.
 */
function allowedExtraArgs(args: string[]): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped = new Set<string>();
  const drop = (name: string) => {
    if (name.startsWith("-")) dropped.add(name);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const takes = EXTRA_FLAGS.get(name);
    if (takes === undefined) {
      drop(name);
      continue;
    }
    if (eq !== -1) {
      if (takes !== "none") kept.push(arg);
      else drop(name);
      continue;
    }
    const next = args[i + 1];
    const value = next !== undefined && !next.startsWith("-") ? next : undefined;
    if (takes === "required" && value === undefined) {
      drop(name);
      continue;
    }
    kept.push(arg);
    if (takes !== "none" && value !== undefined) {
      kept.push(value);
      i++;
    }
  }
  return { kept, dropped: [...dropped] };
}

/** `--model, --fallback-model, … and --debug`. */
function allowedFlagList(): string {
  const flags = [...EXTRA_FLAGS.keys()];
  return `${flags.slice(0, -1).join(", ")} and ${flags.at(-1)}`;
}

/**
 * Spawns `command` as the leader of a new process group, writes the prompt to its stdin, and
 * collects its output until it closes. On the timeout or an abort of `signal` the whole group
 * gets SIGTERM, then SIGKILL if it has not closed `KILL_GRACE_MS` later.
 */
function runProcess(
  spawnFn: SpawnFn,
  command: string,
  args: string[],
  run: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    prompt: string;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<Exit> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnFn(command, args, { cwd: run.cwd, env: run.env, detached: true });
    } catch (error) {
      resolve({ kind: "failed", message: errorText(error) });
      return;
    }
    const group = child.pid;
    if (group !== undefined) liveGroups.add(group);
    let stdout = "";
    let stderr = "";
    /** Set once Sibyl starts killing the child: how the run ended, whatever the child says. */
    let killed: Exit | undefined;
    let grace: NodeJS.Timeout | undefined;
    let done = false;
    // Only the first finish counts, so a late `close` after a kill or `error` is ignored.
    const finish = (exit: Exit) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      run.signal?.removeEventListener("abort", onAbort);
      // Whatever ended the run, nothing it started outlives it: a grandchild that ignored
      // SIGTERM, or one the child left behind on a normal exit, goes with the group.
      killGroup(child);
      if (group !== undefined) liveGroups.delete(group);
      resolve(exit);
    };
    const kill = (exit: Exit) => {
      if (killed || done) return;
      killed = exit;
      signalGroup(child, "SIGTERM");
      grace = setTimeout(() => {
        signalGroup(child, "SIGKILL");
        finish(exit);
      }, KILL_GRACE_MS);
    };
    const timer = setTimeout(
      () =>
        kill({ kind: "killed", reason: "timeout", message: `timed out after ${run.timeoutMs} ms` }),
      run.timeoutMs,
    );
    const onAbort = () => kill({ kind: "killed", reason: "aborted", message: "aborted" });
    run.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_KEEP);
    });
    child.on("error", (error) => finish(killed ?? { kind: "failed", message: error.message }));
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) =>
      finish(killed ?? { kind: "closed", code, signal, stdout, stderr }),
    );
    // A child that exits before reading its prompt breaks the pipe; its exit status says why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(run.prompt);
  });
}

/** Sends `signal` to the child's whole process group, or to the child alone if it has none. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid === undefined) throw new Error("no pid");
    process.kill(-child.pid, signal);
  } catch {
    // Never started, already gone, or no group of its own.
    child.kill(signal);
  }
}

/** SIGKILLs what is left of the child's process group; nothing when it has none or it is gone. */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // ESRCH: the group is already empty.
  }
}

/** Maps a finished process to a RunResult. Fields come from the JSON result whenever it parsed. */
function toResult(exit: Exit, knownSessionId: string, durationMs: number): RunResult {
  const json = exit.kind === "closed" ? parseObject(exit.stdout) : undefined;
  const text = typeof json?.result === "string" ? json.result : "";
  const usage = asRecord(json?.usage);
  const tokens = (key: string) => {
    const value = usage?.[key];
    return typeof value === "number" ? value : 0;
  };
  let errorMessage: string | null = null;
  let errorKind: RunErrorKind | null = null;
  if (exit.kind === "failed") {
    errorMessage = exit.message;
    errorKind = "failed";
  } else if (exit.kind === "killed") {
    errorMessage = exit.message;
    errorKind = exit.reason;
  } else if (exit.code !== 0 || !json || json.is_error === true) {
    // On errors the CLI may print nothing on stderr and put the message in `result` instead.
    errorMessage =
      exit.stderr.trim().slice(-STDERR_TAIL) ||
      text.trim().slice(-STDERR_TAIL) ||
      `claude exited with ${exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`}`;
    errorKind = errorKindOf(json, text, exit.stderr);
  }
  return {
    sessionId: typeof json?.session_id === "string" ? json.session_id : knownSessionId,
    text,
    structured: json?.[STRUCTURED_OUTPUT_FIELD] ?? null,
    usage: {
      input: tokens("input_tokens"),
      cacheRead: tokens("cache_read_input_tokens"),
      cacheCreation: tokens("cache_creation_input_tokens"),
      output: tokens("output_tokens"),
    },
    isError: errorMessage !== null,
    errorMessage,
    errorKind,
    permissionDenials: denials(json?.permission_denials),
    durationMs,
    warnings: [],
  };
}

/**
 * Why a closed process's turn failed: a full context (S2 E10), no sandbox (S1 C10), no reply in
 * the schema, or other.
 */
function errorKindOf(
  json: Record<string, unknown> | undefined,
  text: string,
  stderr: string,
): RunErrorKind {
  const full = json?.is_error === true && text.trim() === "Prompt is too long";
  if (json?.terminal_reason === "blocking_limit" || full) return "context-full";
  if (stderr.includes(SANDBOX_MISSING) || text.includes(SANDBOX_MISSING)) {
    return "sandbox-unavailable";
  }
  if (json?.subtype === NO_STRUCTURED_OUTPUT) return "no-structured-output";
  return "failed";
}

/** `permission_denials[].{tool_name, tool_input}` as `{ tool, input }`. */
function denials(value: unknown): RunResult["permissionDenials"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const denial = asRecord(item);
    return typeof denial?.tool_name === "string"
      ? [{ tool: denial.tool_name, input: denial.tool_input }]
      : [];
  });
}

/** A run that never reached a child process. */
function failure(
  message: string,
  kind: RunErrorKind,
  sessionId: string,
  started: number,
): RunResult {
  return {
    sessionId,
    text: "",
    structured: null,
    usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
    isError: true,
    errorMessage: message,
    errorKind: kind,
    permissionDenials: [],
    durationMs: elapsed(started),
    warnings: [],
  };
}

function elapsed(started: number): number {
  return Math.round(performance.now() - started);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Wraps `value` in single quotes for a POSIX shell, escaping any quote inside it. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
