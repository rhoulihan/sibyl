import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import { DEFAULT_SEED, type Specialist } from "../../bench/src/core/types";
import { generate, type LoadedCorpus, loadCorpus, writeCorpus } from "../../bench/src/generate";
import { fileSink, MeteredRuntime, type MeterTag } from "../../bench/src/harness/meter";
import { type BenchRuntimes, GitScrubbedRuntime } from "../../bench/src/harness/runtimes";
import {
  ensureResultsDir,
  ensureRunDirs,
  type Role,
  type RunLayout,
  runLayout,
} from "../../bench/src/run/layout";
import { type Mode, scopeFor } from "../../bench/src/run/scope";
import { newState, saveState } from "../../bench/src/run/state";
import { FailureBreaker, freshWorkspace, type StepContext } from "../../bench/src/steps/context";
import { indexDbPath } from "../../src/core/paths";
import type { WindowRecord } from "../../src/core/types";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";
import type {
  IncarnationRuntime,
  JudgeOptions,
  RunOptions,
  RunResult,
  StartOptions,
} from "../../src/runtime/types";
import { commit, initRepo } from "../helpers/git-repo";
import { makeWindow } from "../helpers/windows";

// Fakes for the live steps (Tasks 12–16): a runtime that keeps Claude Code-shaped transcripts on
// disk, a BenchRuntimes that records which role and workspace each arm asked for, and a step
// context on a temp run layout with a fake real home. No `claude` child ever runs.

/** The usage of every fake turn unless a turn sets its own: never zero, so no breaker trips. */
export const FAKE_USAGE = { input: 10, cacheRead: 100, cacheCreation: 50, output: 20 };

type Method = "fork" | "resume" | "start" | "judge";

/** One scripted turn: the result's fields, plus what the turn does on disk. */
export type FakeTurn = Partial<RunResult> & {
  /** Transcript lines written between the prompt and the reply (tool calls and results). */
  lines?: object[];
  /** Runs during the turn, in its cwd: a model's edits, say. */
  effect?: (o: { cwd: string; sessionId: string; prompt: string }) => void;
  /** No transcript is written: the CLI died before it wrote one. */
  noTranscript?: boolean;
};

export type FakeCall =
  | { method: "fork" | "resume"; options: RunOptions }
  | { method: "start"; options: StartOptions }
  | { method: "judge"; options: JudgeOptions }
  | { method: "discard"; sessionId: string };

/** A user prompt line, as the CLI writes it. */
export const userLine = (text: string) => ({
  type: "user",
  message: { role: "user", content: text },
});

/** An assistant line holding one block, with usage. */
export const assistantLine = (id: string, block: object, usage = FAKE_USAGE) => ({
  type: "assistant",
  message: {
    id,
    role: "assistant",
    model: "claude-opus-5-5",
    content: [block],
    usage: {
      input_tokens: usage.input,
      cache_creation_input_tokens: usage.cacheCreation,
      cache_read_input_tokens: usage.cacheRead,
      output_tokens: usage.output,
    },
  },
});

/** A tool call and its result. */
export function toolLines(
  id: string,
  name: string,
  input: object,
  result = "ok",
  isError = false,
): object[] {
  return [
    assistantLine(`m-${id}`, { type: "tool_use", id, name, input }),
    {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }],
      },
    },
  ];
}

export const COMPACT_LINE = { type: "system", subtype: "compact_boundary" };

/**
 * An IncarnationRuntime that writes each session's transcript to `<projects>/<project>/<id>.jsonl`
 * as Claude Code does: a turn appends its prompt, the scripted lines and a reply with usage. A
 * fork starts from a copy of its source's transcript; `discard` deletes the transcript. Turns come
 * from `script(method, …)` in order, else from `reply`, else a plain successful reply.
 */
export class BenchFake implements IncarnationRuntime {
  readonly calls: FakeCall[] = [];
  /** Decides a turn nothing was scripted for, from its method and options. */
  reply?: (method: Method, o: RunOptions | StartOptions) => FakeTurn | undefined;
  private readonly queue: Record<Method, FakeTurn[]> = {
    fork: [],
    resume: [],
    start: [],
    judge: [],
  };
  private n = 0;

  constructor(readonly projects: string) {}

  script(method: Method, ...turns: FakeTurn[]): this {
    this.queue[method].push(...turns);
    return this;
  }

  /** Where session `id`'s transcript is. */
  transcript(id: string): string {
    return join(this.projects, "-fake-project", `${id}.jsonl`);
  }

