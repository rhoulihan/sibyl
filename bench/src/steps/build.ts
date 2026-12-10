import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "../../../src/runtime/types";
import { analyzeTranscript } from "../../../src/transcript/transcript";
import { SPECIALISTS, type Specialist } from "../core/types";
import type { MeteredRuntime, MeterTag } from "../harness/meter";
import { LIMITS, TASK_RULES, TASK_TOOLS } from "../harness/runtimes";
import { runnerGitDir } from "../run/layout";
import type { Scope } from "../run/scope";
import type { RunState } from "../run/state";
import { compactionCount, kbCoverage } from "../run/transcripts";
import { commitWorkspace, removeGitEntries, restoreAccess } from "../run/workspace";
import { catchUpPrompt, READING_GROUPS } from "../scripts";
import {
  copyTranscript,
  excerpt,
  freshWorkspace,
  PausedError,
  runTurn,
  type StepContext,
  stopReason,
  transcriptOf,
} from "./context";

// The build step: each specialist works through its 25-prompt script in its own workspace, then
// the generalist works through prompts 0..23 of every script in scope, one after another, in one
// compacting session (arm B's lineage). Every turn is saved as it completes, so a rerun resumes at
// the first turn not done.

/** The index of the first prompt after the reading prompts: the catch-up goes before it. */
const AFTER_READING = 1 + READING_GROUPS;

/** The generalist runs every prompt of a script but the handoff. */
const GENERALIST_PROMPTS = 24;

/** The largest compaction window arm B gets in a full run (ruling P19). */
const FULL_WINDOW_SHARE = 0.8;

/**
 * Arm B's `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. The pilot's is the scope's (ruling Q1). The full
 * run's is 0.8 × the specialists' context sizes summed, at most the scope's 1,000,000 (ruling
 * P19), so B must compact; throws until every specialist in scope is built.
 */
export function bCompactWindow(scope: Scope, state: RunState): number {
  if (scope.mode === "pilot") return scope.autoCompactWindow;
  const sizes = scope.specialists.map((s) => state.specialists[s]?.contextTokens);
  if (sizes.some((n) => n === undefined)) {
    throw new Error("arm B's window: the specialists must be built first");
  }
  const sum = sizes.reduce((a: number, n) => a + (n ?? 0), 0);
  return Math.min(scope.autoCompactWindow, Math.floor(FULL_WINDOW_SHARE * sum));
}

/**
 * Who is building, for messages, the session it runs in, its turn limit, and where a turn that
 * stopped at its turn cap is noted.
 */
type Builder = {
  who: string;
  sessionId: string;
  cwd: string;
  rt: MeteredRuntime;
  maxTurns: number | null;
  stopped: () => string[];
};

/**
 * One build turn: `start` for a session's first prompt (unless an interrupted try already left
 * its transcript: then the prompt is re-sent with `resume`), `resume` after. Only a turn cap
 * stands (F2): the turn counts as done and is noted in `stopped`. Any other failure (a systemic
 * one, a failure after real work, a timeout, a full context) is sent once more; a second failure
 * pauses the run (`PausedError`, exit 3), so the state keeps the turn as not done and a rerun
 * sends it again.
 */
