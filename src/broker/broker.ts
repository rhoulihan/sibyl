import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../core/config";
import { windowDir } from "../core/paths";
import { localDate } from "../core/text";
import type { Answer, Incarnation, IncarnationStatus, WindowRecord } from "../core/types";
import type { IndexStore } from "../index/store";
import { type IncarnationRuntime, READ_TOOLS, type RunResult } from "../runtime/types";
import { redactSecrets } from "../scrub/scan";
import { ANSWER_SCHEMA, askPrompt, openPrompt } from "./prompts";
import { releaseIncarnation } from "./release";

const MINUTE_MS = 60_000;

/** The most citations an answer keeps, and the longest each may be. */
const MAX_CITATIONS = 20;
const MAX_CITATION_CHARS = 200;

export interface BrokerDeps {
  store: IndexStore;
  runtime: IncarnationRuntime;
  config: Config;
  home: string;
  /**
   * The id of the main session this broker serves, read on each call: it changes after `/clear`.
   * The session owns the incarnations it opens.
   */
  ownerSessionId: () => string;
  /** Milliseconds since the epoch; tests pass a fake clock. */
  now?: () => number;
}

/**
 * The main session's side of a consultation: opens read-only incarnations of saved windows,
 * questions them, and releases them when done or idle.
 */
export class Broker {
  private readonly store: IndexStore;
  private readonly runtime: IncarnationRuntime;
  private readonly config: Config;
  private readonly home: string;
  private readonly ownerSessionId: () => string;
  private readonly now: () => number;
  /** Every session id this broker has served, so a handle from before `/clear` is named as such. */
  private readonly servedOwners = new Set<string>();
  /** The tail of each handle's queued work, so an incarnation never runs two turns at once. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(d: BrokerDeps) {
    this.store = d.store;
    this.runtime = d.runtime;
    this.config = d.config;
    this.home = d.home;
    this.ownerSessionId = d.ownerSessionId;
    this.now = d.now ?? (() => Date.now());
  }

  /**
   * Forks the window (by name or id) into a new incarnation owned by this session, or returns
   * the session's incarnation of it that is already open.
   */
  async open(window: string): Promise<{ handle: string; window: string; tokens: number }> {
    const owner = this.owner();
    const record = this.store.getWindow(window);
    if (!record) throw new Error(`unknown window: ${window}`);
    const { card } = record;
    if (record.status !== "active") {
      throw new Error(`window ${card.name} is ${record.status}, not active`);
    }
    const opened = { window: card.name, tokens: card.tokenSize };
    const existing = this.store
      .listIncarnations({ ownerSessionId: owner, status: "open" })
      .find((incarnation) => incarnation.windowId === record.id);
    if (existing) return { handle: existing.handle, ...opened };
    if (!existsSync(record.cwd)) throw new Error(`working directory missing: ${record.cwd}`);
    this.restoreTranscript(record);

    const result = await this.runtime.fork({
      sessionId: record.sessionId,
      prompt: openPrompt(card, localDate(record.refreshedAt)),
      ...consultTurn(record.cwd, card.model),
    });
    if (result.sessionId === record.sessionId) {
      // Never discard it or hand it out: it is the window itself.
      throw new Error(
        `open failed: the fork reported the window's own session id ${record.sessionId}`,
      );
    }
    // The open turn runs under ANSWER_SCHEMA only to share the asks' cache prefix; open has no use
    // for its reply. A fork that ran but gave no reply in the schema is kept as a good copy.
    const forkedWithoutReply =
      result.errorKind === "no-structured-output" && result.sessionId !== "";
    if (result.isError && !forkedWithoutReply) {
      // A fork that failed after it started leaves a transcript behind.
      if (result.sessionId) await this.runtime.discard(result.sessionId);
      if (result.errorKind === "context-full") {
        throw new Error(
          "open failed: the window does not fit in a copy with compaction off (context full)",
        );
      }
      throw new Error(`open failed: ${result.errorMessage}`);
    }

    const now = this.now();
    const handle = `inc_${randomBytes(4).toString("hex")}`;
    this.store.addIncarnation({
      handle,
      windowId: record.id,
      forkSessionId: result.sessionId,
      ownerSessionId: owner,
      cwd: record.cwd,
      status: "open",
      openedAt: now,
      lastUsedAt: now,
    });
    this.store.setSessionState(owner, record.id, "opened", null);
    return { handle, ...opened };
  }