  /** The prompts of every call of `method`, in order. */
  prompts(method: Method): string[] {
    return this.calls.flatMap((c) =>
      c.method === method && "options" in c && "prompt" in c.options ? [c.options.prompt] : [],
    );
  }

  get discarded(): string[] {
    return this.calls.flatMap((c) => (c.method === "discard" ? [c.sessionId] : []));
  }

  fork(o: RunOptions): Promise<RunResult> {
    this.calls.push({ method: "fork", options: o });
    const id = o.newSessionId ?? `fork-${++this.n}`;
    const source = this.transcript(o.sessionId);
    if (existsSync(source)) {
      mkdirSync(dirname(this.transcript(id)), { recursive: true });
      copyFileSync(source, this.transcript(id));
    }
    return this.turn("fork", o, id);
  }

  resume(o: RunOptions): Promise<RunResult> {
    this.calls.push({ method: "resume", options: o });
    return this.turn("resume", o, o.sessionId);
  }

  start(o: StartOptions): Promise<RunResult> {
    this.calls.push({ method: "start", options: o });
    return this.turn("start", o, o.newSessionId ?? `start-${++this.n}`);
  }

  async judge(o: JudgeOptions): Promise<RunResult> {
    this.calls.push({ method: "judge", options: o });
    return result("", this.queue.judge.shift() ?? {});
  }

  async discard(sessionId: string): Promise<void> {
    this.calls.push({ method: "discard", sessionId });
    rmSync(this.transcript(sessionId), { force: true });
  }

  attachCommand(sessionId: string, cwd: string): string {
    return `fake-attach ${sessionId} in ${cwd}`;
  }

  private async turn(method: Method, o: RunOptions | StartOptions, id: string): Promise<RunResult> {
    const turn = this.queue[method].shift() ?? this.reply?.(method, o) ?? {};
    turn.effect?.({ cwd: o.cwd, sessionId: id, prompt: o.prompt });
    if (!turn.noTranscript) {
      const path = this.transcript(id);
      mkdirSync(dirname(path), { recursive: true });
      const reply = assistantLine(`r-${id}-${++this.n}`, {
        type: "text",
        text: turn.text ?? "fake reply",
      });
      const lines = [userLine(o.prompt), ...(turn.lines ?? []), ...(turn.isError ? [] : [reply])];
      appendFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    }
    return result(id, turn);
  }
}

function result(sessionId: string, turn: FakeTurn): RunResult {
  const { lines: _l, effect: _e, noTranscript: _n, ...fields } = turn;
  return {
    sessionId,
    text: "fake reply",
    structured: null,
    usage: { ...FAKE_USAGE },
    isError: false,
    errorMessage: null,
    errorKind: null,
    permissionDenials: [],
    durationMs: 5000,
    warnings: [],
    ...fields,
  };
}

export type ForRoleCall = {
  role: Role;
  cwd: string;
  o: { mcpConfig?: string; tag?: MeterTag; compactWindow?: number; maxTurns?: number };
};

/**
 * A BenchRuntimes over `fake` that records every `forRole`, scrubs each turn's cwd of `.git`
 * entries as the real one does, and meters to `usage.jsonl`.
 */
export function fakeRuntimes(l: RunLayout, fake: IncarnationRuntime) {
  const calls: ForRoleCall[] = [];
  const rt: BenchRuntimes = {
    forRole(role, cwd, o = {}) {
      calls.push({ role, cwd, o });
      // As benchRuntimes does: every turn's cwd loses its .git entries first (R2).
      return new MeteredRuntime(
        new GitScrubbedRuntime(fake, l.root, () => {}),
        fileSink(l.files.usage),
        o.tag ?? { phase: "answer", role },
      );
    },
  };
  return { rt, calls };
}

let corpusCache: { dir: string; corpus: LoadedCorpus } | undefined;

/** The default seed's corpus, written once per test file to a temp dir and loaded back. */
export function testCorpus(): LoadedCorpus {
  if (!corpusCache) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bench-corpus-")));
    writeCorpus(generate(DEFAULT_SEED), join(dir, "gen"));
    corpusCache = { dir, corpus: loadCorpus(join(dir, "gen")) };
  }
  return corpusCache.corpus;
}

/** Removes the corpus `testCorpus` wrote; call it in `afterAll`. */
export function removeTestCorpus(): void {
  if (corpusCache) rmSync(corpusCache.dir, { recursive: true, force: true });
  corpusCache = undefined;
}