async function turn(
  ctx: StepContext,
  b: Builder,
  o: { prompt: string; first: boolean; tag: MeterTag; label: string },
): Promise<RunResult> {
  const send = () => {
    const tools = { tools: TASK_TOOLS, rules: TASK_RULES };
    if (o.first && !transcriptOf(b.sessionId)) {
      return b.rt.start({
        cwd: b.cwd,
        prompt: o.prompt,
        ...tools,
        claudeMd: false,
        newSessionId: b.sessionId,
      });
    }
    return b.rt.resume({ sessionId: b.sessionId, cwd: b.cwd, prompt: o.prompt, ...tools });
  };
  const turnCap = (r: RunResult) =>
    stopReason(r, transcriptOf(b.sessionId), o.prompt, b.maxTurns) === "turn cap";
  const failure = (r: RunResult) => `${r.errorKind}: ${excerpt(r.errorMessage, 100)}`;
  let result = await runTurn(b.rt, o.tag, send, ctx.breaker);
  if (result.isError && !turnCap(result)) {
    ctx.log(`${b.who}: ${o.label} failed (${failure(result)}); sending it once more`);
    result = await runTurn(b.rt, o.tag, send, ctx.breaker);
    if (result.isError && !turnCap(result)) {
      throw new PausedError(
        `${b.who}: ${o.label} failed twice (${failure(result)}); the turn is not done`,
      );
    }
  }
  if (result.isError) {
    ctx.log(`${b.who}: ${o.label} stopped at its turn cap; the turn stands`);
    b.stopped().push(`${o.label}: turn cap`);
    return result;
  }
  if (result.sessionId && result.sessionId !== b.sessionId) {
    throw new Error(`${b.who}: the session id changed from ${b.sessionId} to ${result.sessionId}`);
  }
  return result;
}

/** The session's transcript; throws when there is none. */
function transcript(b: Builder): string {
  const path = transcriptOf(b.sessionId);
  if (!path) throw new Error(`${b.who}: no transcript for session ${b.sessionId}`);
  return path;
}

/** The KB files of `s` the session has not read in full. */
function unread(ctx: StepContext, b: Builder, s: Specialist): string[] {
  return kbCoverage(transcript(b), b.cwd, ctx.corpus.kbFiles[s]).unread;
}

/** Removes the `.git` entries a model left in a workspace that later runs read (P20 hygiene). */
function dropModelGit(ctx: StepContext, ws: string): void {
  restoreAccess(ws);
  for (const path of removeGitEntries(ws)) ctx.log(`removed a .git the model left: ${path}`);
}

/**
 * The text of `ws/HANDOFF.md`, and why it cannot be used, if it cannot: it is missing, is not a
 * regular file (a link is never followed: it could point anywhere the runner can read), is a hard
 * link, or holds no words. The text is "" unless it is a regular file.
 */
function readHandoff(
  ctx: StepContext,
  ws: string,
  s: Specialist,
): { text: string; problem?: string } {
  const path = join(ws, "HANDOFF.md");
  const fail = (problem: string, text = "") => {
    ctx.log(`${s}: HANDOFF.md ${problem}; its handoff is empty`);
    return { text, problem };
  };
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return fail("is missing");
  }
  if (!st.isFile()) return fail("is not a regular file");
  if (st.nlink > 1) return fail("is a hard link");
  const text = readFileSync(path, "utf8");
  return words(text) === 0 ? fail("is empty", text) : { text };
}

const words = (text: string) => text.split(/\s+/).filter((w) => w !== "").length;

/**
 * A build no verdict can rest on (F3): a specialist's KB coverage below 1 after the catch-up, its
 * HANDOFF.md missing, empty or a link, or the generalist's KB coverage below 1. It stops the run
 * (exit 1) with the results kept; a rerun stops again, since the build is done.
 */
export class BuildInvalidError extends Error {
  constructor(
    readonly problems: string[],
    results: string,
  ) {
    super(
      `build invalid: ${problems.join("; ")}. No verdict can rest on this build: the results are kept in ${results}; find the cause, then start a new run (another --run-id)`,
    );
    this.name = "BuildInvalidError";
  }
}

const ratio = (n: number) => n.toFixed(2);

/** Throws `BuildInvalidError` unless specialist `s` was built with full KB coverage and a usable handoff. */
export function checkSpecialistBuild(ctx: StepContext, s: Specialist): void {
  const st = ctx.state.specialists[s];
  if (st?.handoffWords === undefined) return;
  const problems: string[] = [];
  if (st.coverage === undefined || st.coverage < 1) {
    problems.push(
      `${s}: KB coverage ${st.coverage === undefined ? "not recorded" : ratio(st.coverage)}`,
    );
  }
  if (st.handoffProblem !== undefined || st.handoffWords === 0) {
    problems.push(`${s}: HANDOFF.md ${st.handoffProblem ?? "is empty"}`);
  }
  if (problems.length > 0) throw new BuildInvalidError(problems, ctx.layout.results);
}

