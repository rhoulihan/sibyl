import { join } from "node:path";
import { Broker } from "../../../src/broker/broker";
import type {
  IncarnationRuntime,
  JudgeOptions,
  RunErrorKind,
  RunOptions,
  RunResult,
  StartOptions,
} from "../../../src/runtime/types";
import { type Arm, type Question, SPECIALISTS, type Specialist } from "../core/types";
import { isUsageLimit, type MeteredRuntime, type MeterTag } from "../harness/meter";
import { incarnationConfig, LIMITS, QUESTION_RULES, QUESTION_TOOLS } from "../harness/runtimes";
import { a0Relay, questionPrompt } from "../prompts";
import { runnerGitDir } from "../run/layout";
import { type AnswerRecord, appendJsonl, type RunState, readJsonl } from "../run/state";
import { removeWorkspace, resetWorkspace, type WorkspaceSpec } from "../run/workspace";
import {
  ArmInvalidError,
  attempt,
  attemptOf,
  clearTransient,
  freshWorkspace,
  message,
  oneSession,
  PausedError,
  pauseFromLog,
  releaseOpen,
  type StepContext,
  stopReason,
  systemicFailure,
  withCleanup,
} from "./context";
import { windowName } from "./register";

// The answer step's shared recording, and the arms that answer through windows or prompts: A0
// asks the windows straight through a broker. Every question is answered in a fresh session or
// fork that sees no other question.

/** The longest candidate kept: Sibyl's own answer cap. */
export const MAX_CANDIDATE_CHARS = 8000;

/**
 * Every arm's limit per answer (ruling P19): the coordinator's 30 minutes, which arms B, C and D
 * also get per turn; A0's answers are held to it across all their turns (`AnswerBudget`).
 */
export const ANSWER_LIMIT_MS = LIMITS.coordinator.timeoutMs;

/** The broker owner of every A0 incarnation. */
const A0_OWNER = "bench-a0";

const key = (arm: Arm, rep: number, qid: string) => `${arm}/${rep}/${qid}`;

/** The scope's questions arm `arm` has not answered in rep `rep`, in `questions.json` order. */
export function pendingQuestions(ctx: StepContext, arm: Arm, rep: number): Question[] {
  const done = new Set(
    readJsonl<AnswerRecord>(ctx.layout.files.answers).map((r) => key(r.arm, r.rep, r.qid)),
  );
  return ctx.scope.questions.filter((q) => !done.has(key(arm, rep, q.id)));
}

/** Appends one answer to `answers.jsonl`, its candidate cut to `MAX_CANDIDATE_CHARS`. */
export function recordAnswer(ctx: StepContext, rec: AnswerRecord): void {
  const candidate = rec.candidate === null ? null : rec.candidate.slice(0, MAX_CANDIDATE_CHARS);
  appendJsonl(ctx.layout.files.answers, { ...rec, candidate });
}

/**
 * One answer's time budget around a runtime: each fork, resume or start gets the time left as its
 * timeout, at most `perTurnMs`; once none is left the turn fails as a timeout without running. It
 * remembers the last turn that failed, which a broker's thrown error loses.
 */
export class AnswerBudget implements IncarnationRuntime {
  lastFailure: RunResult | null = null;

  get lastErrorKind(): RunErrorKind | null {
    return this.lastFailure?.errorKind ?? null;
  }

  constructor(
    private readonly inner: IncarnationRuntime,
    private readonly deadline: number,
    private readonly perTurnMs: number,
  ) {}

  fork(o: RunOptions): Promise<RunResult> {
    return this.within(o, (x) => this.inner.fork(x));
  }

  resume(o: RunOptions): Promise<RunResult> {
    return this.within(o, (x) => this.inner.resume(x));
  }

  start(o: StartOptions): Promise<RunResult> {
    return this.within(o, (x) => this.inner.start(x));
  }

  judge(o: JudgeOptions): Promise<RunResult> {
    return this.inner.judge(o);
  }

  discard(sessionId: string): Promise<void> {
    return this.inner.discard(sessionId);
  }

  attachCommand(sessionId: string, cwd: string): string {
    return this.inner.attachCommand(sessionId, cwd);
  }

  private async within<O extends { timeoutMs?: number }>(
    o: O,
    call: (o: O) => Promise<RunResult>,
  ): Promise<RunResult> {
    const left = this.deadline - Date.now();
    const result =
      left <= 0
        ? spent()
        : await call({ ...o, timeoutMs: Math.min(left, o.timeoutMs ?? this.perTurnMs) });
    if (result.isError) this.lastFailure = result;
    return result;
  }
}

