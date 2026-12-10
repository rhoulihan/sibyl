import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SPECIALISTS, type Specialist } from "../core/types";
import type { MeterTag } from "../harness/meter";
import { LIMITS, mcpConfigJson, QUESTION_RULES, QUESTION_TOOLS } from "../harness/runtimes";
import { questionPrompt, SMOKE_PROMPT } from "../prompts";
import { runnerGitDir } from "../run/layout";
import type { RunState } from "../run/state";
import { toolCalls } from "../run/transcripts";
import { removeWorkspace } from "../run/workspace";
import { pendingQuestions, recordAnswer } from "./answer";
import {
  attempt,
  attemptOf,
  clearTransient,
  copyTranscript,
  excerpt,
  freshWorkspace,
  PausedError,
  pauseFromLog,
  pauseReason,
  releaseOpen,
  type SessionOutcome,
  type StepContext,
  stopReason,
  systemicFailure,
  transcriptOf,
  withCleanup,
} from "./context";
import { windowName } from "./register";

// Arm A: a coordinator session in a fresh copy of the fixture, with Sibyl's tools served by the
// bench MCP server (whose incarnations are metered under the coordinator's answer tag), and no KB,
// handoff or transcript on disk.

/**
 * The specialists whose windows the coordinator opened (`mcp__sibyl__open` calls, by window name
 * or id), in first-open order, each once. Only an open that succeeded counts (m3): one that came
 * back as an error, or never came back, opened nothing. Names no window of the run has are dropped.
 */
export function openedSpecialists(transcript: string, windows: RunState["windows"]): Specialist[] {
  const owner = new Map<string, Specialist>();
  for (const s of SPECIALISTS) {
    const window = windows[s];
    if (window) {
      owner.set(window.name, s);
      owner.set(window.id, s);
    }
  }
  const opened: Specialist[] = [];
  for (const { input, result, isError } of toolCalls(transcript, "mcp__sibyl__open")) {
    if (isError || result === null) continue;
    const s = typeof input.window === "string" ? owner.get(input.window) : undefined;
    if (s && !opened.includes(s)) opened.push(s);
  }
  return opened;
}

/** A coordinator's session (`SessionOutcome`), the windows it opened, the copies it left. */
export type CoordinatorRun = SessionOutcome & { opened: Specialist[]; leftovers: number };

/**
 * One arm A coordinator (`role` `coordinator` for a question, `task-A` for a task) in `ws`, which
 * the caller made with the fixture only. Copies a killed run left open are released first. It
 * writes the MCP config `config` (`mcpConfigJson` with this unit's `tag`), starts the session with
 * `prompt`, then, in this order:
 * 1. the windows it opened, from its transcript;
 * 2. every incarnation still open released, their forks discarded: the `leftovers`;
 * 3. a pause (`PausedError`) when its result, or any usage entry of this attempt (the MCP server
 *    meters its incarnations there), says so, or at the breaker's third systemic failure (the
 *    unit's record goes to `recordsTo`). When the runner itself timed the coordinator out or
 *    aborted it, its server's calls cut off with it used nothing: no pause for that (R1);
 * 4. why it stopped (`stopReason`), and its transcript copied to `transcriptTo`.
 * Its duration is the session's alone, as for arms B, C and D. However it ends, open incarnations
 * are released, the session discarded and the config removed.
 */
export async function runCoordinator(
  ctx: StepContext,
  o: {
    role: "coordinator" | "task-A";
    ws: string;
    tag: MeterTag;
    config: string;
    prompt: string;
    tools: string[];
    rules: string[];
    transcriptTo: string;
    /** Where the unit's record goes, for the breaker; none for the smoke check. */
    recordsTo?: string;
  },
): Promise<CoordinatorRun> {
  const l = ctx.layout;
  const stale = await releaseOpen(ctx);
  if (stale > 0) ctx.log(`released ${stale} copies a killed run left open`);
  const sessionId = randomUUID();
  writeFileSync(o.config, `${JSON.stringify(mcpConfigJson(l, o.tag), null, 2)}\n`, {
    mode: 0o600,
  });
  const rt = ctx.rt.forRole(o.role, o.ws, { mcpConfig: o.config, tag: o.tag });
  return withCleanup(
    ctx.log,
    async () => {
      const started = performance.now();
      const result = await rt.withTag(o.tag, () =>
        rt.start({
          cwd: o.ws,
          prompt: o.prompt,
          tools: o.tools,
          rules: o.rules,
          claudeMd: false,
          newSessionId: sessionId,
        }),
      );
      const durationMs = Math.round(performance.now() - started);
      const transcript = transcriptOf(sessionId);
      const opened = transcript ? openedSpecialists(transcript, ctx.state.windows) : [];
      const leftovers = await releaseOpen(ctx);
      if (leftovers > 0) ctx.log(`${o.tag.id}: released ${leftovers} copies the coordinator left`);
      const why = pauseReason(result);
      if (why) throw new PausedError(why);
      const runnerAborted = result.errorKind === "timeout" || result.errorKind === "aborted";
      pauseFromLog(l, o.tag, { runnerAborted });
      ctx.breaker.note(
        systemicFailure(result),
        o.recordsTo ? { file: o.recordsTo, attempt: attemptOf(o.tag) } : undefined,
      );
      const reason = stopReason(result, transcript, o.prompt, LIMITS[o.role].maxTurns);
      copyTranscript(sessionId, o.transcriptTo);
      return { result, durationMs, ...(reason ? { reason } : {}), opened, leftovers };
    },
    () => releaseOpen(ctx),
    () => rt.discard(sessionId),
    () => rmSync(o.config, { force: true }),
  );
}