/** Throws `BuildInvalidError` unless the generalist, once collected, read every scope KB file in full. */
export function checkGeneralistBuild(ctx: StepContext): void {
  const g = ctx.state.generalist;
  if (g.compactions === undefined) return;
  if (g.coverage === undefined || g.coverage < 1) {
    const value = g.coverage === undefined ? "not recorded" : ratio(g.coverage);
    throw new BuildInvalidError([`generalist: KB coverage ${value}`], ctx.layout.results);
  }
}

/**
 * Builds every specialist in scope, one after another, in scope order: its workspace (the fixture
 * and its own KB under `kb/`), its 25 prompts (the session id saved before the first), the
 * catch-up prompt once if the reading left KB files unread, then the handoff (and why it cannot be
 * used, if it cannot), transcript, context size and coverage collected. A specialist already
 * collected is skipped. `after` runs for each specialist once it is collected, built now or
 * before: the build step's validity check (F3), so a bad build stops before the next one.
 */
export async function buildSpecialists(
  ctx: StepContext,
  after: (s: Specialist) => void = () => {},
): Promise<void> {
  for (const s of ctx.scope.specialists) {
    await buildSpecialist(ctx, s);
    after(s);
  }
}

async function buildSpecialist(ctx: StepContext, s: Specialist): Promise<void> {
  const l = ctx.layout;
  const prompts = ctx.corpus.scripts[s];
  const ws = l.ws.specialist(s);
  let st = ctx.state.specialists[s];
  if (st?.handoffWords !== undefined) return;
  if (!st) {
    freshWorkspace(l, ws, {
      fixture: join(ctx.corpus.dir, "fixture"),
      kb: { from: join(ctx.corpus.dir, "kb"), specialists: [s], under: "kb" },
    });
    st = { sessionId: randomUUID(), done: 0, catchUp: false };
    ctx.state.specialists[s] = st;
    ctx.saveState();
  }
  const entry = st;
  const b: Builder = {
    who: `${s} specialist`,
    sessionId: st.sessionId,
    cwd: ws,
    rt: ctx.rt.forRole("specialist", ws),
    maxTurns: LIMITS.specialist.maxTurns,
    stopped: () => {
      entry.stopped ??= [];
      return entry.stopped;
    },
  };
  const tag = (role: string): MeterTag => ({ phase: "build", id: s, role });
  while (st.done < prompts.length) {
    const i = st.done;
    if (i === AFTER_READING && !st.catchUp) {
      const missed = unread(ctx, b, s);
      if (missed.length > 0) {
        ctx.log(`${s}: ${missed.length} KB files unread after the reading prompts; catching up`);
        await turn(ctx, b, {
          prompt: catchUpPrompt(missed),
          first: false,
          tag: tag("specialist"),
          label: "the catch-up prompt",
        });
        st.catchUp = true;
        ctx.saveState();
      }
    }
    const last = i === prompts.length - 1;
    await turn(ctx, b, {
      prompt: prompts[i],
      first: i === 0,
      tag: tag(last ? "handoff" : "specialist"),
      label: `prompt ${i}`,
    });
    st.done = i + 1;
    ctx.saveState();
  }

  const path = transcript(b);
  dropModelGit(ctx, ws);
  const handoff = readHandoff(ctx, ws, s);
  writeFileSync(join(l.dirs.handoffs, `${s}.md`), handoff.problem ? "" : handoff.text, {
    mode: 0o600,
  });
  copyTranscript(st.sessionId, join(l.dirs.transcripts, "specialists", `${s}.jsonl`));
  st.contextTokens = analyzeTranscript(path).contextTokens;
  st.coverage = kbCoverage(path, ws, ctx.corpus.kbFiles[s]).ratio;
  st.handoffWords = handoff.problem ? 0 : words(handoff.text);
  if (handoff.problem) st.handoffProblem = handoff.problem;
  ctx.saveState();
}