  /** Asks the incarnation one question. Questions to one handle run one after another. */
  ask(handle: string, question: string): Promise<Answer> {
    return this.serialize(handle, async () => {
      const incarnation = this.live(handle);
      if (incarnation.status === "attached") {
        throw new Error("attached to a terminal; talk to it there");
      }
      if (!existsSync(incarnation.cwd)) {
        throw new Error(`working directory missing: ${incarnation.cwd}`);
      }
      // Marked used before the turn as well as after, so no idle sweep releases it mid-turn.
      this.store.touchIncarnation(handle, this.now());
      const result = await this.runtime.resume({
        sessionId: incarnation.forkSessionId,
        prompt: askPrompt(question),
        ...consultTurn(incarnation.cwd, this.store.getWindow(incarnation.windowId)?.card.model),
      });
      this.store.touchIncarnation(handle, this.now());
      if (result.errorKind === "context-full") {
        // Copies never compact (S2): a full one cannot answer again until it is released.
        throw new Error("ask failed: this copy's context is full; release it first");
      }
      if (result.isError) throw new Error(`ask failed: ${result.errorMessage}`);
      if (result.sessionId && result.sessionId !== incarnation.forkSessionId) {
        this.store.setForkSessionId(handle, result.sessionId);
      }
      return toAnswer(result, this.config.maxAnswerChars);
    });
  }

  /** Discards the fork, unless the user attached to it, and cools the window off in the hook. */
  async release(handle: string): Promise<void> {
    this.owned(handle);
    await this.serialize(handle, () => releaseIncarnation(this.releaseDeps(), handle));
  }

  /** Hands the incarnation to the user: the broker stops using it and the sweep leaves it alone. */
  attach(handle: string): string {
    const incarnation = this.live(handle);
    const command = this.runtime.attachCommand(incarnation.forkSessionId, incarnation.cwd);
    this.store.setIncarnationStatus(handle, "attached");
    return command;
  }

  /** This session's incarnations that are open or attached. */
  status(): Array<{
    handle: string;
    window: string;
    status: IncarnationStatus;
    idleMinutes: number;
  }> {
    const now = this.now();
    return this.store
      .listIncarnations({ ownerSessionId: this.owner() })
      .filter((incarnation) => incarnation.status !== "released")
      .map((incarnation) => ({
        handle: incarnation.handle,
        window: this.windowName(incarnation),
        status: incarnation.status,
        idleMinutes: Math.floor((now - incarnation.lastUsedAt) / MINUTE_MS),
      }));
  }

  /**
   * Releases every session's open incarnations idle longer than `idleMinutes`; returns how many.
   * One that fails to release is left for the next sweep and does not stop this one.
   */
  async sweep(): Promise<number> {
    const cutoff = this.now() - this.config.idleMinutes * MINUTE_MS;
    const idle = this.store
      .listIncarnations({ status: "open" })
      .filter((incarnation) => incarnation.lastUsedAt < cutoff);
    let released = 0;
    for (const { handle } of idle) {
      try {
        const release = () => releaseIncarnation(this.releaseDeps(), handle, cutoff);
        if (await this.serialize(handle, release)) {
          released++;
        }
      } catch {
        // Still open: the next sweep tries again.
      }
    }
    return released;
  }

  private releaseDeps() {
    return { store: this.store, runtime: this.runtime, config: this.config };
  }

  /** The current main session's id, remembered as one this broker has served. */
  private owner(): string {
    const owner = this.ownerSessionId();
    this.servedOwners.add(owner);
    return owner;
  }

  /** The handle's incarnation, if this session owns it. */
  private owned(handle: string): Incarnation {
    const incarnation = this.store.getIncarnation(handle);
    if (!incarnation) throw new Error("unknown handle");
    if (incarnation.ownerSessionId !== this.owner()) {
      if (this.servedOwners.has(incarnation.ownerSessionId)) {
        throw new Error(
          `handle ${handle} was opened before /clear; reopen with open("${this.windowName(incarnation)}")`,
        );
      }
      throw new Error("handle belongs to another session");
    }
    return incarnation;
  }

