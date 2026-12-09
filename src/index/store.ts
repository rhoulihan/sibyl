import type { DatabaseSync } from "node:sqlite";
import type {
  Incarnation,
  IncarnationStatus,
  PendingRegistration,
  SessionWindowState,
  WindowRecord,
  WindowStatus,
} from "../core/types";

interface WindowRow {
  id: string;
  kind: WindowRecord["kind"];
  status: WindowStatus;
  card_json: string;
  session_id: string;
  transcript_path: string;
  cwd: string;
  created_at: string;
  refreshed_at: string;
}

interface IncarnationRow {
  handle: string;
  window_id: string;
  fork_session_id: string;
  owner_session_id: string;
  cwd: string;
  status: IncarnationStatus;
  opened_at: number;
  last_used_at: number;
}

const WINDOW_COLUMNS =
  "id, kind, status, card_json, session_id, transcript_path, cwd, created_at, refreshed_at";

/** Typed access to the index database: windows and their search index, plus per-session state. */
export class IndexStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  addWindow(w: WindowRecord): void {
    const { card } = w;
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM windows WHERE name = ?").get(card.name)) {
        throw new Error(`window name already exists: ${card.name}`);
      }
      this.db
        .prepare(
          `INSERT INTO windows (id, name, collection, kind, status, card_json, session_id,
             transcript_path, cwd, source_session_id, created_at, refreshed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          w.id,
          card.name,
          card.collection,
          w.kind,
          w.status,
          JSON.stringify(card),
          w.sessionId,
          w.transcriptPath,
          w.cwd,
          card.lineage.sourceSessionId,
          w.createdAt,
          w.refreshedAt,
        );
      this.db
        .prepare(
          `INSERT INTO windows_fts (window_id, name, key_entities, covers, summary)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(w.id, card.name, card.keyEntities.join(" "), card.covers.join(" "), card.summary);
    });
  }

  /** Looks a window up by id first, then by name. */
  getWindow(idOrName: string): WindowRecord | undefined {
    const row =
      this.db.prepare(`SELECT ${WINDOW_COLUMNS} FROM windows WHERE id = ?`).get(idOrName) ??
      this.db.prepare(`SELECT ${WINDOW_COLUMNS} FROM windows WHERE name = ?`).get(idOrName);
    return row && toWindow(row as unknown as WindowRow);
  }

  listWindows(): WindowRecord[] {
    return this.windows(`SELECT ${WINDOW_COLUMNS} FROM windows ORDER BY created_at, id`);
  }

  windowsForSourceSession(sourceSessionId: string): WindowRecord[] {
    return this.windows(
      `SELECT ${WINDOW_COLUMNS} FROM windows WHERE source_session_id = ? ORDER BY created_at, id`,
      sourceSessionId,
    );
  }

  /**
   * Full-text matches for one term across name, key entities, covers and summary. The term is
   * searched as a single quoted phrase (its own double quotes stripped), so FTS5 syntax in it is
   * plain text. `inEntities` says whether the term also hits the window's key entities.
   */
  matchTerm(term: string): Array<{ windowId: string; inEntities: boolean }> {
    const phrase = `"${term.replaceAll('"', "")}"`;
    const matching = (query: string) =>
      this.db
        .prepare("SELECT window_id FROM windows_fts WHERE windows_fts MATCH ?")
        .all(query)
        .map((row) => row.window_id as string);
    const entityHits = new Set(matching(`key_entities : ${phrase}`));
    return matching(phrase).map((windowId) => ({ windowId, inEntities: entityHits.has(windowId) }));
  }

  /** Counts one more prompt in the session and returns the new count (the first prompt is 1). */
  bumpPrompt(sessionId: string): number {
    const row = this.db
      .prepare(
        `INSERT INTO session_counters (session_id, prompt_count) VALUES (?, 1)
         ON CONFLICT (session_id) DO UPDATE SET prompt_count = prompt_count + 1
         RETURNING prompt_count`,
      )
      .get(sessionId);
    return row?.prompt_count as number;
  }

  promptCount(sessionId: string): number {
    const row = this.db
      .prepare("SELECT prompt_count FROM session_counters WHERE session_id = ?")
      .get(sessionId);
    return (row?.prompt_count as number | undefined) ?? 0;
  }

  /** The session's per-window states, keyed by window id. */
  getSessionStates(
    sessionId: string,
  ): Map<string, { state: SessionWindowState; untilPrompt: number | null }> {
    const rows = this.db
      .prepare("SELECT window_id, state, until_prompt FROM session_state WHERE session_id = ?")
      .all(sessionId);
    return new Map(
      rows.map((row) => [
        row.window_id as string,
        {
          state: row.state as SessionWindowState,
          untilPrompt: row.until_prompt as number | null,
        },
      ]),
    );
  }

  setSessionState(
    sessionId: string,
    windowId: string,
    state: SessionWindowState,
    untilPrompt: number | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO session_state (session_id, window_id, state, until_prompt) VALUES (?, ?, ?, ?)
         ON CONFLICT (session_id, window_id)
         DO UPDATE SET state = excluded.state, until_prompt = excluded.until_prompt`,
      )
      .run(sessionId, windowId, state, untilPrompt);
  }

  clearSessionState(sessionId: string, windowId: string): void {
    this.db
      .prepare("DELETE FROM session_state WHERE session_id = ? AND window_id = ?")
      .run(sessionId, windowId);
  }

  addIncarnation(i: Incarnation): void {
    this.db
      .prepare(
        `INSERT INTO incarnations (handle, window_id, fork_session_id, owner_session_id, cwd,
           status, opened_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        i.handle,
        i.windowId,
        i.forkSessionId,
        i.ownerSessionId,
        i.cwd,
        i.status,
        i.openedAt,
        i.lastUsedAt,
      );
  }

  getIncarnation(handle: string): Incarnation | undefined {
    const row = this.db.prepare("SELECT * FROM incarnations WHERE handle = ?").get(handle);
    return row && toIncarnation(row as unknown as IncarnationRow);
  }

  /** Incarnations matching every filter field given; an empty filter lists them all. */
  listIncarnations(filter: { ownerSessionId?: string; status?: IncarnationStatus }): Incarnation[] {
    const owner = filter.ownerSessionId ?? null;
    const status = filter.status ?? null;
    return this.db
      .prepare(
        `SELECT * FROM incarnations
         WHERE (? IS NULL OR owner_session_id = ?) AND (? IS NULL OR status = ?)
         ORDER BY opened_at, handle`,
      )
      .all(owner, owner, status, status)
      .map((row) => toIncarnation(row as unknown as IncarnationRow));
  }

  touchIncarnation(handle: string, now: number): void {
    this.db.prepare("UPDATE incarnations SET last_used_at = ? WHERE handle = ?").run(now, handle);
  }

  setIncarnationStatus(handle: string, status: IncarnationStatus): void {
    this.db.prepare("UPDATE incarnations SET status = ? WHERE handle = ?").run(status, handle);
  }

  /**
   * Marks the incarnation released if it still has status `from` and, when `idleBefore` is
   * given, was last used before it. One statement, so of two processes releasing the same
   * incarnation only one succeeds, and an incarnation used since the caller looked is kept.
   * Returns whether this call released it.
   */
  markReleased(handle: string, from: IncarnationStatus, idleBefore: number | null = null): boolean {
    const { changes } = this.db
      .prepare(
        `UPDATE incarnations SET status = 'released'
         WHERE handle = ? AND status = ? AND (? IS NULL OR last_used_at < ?)`,
      )
      .run(handle, from, idleBefore, idleBefore);
    return Number(changes) > 0;
  }

  setForkSessionId(handle: string, forkSessionId: string): void {
    this.db
      .prepare("UPDATE incarnations SET fork_session_id = ? WHERE handle = ?")
      .run(forkSessionId, handle);
  }

  addPending(p: PendingRegistration): void {
    this.db
      .prepare("INSERT INTO pending (id, json, created_at) VALUES (?, ?, ?)")
      .run(p.id, JSON.stringify(p), p.createdAt);
  }

  getPending(id: string): PendingRegistration | undefined {
    const row = this.db.prepare("SELECT json FROM pending WHERE id = ?").get(id);
    return row && (JSON.parse(row.json as string) as PendingRegistration);
  }

  /** Every pending registration, oldest first. */
  listPending(): PendingRegistration[] {
    return this.db
      .prepare("SELECT json FROM pending ORDER BY created_at, id")
      .all()
      .map((row) => JSON.parse(row.json as string) as PendingRegistration);
  }

  deletePending(id: string): void {
    this.db.prepare("DELETE FROM pending WHERE id = ?").run(id);
  }

  private windows(sql: string, ...params: string[]): WindowRecord[] {
    return this.db
      .prepare(sql)
      .all(...params)
      .map((row) => toWindow(row as unknown as WindowRow));
  }

  /** Runs `fn` under a write lock taken up front, so its reads and writes see no other writer. */
  private transaction(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

function toWindow(row: WindowRow): WindowRecord {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    card: JSON.parse(row.card_json),
    sessionId: row.session_id,
    transcriptPath: row.transcript_path,
    cwd: row.cwd,
    createdAt: row.created_at,
    refreshedAt: row.refreshed_at,
  };
}

function toIncarnation(row: IncarnationRow): Incarnation {
  return {
    handle: row.handle,
    windowId: row.window_id,
    forkSessionId: row.fork_session_id,
    ownerSessionId: row.owner_session_id,
    cwd: row.cwd,
    status: row.status,
    openedAt: row.opened_at,
    lastUsedAt: row.last_used_at,
  };
}