export type StepWorld = {
  tmp: string;
  l: RunLayout;
  ctx: StepContext;
  fake: BenchFake;
  calls: ForRoleCall[];
  logs: string[];
  cleanup(): void;
};

/**
 * A step context on a temp run: a fake real home with its results dir, a stub repository, the run
 * dirs, the index store in the run's SIBYL_HOME, `CLAUDE_CONFIG_DIR` (stubbed) under the temp dir,
 * and a BenchFake behind the runtimes. Call `cleanup()` in `afterEach`.
 */
export function stepWorld(mode: Mode = "pilot"): StepWorld {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-steps-")));
  const home = join(tmp, "real-home");
  const repo = join(tmp, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  initRepo(repo);
  commit(repo);
  const l = runLayout("pilot-1", { realHome: home, base: join(tmp, "base"), repoRoot: repo });
  ensureRunDirs(l);
  ensureResultsDir(l);
  const config = join(tmp, "config");
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  const fake = new BenchFake(join(config, "projects"));
  const { rt, calls } = fakeRuntimes(l, fake);
  const corpus = testCorpus();
  const db = openDb(indexDbPath(l.sibylHome));
  const logs: string[] = [];
  const ctx: StepContext = {
    layout: l,
    scope: scopeFor(mode, corpus),
    corpus,
    state: newState(l.runId, mode, DEFAULT_SEED),
    saveState: () => saveState(l.files.state, ctx.state),
    rt,
    store: new IndexStore(db),
    log: (line) => logs.push(line),
    breaker: new FailureBreaker(),
  };
  return {
    tmp,
    l,
    ctx,
    fake,
    calls,
    logs,
    cleanup() {
      db.close();
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/** Writes a short transcript for session `id`, as a finished session leaves. */
export function writeSession(fake: BenchFake, id: string, text = "Done."): string {
  const path = fake.transcript(id);
  mkdirSync(dirname(path), { recursive: true });
  const lines = [userLine("Start."), assistantLine(`a-${id}`, { type: "text", text })];
  appendFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  return path;
}

/** Marks specialist `s` built and collected, with a session transcript `spec-<s>` on disk. */
export function builtSpecialist(w: StepWorld, s: Specialist): string {
  const id = `spec-${s}`;
  writeSession(w.fake, id);
  mkdirSync(w.l.ws.specialist(s), { recursive: true });
  w.ctx.state.specialists[s] = {
    sessionId: id,
    done: 25,
    catchUp: false,
    handoffWords: 3,
    coverage: 1,
    contextTokens: 180,
  };
  return id;
}

/**
 * Registers specialist `s`'s window straight in the store, as `registerWindows` would leave it:
 * named `<s>-specialist`, its saved fork `win-<s>` on disk, its cwd the specialist's workspace.
 */
export function registeredWindow(w: StepWorld, s: Specialist): WindowRecord {
  builtSpecialist(w, s);
  const record = makeWindow(
    `win_${s}`,
    {
      name: `${s}-specialist`,
      lineage: { parentId: null, recipe: null, sourceSessionId: `spec-${s}` },
    },
    {
      sessionId: `win-${s}`,
      transcriptPath: writeSession(w.fake, `win-${s}`),
      cwd: w.l.ws.specialist(s),
    },
  );
  w.ctx.store.addWindow(record);
  w.ctx.state.windows[s] = { id: record.id, name: record.card.name };
  return record;
}

/**
 * Marks the generalist built (session `gen-1` on disk, compacted unless `compactions` is 0) in a
 * fresh `ws/generalist` holding the fixture and the scope's KBs, as the build leaves it.
 */
export function builtGeneralist(w: StepWorld, compactions = 1): string {
  const id = "gen-1";
  writeSession(w.fake, id, "Generalist done.");
  freshWorkspace(w.l, w.l.ws.generalist, {
    fixture: join(w.ctx.corpus.dir, "fixture"),
    kb: { from: join(w.ctx.corpus.dir, "kb"), specialists: w.ctx.scope.specialists, under: "kb" },
  });
  w.ctx.state.generalist = {
    sessionId: id,
    done: 24 * w.ctx.scope.specialists.length,
    catchUps: [],
    compactions,
    contextTokens: 200_000,
    window: w.ctx.scope.autoCompactWindow,
    ...(compactions === 0 ? { invalid: "no compaction" } : {}),
  };
  return id;
}