  /** The handle's incarnation, if this session owns it and it has not been released. */
  private live(handle: string): Incarnation {
    const incarnation = this.owned(handle);
    if (incarnation.status === "released") {
      throw new Error(`released (idle); reopen with open("${this.windowName(incarnation)}")`);
    }
    return incarnation;
  }

  private windowName(incarnation: Incarnation): string {
    return this.store.getWindow(incarnation.windowId)?.card.name ?? incarnation.windowId;
  }

  /**
   * Puts the window's transcript back from the copy registration kept, when Claude Code has
   * deleted it (old transcripts are cleaned up) or it has changed (a window is immutable; e.g.
   * the user resumed its session by hand).
   */
  private restoreTranscript(record: WindowRecord): void {
    const backup = join(windowDir(this.home, record.id), "session.jsonl");
    if (existsSync(record.transcriptPath)) {
      if (!existsSync(backup) || sameBytes(record.transcriptPath, backup)) return;
    } else {
      mkdirSync(dirname(record.transcriptPath), { recursive: true });
    }
    copyFileSync(backup, record.transcriptPath);
  }

  /** Runs `work` after all work queued earlier for `handle` has settled. */
  private serialize<T>(handle: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(handle) ?? Promise.resolve()).then(work);
    const tail = run.then(
      () => {},
      () => {},
    );
    this.queues.set(handle, tail);
    tail.then(() => {
      if (this.queues.get(handle) === tail) this.queues.delete(handle);
    });
    return run;
  }
}

/**
 * What every turn of an incarnation sends besides its session and prompt: the open turn and each
 * ask send the same tools and the same `--json-schema`, which adds a tool of its own. The tools
 * start the cached prompt prefix, so the window that the first turn of any copy writes to the
 * prompt cache is read by every later turn of every copy; a turn with other tools or no schema
 * would miss it and write the whole window again (the consult-cache fix).
 */
function consultTurn(cwd: string, model: string | undefined) {
  return { cwd, tools: READ_TOOLS, jsonSchema: ANSWER_SCHEMA, model };
}

function sameBytes(a: string, b: string): boolean {
  return statSync(a).size === statSync(b).size && readFileSync(a).equals(readFileSync(b));
}

/** A reply in ANSWER_SCHEMA's shape. */
type Reply = Omit<Answer, "truncated">;

/**
 * The structured reply when it has ANSWER_SCHEMA's shape, else the plain reply text. The reply is
 * another session's text on its way into the main session: any secret it repeats is redacted,
 * and the answer plus its citations stay within `maxChars`: the answer first, then the
 * citations that still fit, each cut to MAX_CITATION_CHARS. `truncated` says whether anything
 * was cut or left out.
 */
function toAnswer(result: RunResult, maxChars: number): Answer {
  const s = result.structured;
  const reply: Reply = isReply(s)
    ? {
        answer: s.answer,
        citations: s.citations,
        confidence: s.confidence,
        outOfScope: s.outOfScope,
      }
    : { answer: result.text, citations: [], confidence: "low", outOfScope: false };
  if (reply.answer.trim() === "") throw new Error("ask failed: the incarnation returned no answer");

  const fullAnswer = redactSecrets(reply.answer);
  const answer = fullAnswer.slice(0, maxChars);
  let left = maxChars - answer.length;
  let truncated = answer.length < fullAnswer.length || reply.citations.length > MAX_CITATIONS;
  const citations: string[] = [];
  for (const raw of reply.citations.slice(0, MAX_CITATIONS)) {
    const full = redactSecrets(raw);
    const citation = full.slice(0, MAX_CITATION_CHARS);
    if (citation.length < full.length) truncated = true;
    if (citation.length > left) {
      truncated = true;
      continue;
    }
    citations.push(citation);
    left -= citation.length;
  }
  return { ...reply, answer, citations, truncated };
}

function isReply(value: unknown): value is Reply {
  const v = value as Partial<Record<keyof Reply, unknown>> | null;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof v.answer === "string" &&
    Array.isArray(v.citations) &&
    v.citations.every((citation) => typeof citation === "string") &&
    (v.confidence === "high" || v.confidence === "medium" || v.confidence === "low") &&
    typeof v.outOfScope === "boolean"
  );
}
