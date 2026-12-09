import { randomBytes } from "node:crypto";
import { copyFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { CARD_PROMPT, CARD_SCHEMA } from "../broker/prompts";
import type { Config } from "../core/config";
import { ensurePrivateDir } from "../core/fs";
import { gitHead, gitToplevel } from "../core/git";
import { windowDir } from "../core/paths";
import type {
  Card,
  CheckQuestion,
  PendingRegistration,
  ScrubFinding,
  SessionInfo,
  WindowRecord,
} from "../core/types";
import type { IndexStore } from "../index/store";
import type { IncarnationRuntime } from "../runtime/types";
import { redactSecrets, scanForSecrets } from "../scrub/scan";
import {
  analyzeTranscript,
  findTranscript,
  projectsRoot,
  type TranscriptAnalysis,
} from "../transcript/transcript";

export interface RegistrarDeps {
  store: IndexStore;
  runtime: IncarnationRuntime;
  config: Config;
  home: string;
  /** The session to register: the one this process serves. */
  currentSession: () => SessionInfo | undefined;
  env?: NodeJS.ProcessEnv;
  /** Tests pass a fake clock. */
  now?: () => Date;
}

/** What the user reviews between `begin` and `confirm`. */
export interface RegistrationDraft {
  pendingId: string;
  card: Card;
  findings: ScrubFinding[];
  redactionAvailable: boolean;
  compactedWarning: string | null;
  /** Names of windows already registered from this session. */
  alreadyRegisteredAs: string[];
}

/** The card fields the user may change before the window is saved. */
export type CardEdits = Partial<
  Pick<Card, "name" | "summary" | "covers" | "notCovered" | "keyEntities" | "checkQuestions">
>;

/** A window name: short kebab-case, as `CARD_SCHEMA` asks the drafting session for. */
const NAME_PATTERN = new RegExp(CARD_SCHEMA.properties.name.pattern);

/**
 * The longest card text kept from a draft: the summary, a check question or answer, a list item;
 * and the most items a list keeps. Card text is shown to other sessions on every matching prompt.
 */
export const CARD_LIMITS = { summary: 2000, check: 1000, item: 300, items: 30 } as const;

/** The card a session writes about itself: the `CARD_SCHEMA` reply. */
interface CardDraft {
  name: string;
  summary: string;
  covers: string[];
  notCovered: string[];
  keyEntities: string[];
  keyPaths: string[];
  checkQuestions: CheckQuestion[];
}

/**
 * Registers the current session as a captured window in two steps, so nothing is saved without
 * the user's OK. `begin` forks the session, which freezes it and drafts the card; `confirm` saves
 * the fork as the window; `cancel` throws the fork away.
 */
export class Registrar {
  private readonly store: IndexStore;
  private readonly runtime: IncarnationRuntime;
  private readonly config: Config;
  private readonly home: string;
  private readonly currentSession: () => SessionInfo | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;

  constructor(d: RegistrarDeps) {
    this.store = d.store;
    this.runtime = d.runtime;
    this.config = d.config;
    this.home = d.home;
    this.currentSession = d.currentSession;
    this.env = d.env ?? process.env;
    this.now = d.now ?? (() => new Date());
  }

  /** Freezes the current session in a fork, scans it for secrets and has it draft its card. */
  async begin(): Promise<RegistrationDraft> {
    if (this.env.SIBYL_INCARNATION === "1") {
      throw new Error("cannot register from inside an incarnation");
    }
    const session = this.currentSession();
    if (!session) throw new Error("no current session found");
    const { sessionId: source, transcriptPath, cwd } = session;
    const analysis = analyzeTranscript(transcriptPath);
    const transcriptFindings = scanForSecrets(readFileSync(transcriptPath, "utf8"));

    const result = await this.runtime.fork({
      sessionId: source,
      cwd,
      prompt: CARD_PROMPT,
      tools: [],
      jsonSchema: CARD_SCHEMA,
    });
    if (result.sessionId === source) {
      // Never discard it or save it: it is the user's own session.
      throw new Error(`card drafting failed: the fork reported the session's own id ${source}`);
    }
    const draft = result.isError ? undefined : toCardDraft(result.structured);
    if (!draft) {
      // A fork that started leaves a transcript behind.
      if (result.sessionId) await this.runtime.discard(result.sessionId);
      const why =
        result.errorKind === "context-full"
          ? "the session's context is full"
          : (result.errorMessage ?? "the reply held no card matching the schema");
      throw new Error(`card drafting failed: ${why}`);
    }

    try {
      return this.savePending(result.sessionId, session, analysis, draft, transcriptFindings);
    } catch (error) {
      // The fork is a full copy of the session: it must not outlive a registration that failed.
      await this.runtime.discard(result.sessionId);
      throw error;
    }
  }

  /** Completes the drafted card and records the registration as pending; returns the draft. */
  private savePending(
    forkSessionId: string,
    session: SessionInfo,
    analysis: TranscriptAnalysis,
    draft: CardDraft,
    transcriptFindings: ScrubFinding[],
  ): RegistrationDraft {
    const { sessionId: source, cwd } = session;
    const repo = gitToplevel(cwd);
    const commit = repo && gitHead(repo);
    const card: Card = {
      name: draft.name,
      summary: draft.summary,
      covers: draft.covers,
      notCovered: draft.notCovered,
      keyEntities: draft.keyEntities,
      sources: repo && commit ? [{ repo, commit, paths: draft.keyPaths }] : [],
      tokenSize: analysis.contextTokens,
      model: this.config.model,
      compacted: analysis.compacted,
      preCompactionTokens: analysis.preCompactionTokens,
      checkQuestions: draft.checkQuestions,
      lineage: { parentId: null, recipe: null, sourceSessionId: source },
      owner: userInfo().username,
      visibility: "private",
      collection: "default",
    };
    // The card is shown to other sessions, so a secret the session repeats in it counts too.
    const findings = mergeFindings(transcriptFindings, scanForSecrets(cardText(card)));
    const alreadyRegisteredAs = this.store.windowsForSourceSession(source).map((w) => w.card.name);
    const pendingId = `pend_${randomBytes(4).toString("hex")}`;
    // Last, so nothing after it can fail and leave a pending row for a discarded fork.
    this.store.addPending({
      id: pendingId,
      forkSessionId,
      sourceSessionId: source,
      cwd,
      card,
      findings,
      createdAt: this.now().toISOString(),
    });
    return {
      pendingId,
      card,
      findings,
      redactionAvailable: this.config.redactionSupported,
      compactedWarning: card.compacted ? compactedWarning(card) : null,
      alreadyRegisteredAs,
    };
  }

  /**
   * Saves the pending fork as an active window, redacting its transcript and card first if
   * asked, and keeps a copy of the transcript in the window store. A failed save leaves the
   * pending registration in place, so the user can retry, e.g. under another name.
   */
  confirm(pendingId: string, opts: { redact: boolean; edits?: CardEdits }): WindowRecord {
    const pending = this.pending(pendingId);
    if (opts.redact && !this.config.redactionSupported) {
      throw new Error("redaction not supported");
    }
    let card: Card = { ...pending.card, ...opts.edits };
    if (!NAME_PATTERN.test(card.name)) throw new Error(`invalid window name: ${card.name}`);
    if (opts.redact) card = redactCard(card);
    const transcriptPath = findTranscript(pending.forkSessionId, projectsRoot(this.env));
    if (!transcriptPath) {
      throw new Error(`the fork's transcript is gone: ${pending.forkSessionId}`);
    }
    if (opts.redact) redactFile(transcriptPath);

    const id = `win_${randomBytes(4).toString("hex")}`;
    const dir = windowDir(this.home, id);
    const now = this.now().toISOString();
    const record: WindowRecord = {
      id,
      kind: "captured",
      status: "active",
      card,
      sessionId: pending.forkSessionId,
      transcriptPath,
      cwd: pending.cwd,
      createdAt: now,
      refreshedAt: now,
    };
    try {
      ensurePrivateDir(dir);
      copyFileSync(transcriptPath, join(dir, "session.jsonl"));
      this.store.addWindow(record);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    this.store.deletePending(pendingId);
    return record;
  }

  /** Discards the pending fork; nothing is saved. */
  async cancel(pendingId: string): Promise<void> {
    const pending = this.pending(pendingId);
    await this.runtime.discard(pending.forkSessionId);
    this.store.deletePending(pendingId);
  }

  /**
   * Cancels every registration begun more than `maxAgeMs` ago and never confirmed or cancelled:
   * each one's fork is a full, unredacted copy of its session. Returns how many it cancelled.
   */
  async sweepPending(maxAgeMs: number): Promise<number> {
    const cutoff = this.now().getTime() - maxAgeMs;
    let cancelled = 0;
    for (const pending of this.store.listPending()) {
      if (Date.parse(pending.createdAt) < cutoff) {
        await this.cancel(pending.id);
        cancelled++;
      }
    }
    return cancelled;
  }

  private pending(pendingId: string): PendingRegistration {
    const pending = this.store.getPending(pendingId);
    if (!pending) throw new Error(`unknown pending registration: ${pendingId}`);
    return pending;
  }
}

function compactedWarning(card: Card): string {
  const before =
    card.preCompactionTokens === null
      ? "size before unknown"
      : `about ${card.preCompactionTokens} tokens before`;
  return (
    `This session was compacted (${before}, ${card.tokenSize} now). The saved window will only ` +
    "know the compaction summary and what came after. A recovery distill from the full " +
    "transcript arrives in Phase 2."
  );
}

/**
 * Redacts the transcript line by line, so no match spans two JSONL lines, and checks the result
 * before it touches the file: every line that was JSON still parses, and a new scan finds nothing.
 * Then it writes a temporary file with the transcript's permissions and renames it over the
 * original, so a failed redaction leaves the transcript as it was.
 */
function redactFile(path: string): void {
  const redacted = readFileSync(path, "utf8").split("\n").map(redactLine).join("\n");
  const left = scanForSecrets(redacted);
  if (left.length > 0) {
    throw new Error(
      `redaction left secrets in the transcript: ${left.map((f) => f.type).join(", ")}`,
    );
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, redacted, { mode: statSync(path).mode & 0o777 });
  renameSync(tmp, path);
}

/**
 * One JSONL line, redacted. When redacting its text would break a line that was valid JSON (a
 * match that starts inside an escape such as `\u000A`), its string values are redacted one by
 * one instead and the line is written out again.
 */
function redactLine(line: string): string {
  const redacted = redactSecrets(line);
  if (redacted === line || parses(redacted) || !parses(line)) return redacted;
  return JSON.stringify(redactValues(JSON.parse(line)));
}

/** A key whose value is a password, as the `password-assignment` pattern reads keys. */
const PASSWORD_KEY = /(?:password|passwd|^pwd)$/i;
const PASSWORD_MARKER = "[REDACTED:password-assignment]";

/** `value` with every string in it redacted, and the value of every password key replaced. */
function redactValues(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValues);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const secret =
        PASSWORD_KEY.test(key) &&
        (typeof item === "string" || typeof item === "number") &&
        `${item}`.length >= 6 &&
        !`${item}`.startsWith("[REDACTED:");
      return [key, secret ? PASSWORD_MARKER : redactValues(item)];
    }),
  );
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The card's text fields, one per line, as the scan reads them. */
function cardText(card: Card): string {
  return [
    card.name,
    card.summary,
    ...card.covers,
    ...card.notCovered,
    ...card.keyEntities,
    ...card.sources.flatMap((source) => source.paths),
    ...card.checkQuestions.flatMap(({ q, a }) => [q, a]),
  ].join("\n");
}