/** The result of a turn the budget did not run. */
function spent(): RunResult {
  return {
    sessionId: "",
    text: "",
    structured: null,
    usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
    isError: true,
    errorMessage: `the per-answer limit of ${ANSWER_LIMIT_MS / 60_000} minutes was reached`,
    errorKind: "timeout",
    permissionDenials: [],
    durationMs: 0,
    warnings: [],
  };
}

/**
 * Arm A0: each pending question goes straight to the right window through a broker on the
 * incarnation role's runtime (owner `bench-a0`): K, T and R open the specialist's window, ask the
 * question and release it; X asks the first specialist, then the second with the first answer
 * relayed (`a0Relay`), and the second answer is the candidate. Every turn of one answer shares the
 * 30-minute budget (P19). A failed open or ask is recorded with no candidate; a usage limit, a
 * call that used no tokens, or the third failure in a row pauses (`PausedError`) and records
 * nothing. Every copy opened is released, and its fork discarded, however the question ends.
 */
export async function answerA0(ctx: StepContext, rep: number): Promise<void> {
  const l = ctx.layout;
  const config = incarnationConfig(l);
  for (const q of pendingQuestions(ctx, "A0", rep)) {
    const tag = attempt({ phase: "answer", arm: "A0", rep, id: q.id });
    const metered = ctx.rt.forRole("incarnation", join(l.root, "ws", "specialists"), { tag });
    const budget = new AnswerBudget(
      metered,
      Date.now() + ANSWER_LIMIT_MS,
      LIMITS.incarnation.timeoutMs,
    );
    await releaseOpen(ctx);
    const broker = new Broker({
      store: ctx.store,
      runtime: budget,
      config,
      home: l.sibylHome,
      ownerSessionId: () => A0_OWNER,
    });
    const handles: string[] = [];
    const ask = async (s: Specialist, question: string) => {
      const { handle } = await broker.open(windowName(s));
      handles.push(handle);
      return (await broker.ask(handle, question)).answer;
    };
    /** Releases every copy this question opened, each one whatever the others did. */
    const releaseAll = async () => {
      const errors: unknown[] = [];
      for (const handle of handles) {
        try {
          await broker.release(handle);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw errors[0];
    };
    await withCleanup(
      ctx.log,
      async () => {
        let candidate: string | null = null;
        let error: string | null = null;
        const started = performance.now();
        try {
          candidate = await metered.withTag(tag, async () => {
            if (q.type !== "X") return ask(q.specialists[0], q.question);
            const [s1, s2] = q.specialists;
            const first = await ask(s1, q.question);
            return ask(s2, a0Relay(s1, first, q.question));
          });
        } catch (e) {
          if (isUsageLimit(message(e))) throw new PausedError(message(e));
          // Anything but a failed turn is a broken run (an unknown window, say), not an answer.
          if (!/^(open|ask) failed: /.test(message(e))) throw e;
          error = message(e);
        }
        const durationMs = Math.round(performance.now() - started);
        pauseFromLog(l, tag);
        const failure = error === null ? null : budget.lastFailure;
        ctx.breaker.note(failure !== null && systemicFailure(failure), {
          file: l.files.answers,
          attempt: attemptOf(tag),
        });
        const reason = failure ? stopReason(failure, undefined, "", null) : undefined;
        recordAnswer(ctx, {
          arm: "A0",
          rep,
          qid: q.id,
          candidate: error === null ? candidate : null,
          error,
          errorKind: error === null ? null : (failure?.errorKind ?? "failed"),
          durationMs,
          attempt: attemptOf(tag),
          ...(reason ? { reason } : {}),
        });
      },
      releaseAll,
    );
  }
}

/**
 * The generalist arm B forks: built, and valid. Throws `ArmInvalidError` ("arm B invalid: …")
 * when it never compacted (ruling P13, Review Focus 5), and an error when it is not built.
 */
export function validGeneralist(
  state: RunState,
): RunState["generalist"] & { sessionId: string; window: number } {
  const g = state.generalist;
  if (g.invalid) throw new ArmInvalidError("B", g.invalid);
  if (g.sessionId === null || g.compactions === undefined || g.window === undefined) {
    throw new Error("arm B: the generalist is not built");
  }
  return { ...g, sessionId: g.sessionId, window: g.window };
}

/**
 * What arm C or D finds beside the fixture, for questions and tasks alike: all four KBs under
 * `context/kb/`; for C the scope's handoffs, for D the scope's specialist transcripts rendered in
 * full. Never the corpus's answer key, other runs, or another arm's work.
 */
export function contextSpec(ctx: StepContext, arm: "C" | "D"): WorkspaceSpec {
  const { corpus, layout: l, scope } = ctx;
  return {
    fixture: join(corpus.dir, "fixture"),
    kb: { from: join(corpus.dir, "kb"), specialists: [...SPECIALISTS], under: "context/kb" },
    ...(arm === "C"
      ? { handoffs: { from: l.dirs.handoffs, specialists: scope.specialists } }
      : {
          transcripts: {
            from: join(l.dirs.transcripts, "specialists"),
            specialists: scope.specialists,
          },
        }),
  };
}

/**
 * One question in one fresh session (`oneSession`), its answer recorded with its attempt: an
 * error with no candidate, and why it stopped when that can be told. A pause records nothing.
 */
async function answerInSession(
  ctx: StepContext,
  q: Question,
  o: {
    arm: "B" | "C" | "D";
    rep: number;
    rt: MeteredRuntime;
    tag: MeterTag;
    prompt: string;
    run: (sessionId: string) => Promise<RunResult>;
  },
): Promise<void> {
  const l = ctx.layout;
  const { result, durationMs, reason } = await oneSession(ctx, {
    rt: o.rt,
    tag: o.tag,
    prompt: o.prompt,
    maxTurns: LIMITS[`answer-${o.arm}`].maxTurns,
    transcriptTo: join(l.dirs.transcripts, o.arm, `r${o.rep}`, `${q.id}.jsonl`),
    recordsTo: l.files.answers,
    run: o.run,
  });
  recordAnswer(ctx, {
    arm: o.arm,
    rep: o.rep,
    qid: q.id,
    candidate: result.isError ? null : result.text,
    error: result.errorMessage,
    errorKind: result.errorKind,
    durationMs,
    attempt: attemptOf(o.tag),
    ...(reason ? { reason } : {}),
  });
}

/**
 * Arm B: each pending question in a fresh fork of the generalist's final session, in its
 * workspace, compacting at B's window. The generalist session itself is never resumed, and each
 * fork is discarded. The workspace is reset to its snapshot before and after each question, so no
 * fork sees what an earlier one wrote. Throws `ArmInvalidError` when the generalist is invalid.
 */
export async function answerB(ctx: StepContext, rep: number): Promise<void> {
  const g = validGeneralist(ctx.state);
  const l = ctx.layout;
  const ws = l.ws.generalist;
  const gitDir = runnerGitDir(l, ws);
  for (const q of pendingQuestions(ctx, "B", rep)) {
    const tag = attempt({ phase: "answer", arm: "B", rep, id: q.id });
    const rt = ctx.rt.forRole("answer-B", ws, { tag, compactWindow: g.window });
    resetWorkspace(ws, gitDir);
    const prompt = questionPrompt("B", ctx.scope.team, q.question);
    await withCleanup(
      ctx.log,
      () =>
        answerInSession(ctx, q, {
          arm: "B",
          rep,
          rt,
          tag,
          prompt,
          run: (newSessionId) =>
            rt.fork({
              sessionId: g.sessionId,
              cwd: ws,
              prompt,
              tools: QUESTION_TOOLS,
              rules: QUESTION_RULES,
              newSessionId,
            }),
        }),
      () => resetWorkspace(ws, gitDir),
    );
  }
}

/** Arms C and D: each pending question in a fresh session, in a fresh workspace removed after. */
async function answerInWorkspace(ctx: StepContext, arm: "C" | "D", rep: number): Promise<void> {
  const l = ctx.layout;
  clearTransient(l, "q", arm);
  for (const q of pendingQuestions(ctx, arm, rep)) {
    const ws = l.ws.question(arm, rep, q.id);
    const tag = attempt({ phase: "answer", arm, rep, id: q.id });
    await withCleanup(
      ctx.log,
      async () => {
        freshWorkspace(l, ws, contextSpec(ctx, arm));
        const rt = ctx.rt.forRole(arm === "C" ? "answer-C" : "answer-D", ws, { tag });
        const prompt = questionPrompt(arm, ctx.scope.team, q.question);
        await answerInSession(ctx, q, {
          arm,
          rep,
          rt,
          tag,
          prompt,
          run: (newSessionId) =>
            rt.start({
              cwd: ws,
              prompt,
              tools: QUESTION_TOOLS,
              rules: QUESTION_RULES,
              claudeMd: false,
              newSessionId,
            }),
        });
      },
      () => removeWorkspace(ws, runnerGitDir(l, ws)),
    );
  }
}

/** Arm C: the handoffs and the KBs, in a fresh workspace per question. */
export function answerC(ctx: StepContext, rep: number): Promise<void> {
  return answerInWorkspace(ctx, "C", rep);
}

/** Arm D: the rendered transcripts and the KBs, in a fresh workspace per question. */
export function answerD(ctx: StepContext, rep: number): Promise<void> {
  return answerInWorkspace(ctx, "D", rep);
}
