import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensurePrivateDir, makePrivate } from "../core/fs";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS windows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  collection TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  card_json TEXT NOT NULL,
  session_id TEXT NOT NULL,
  transcript_path TEXT NOT NULL,
  cwd TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  refreshed_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS windows_fts USING fts5(
  window_id UNINDEXED, name, key_entities, covers, summary, tokenize='porter unicode61'
);
CREATE TABLE IF NOT EXISTS incarnations (
  handle TEXT PRIMARY KEY,
  window_id TEXT NOT NULL,
  fork_session_id TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  status TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS session_state (
  session_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  state TEXT NOT NULL,
  until_prompt INTEGER,
  PRIMARY KEY (session_id, window_id)
);
CREATE TABLE IF NOT EXISTS session_counters (
  session_id TEXT PRIMARY KEY,
  prompt_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pending (
  id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/**
 * Opens (creating if needed) the index database at `path`. The hook and the MCP server each hold
 * a connection, so WAL lets readers run beside a writer and the busy timeout makes a writer wait
 * for the other's lock instead of failing. The index holds every card, so its directory and
 * files are this user's only.
 */
export function openDb(path: string): DatabaseSync {
  ensurePrivateDir(dirname(path));
  const db = new DatabaseSync(path);
  // Before the WAL switch: SQLite gives the -wal and -shm files the database file's mode.
  for (const file of [path, `${path}-wal`, `${path}-shm`]) makePrivate(file, 0o600);
  // Set the timeout first so the WAL switch and schema creation also wait out a busy lock.
  db.exec("PRAGMA busy_timeout=2000");
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(SCHEMA);
  return db;
}