/**
 * Arm A: each pending question to a fresh coordinator in a fresh workspace holding only the
 * fixture (`ws/q/A/r<rep>/<qid>`), with its MCP config in `coord/r<rep>-<qid>.mcp.json`. The
 * answer records which windows it opened and how many copies it left open; a pause records
 * nothing. The workspace is removed however the question ends.
 */
export async function answerA(ctx: StepContext, rep: number): Promise<void> {
  const l = ctx.layout;
  clearTransient(l, "q", "A");
  for (const q of pendingQuestions(ctx, "A", rep)) {
    const ws = l.ws.question("A", rep, q.id);
    const tag = attempt({ phase: "answer", arm: "A", rep, id: q.id });
    await withCleanup(
      ctx.log,
      async () => {
        freshWorkspace(l, ws, { fixture: join(ctx.corpus.dir, "fixture") });
        const { result, durationMs, reason, opened, leftovers } = await runCoordinator(ctx, {
          role: "coordinator",
          ws,
          tag,
          config: join(l.coord, `r${rep}-${q.id}.mcp.json`),
          prompt: questionPrompt("A", ctx.scope.team, q.question),
          tools: QUESTION_TOOLS,
          rules: QUESTION_RULES,
          transcriptTo: join(l.dirs.transcripts, "A", `r${rep}`, `${q.id}.jsonl`),
          recordsTo: l.files.answers,
        });
        recordAnswer(ctx, {
          arm: "A",
          rep,
          qid: q.id,
          candidate: result.isError ? null : result.text,
          error: result.errorMessage,
          errorKind: result.errorKind,
          durationMs,
          attempt: attemptOf(tag),
          ...(reason ? { reason } : {}),
          opened,
          leftovers,
        });
      },
      () => removeWorkspace(ws, runnerGitDir(l, ws)),
    );
  }
}

/**
 * Arm A's smoke check: one coordinator, in a fresh fixture copy, asked to list the windows. It
 * passes when its reply names every scope window; otherwise it throws
 * `arm A smoke failed: the coordinator could not reach the sibyl tools: <reply excerpt>`.
 */
export async function smokeCoordinator(ctx: StepContext): Promise<void> {
  const l = ctx.layout;
  const ws = l.ws.question("A", 1, "smoke");
  const tag = attempt({ phase: "smoke", arm: "A", id: "smoke" });
  const { result } = await withCleanup(
    ctx.log,
    async () => {
      freshWorkspace(l, ws, { fixture: join(ctx.corpus.dir, "fixture") });
      return runCoordinator(ctx, {
        role: "coordinator",
        ws,
        tag,
        config: join(l.coord, "smoke.mcp.json"),
        prompt: SMOKE_PROMPT,
        tools: QUESTION_TOOLS,
        rules: QUESTION_RULES,
        transcriptTo: join(l.dirs.transcripts, "A", "smoke.jsonl"),
      });
    },
    () => removeWorkspace(ws, runnerGitDir(l, ws)),
  );
  const missing = ctx.scope.specialists.map(windowName).filter((n) => !result.text.includes(n));
  if (result.isError || missing.length > 0) {
    const reply = result.isError ? result.errorMessage : result.text;
    throw new Error(
      `arm A smoke failed: the coordinator could not reach the sibyl tools: ${excerpt(reply, 300)}`,
    );
  }
}