/**
 * Builds the generalist (arm B's lineage) in `ws/generalist`, holding the fixture and every scope
 * KB under `kb/`: prompts 0..23 of each scope script, in `SPECIALISTS` order, in one session that
 * compacts at arm B's window (`bCompactWindow`, saved in the state), with the catch-up rule per
 * script. Afterwards it records the compactions (none makes arm B invalid: ruling P13, Review
 * Focus 5) and the context size, copies the transcript, and snapshots the workspace (arm B resets
 * to it). Done once.
 */
export async function buildGeneralist(ctx: StepContext): Promise<void> {
  const l = ctx.layout;
  const g = ctx.state.generalist;
  if (g.compactions !== undefined) return;
  const specialists = SPECIALISTS.filter((s) => ctx.scope.specialists.includes(s));
  const ws = l.ws.generalist;
  if (g.window === undefined) {
    g.window = bCompactWindow(ctx.scope, ctx.state);
    ctx.saveState();
  }
  if (g.sessionId === null) {
    freshWorkspace(l, ws, {
      fixture: join(ctx.corpus.dir, "fixture"),
      kb: { from: join(ctx.corpus.dir, "kb"), specialists, under: "kb" },
    });
    g.sessionId = randomUUID();
    g.done = 0;
    g.catchUps = [];
    ctx.saveState();
  }
  const b: Builder = {
    who: "generalist",
    sessionId: g.sessionId,
    cwd: ws,
    rt: ctx.rt.forRole("generalist", ws, { compactWindow: g.window }),
    maxTurns: LIMITS.generalist.maxTurns,
    stopped: () => {
      g.stopped ??= [];
      return g.stopped;
    },
  };
  const tag: MeterTag = { phase: "build", id: "generalist", role: "generalist" };
  const total = specialists.length * GENERALIST_PROMPTS;
  while (g.done < total) {
    const s = specialists[Math.floor(g.done / GENERALIST_PROMPTS)];
    const i = g.done % GENERALIST_PROMPTS;
    if (i === AFTER_READING && !g.catchUps.includes(s)) {
      const missed = unread(ctx, b, s);
      if (missed.length > 0) {
        ctx.log(`generalist: ${missed.length} ${s} KB files unread; catching up`);
        await turn(ctx, b, {
          prompt: catchUpPrompt(missed),
          first: false,
          tag,
          label: `the ${s} catch-up prompt`,
        });
        g.catchUps.push(s);
        ctx.saveState();
      }
    }
    await turn(ctx, b, {
      prompt: ctx.corpus.scripts[s][i],
      first: g.done === 0,
      tag,
      label: `${s} prompt ${i}`,
    });
    g.done += 1;
    ctx.saveState();
  }

  const path = transcript(b);
  dropModelGit(ctx, ws);
  // Arm B's questions and tasks reset the workspace to this snapshot: each fork starts from what
  // the generalist left, and sees nothing an earlier fork wrote.
  commitWorkspace(ws, runnerGitDir(l, ws), "generalist");
  copyTranscript(g.sessionId, join(l.dirs.transcripts, "generalist.jsonl"));
  g.contextTokens = analyzeTranscript(path).contextTokens;
  g.coverage = kbCoverage(
    path,
    ws,
    specialists.flatMap((s) => ctx.corpus.kbFiles[s]),
  ).ratio;
  const compactions = compactionCount(path);
  if (compactions === 0) {
    g.invalid = "no compaction";
    ctx.log("generalist: its transcript shows no compaction, so arm B is invalid");
  }
  g.compactions = compactions;
  ctx.saveState();
}