/** The card with its text redacted. A name holding a secret cannot be redacted into a name. */
function redactCard(card: Card): Card {
  if (scanForSecrets(card.name).length > 0) {
    throw new Error("the window name holds a secret; give it a new name");
  }
  const redacted: Card = {
    ...card,
    summary: redactSecrets(card.summary),
    covers: card.covers.map(redactSecrets),
    notCovered: card.notCovered.map(redactSecrets),
    keyEntities: card.keyEntities.map(redactSecrets),
    sources: card.sources.map((source) => ({ ...source, paths: source.paths.map(redactSecrets) })),
    checkQuestions: card.checkQuestions.map(({ q, a }) => ({
      q: redactSecrets(q),
      a: redactSecrets(a),
    })),
  };
  const left = scanForSecrets(cardText(redacted));
  if (left.length > 0) {
    throw new Error(`redaction left secrets in the card: ${left.map((f) => f.type).join(", ")}`);
  }
  return redacted;
}

/** Findings from two scans, one per type: counts added, the first preview kept. */
function mergeFindings(a: ScrubFinding[], b: ScrubFinding[]): ScrubFinding[] {
  const merged = new Map(a.map((finding) => [finding.type, { ...finding }]));
  for (const finding of b) {
    const seen = merged.get(finding.type);
    if (seen) seen.count += finding.count;
    else merged.set(finding.type, { ...finding });
  }
  return [...merged.values()];
}

/** The draft in a `CARD_SCHEMA` reply, or undefined if the reply does not have that shape. */
function toCardDraft(value: unknown): CardDraft | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, summary, covers, notCovered, keyEntities, keyPaths, checkQuestions } =
    value as Record<string, unknown>;
  if (
    typeof name !== "string" ||
    typeof summary !== "string" ||
    !isStrings(covers) ||
    !isStrings(notCovered) ||
    !isStrings(keyEntities) ||
    !isStrings(keyPaths) ||
    !isCheckQuestions(checkQuestions)
  ) {
    return undefined;
  }
  const list = (items: string[]) =>
    items.slice(0, CARD_LIMITS.items).map((item) => cut(item, CARD_LIMITS.item));
  return {
    name,
    summary: cut(summary, CARD_LIMITS.summary),
    covers: list(covers),
    notCovered: list(notCovered),
    keyEntities: list(keyEntities),
    keyPaths: list(keyPaths),
    checkQuestions: checkQuestions.map(({ q, a }) => ({
      q: cut(q, CARD_LIMITS.check),
      a: cut(a, CARD_LIMITS.check),
    })),
  };
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCheckQuestions(value: unknown): value is CheckQuestion[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item?.q === "string" && typeof item?.a === "string")
  );
}
