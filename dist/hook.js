#!/usr/bin/env node

// src/bin/hook.ts
import { existsSync as existsSync2 } from "node:fs";

// src/core/text.ts
var CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
function oneLine(text, max) {
  const flat = text.replace(CONTROL, " ").replace(/ {2,}/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
}
function localDate(iso) {
  const date = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// src/match/matcher.ts
var STOPWORDS = /* @__PURE__ */ new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "what",
  "why",
  "how",
  "does",
  "can",
  "you",
  "are",
  "was",
  "from",
  "have",
  "will",
  "would",
  "should",
  "could",
  "into",
  "about",
  "there",
  "their",
  "then",
  "than",
  "when",
  "where",
  "which",
  "while",
  "also",
  "just",
  "like",
  "make",
  "need",
  "want",
  "please",
  "help",
  "using",
  "use",
  "get",
  "got",
  "let",
  "our",
  "your",
  "its",
  "not",
  "but",
  "all",
  "any",
  "some",
  "more",
  "most",
  "other",
  "only",
  "same",
  "very",
  "been",
  "being",
  "did",
  "done",
  "here"
]);
var MIN_TERM_LENGTH = 3;
var MAX_TERMS = 20;
var CHOICE_INSTRUCTION = "If one clearly fits the user's request, ask the user before opening it (Open it / Not now / Don't suggest this one again this session) and record the answer with record_choice. If none fits, ignore this note and do not mention it.";
function extractTerms(prompt) {
  const terms = /* @__PURE__ */ new Set();
  for (const token of prompt.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (token.length < MIN_TERM_LENGTH || STOPWORDS.has(token)) continue;
    terms.add(token);
    if (terms.size === MAX_TERMS) break;
  }
  return [...terms];
}
function rankWindows(store, terms) {
  const hits = /* @__PURE__ */ new Map();
  for (const term of terms) {
    for (const { windowId, inEntities } of store.matchTerm(term)) {
      const hit = hits.get(windowId) ?? { score: 0, matchedTerms: [] };
      hit.score += inEntities ? 2 : 1;
      hit.matchedTerms.push(term);
      hits.set(windowId, hit);
    }
  }
  const candidates = [];
  for (const [windowId, hit] of hits) {
    const window = store.getWindow(windowId);
    if (window) candidates.push({ window, ...hit });
  }
  return candidates.sort(
    (a, b) => b.score - a.score || b.window.refreshedAt.localeCompare(a.window.refreshedAt)
  );
}
function findCandidates(store, sessionId, prompt, cfg, promptNo) {
  const states = store.getSessionStates(sessionId);
  return rankWindows(store, extractTerms(prompt)).filter(
    ({ window, score }) => score >= cfg.minScore && window.status === "active" && window.sessionId !== sessionId && window.card.lineage.sourceSessionId !== sessionId && !isHeldBack(states.get(window.id), promptNo)
  ).slice(0, cfg.maxCandidates);
}
function holdUntil(promptNo, prompts) {
  return promptNo + prompts + 1;
}
function isHeldBack(entry, promptNo) {
  if (!entry) return false;
  if (entry.state === "suppressed" || entry.state === "opened") return true;
  return entry.untilPrompt === null || entry.untilPrompt > promptNo;
}
function renderContext(cands, staleness2) {
  const lines = ["[sibyl] Saved context windows that may be relevant to this prompt:"];
  for (const { window } of cands) {
    const { card } = window;
    const moved = staleness2.get(window.id);
    const notes = [
      ...moved ? [`repo moved ${moved} commits since snapshot`] : [],
      // Unknown is not the same as up to date: git failed or ran out of time.
      ...moved == null && card.sources.length > 0 ? ["staleness unknown"] : [],
      ...card.compacted ? ["compacted"] : []
    ];
    const size = `${Math.round(card.tokenSize / 1e3)}K tokens to open`;
    const refreshed = localDate(window.refreshedAt);
    const covers = card.covers.map((item) => oneLine(item, 200)).join("; ");
    lines.push(
      `- ${oneLine(card.name, 64)} (${window.kind}, refreshed ${refreshed}, ${size})${notes.map((note) => `; ${note}`).join("")}`,
      `  Covers: ${oneLine(covers, 500)}`
    );
  }
  lines.push(CHOICE_INSTRUCTION);
  return lines.join("\n");
}

// src/broker/release.ts
async function releaseIncarnation(d, handle, idleBefore = null) {
  const { store, runtime, config } = d;
  const incarnation = store.getIncarnation(handle);
  if (!incarnation || incarnation.status === "released") return false;
  if (!store.markReleased(handle, incarnation.status, idleBefore)) return false;
  if (incarnation.status === "open") {
    try {
      await runtime.discard(incarnation.forkSessionId);
    } catch (error) {
      store.setIncarnationStatus(handle, incarnation.status);
      throw error;
    }
  }
  const owner = incarnation.ownerSessionId;
  const until = holdUntil(store.promptCount(owner), config.cooldownPrompts);
  store.setSessionState(owner, incarnation.windowId, "cooldown", until);
  return true;
}

// src/core/config.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
var DEFAULT_CONFIG = {
  model: "claude-opus-5-5",
  idleMinutes: 60,
  snoozePrompts: 10,
  cooldownPrompts: 5,
  maxCandidates: 3,
  minScore: 3,
  maxAnswerChars: 8e3,
  claudeBin: "claude",
  extraArgs: [],
  timeoutMs: 3e5,
  redactionSupported: true,
  jobTimeoutMinutes: 120,
  jobResultDays: 7,
  jobTurnTimeoutMs: 18e5,
  extraProtectedPaths: []
};
function loadConfig(home) {
  const config = structuredClone(DEFAULT_CONFIG);
  const file = readConfigFile(join(home, "config.json"));
  if (!file) return config;
  const merged = config;
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (sameType(file[key], DEFAULT_CONFIG[key])) {
      merged[key] = file[key];
    }
  }
  return config;
}
function readConfigFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
  }
  return void 0;
}
function sameType(value, fallback) {
  if (Array.isArray(fallback)) {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
  }
  return typeof value === typeof fallback;
}

// src/core/git.ts
import { execFileSync } from "node:child_process";
var GIT_TIMEOUT_MS = 5e3;
function gitToplevel(dir) {
  return git(dir, ["rev-parse", "--show-toplevel"], GIT_TIMEOUT_MS);
}
function commitsSince(repo, commit, timeoutMs = 150) {
  const count = git(
    repo,
    ["rev-list", "--count", "--end-of-options", `${commit}..HEAD`],
    timeoutMs
  );
  return count !== null && /^\d+$/.test(count) ? Number(count) : null;
}
function git(dir, args, timeoutMs) {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      // git's own messages ("not a git repository") must not reach the hook's output.
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return null;
  }
}

// src/core/paths.ts
import { homedir } from "node:os";
import { join as join2 } from "node:path";
function sibylHome(env = process.env) {
  return env.SIBYL_HOME || join2(homedir(), ".sibyl");
}
function indexDbPath(home) {
  return join2(home, "index.db");
}
function isPlainId(id) {
  return /^[\w-]+$/.test(id);
}
function launchStatePath(home, key) {
  if (!isPlainId(key)) throw new Error(`not a plain id: ${key}`);
  return join2(home, "state", "launch", `${key}.json`);
}

// src/index/db.ts
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// src/core/fs.ts
import { chmodSync, mkdirSync, statSync } from "node:fs";
function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 448 });
  makePrivate(dir, 448);
}
function makePrivate(path, mode) {
  try {
    if (statSync(path).mode & 63) chmodSync(path, mode);
  } catch {
  }
}

// src/index/db.ts
var SCHEMA = `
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
function openDb(path) {
  ensurePrivateDir(dirname(path));
  const db = new DatabaseSync(path);
  for (const file of [path, `${path}-wal`, `${path}-shm`]) makePrivate(file, 384);
  db.exec("PRAGMA busy_timeout=2000");
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(SCHEMA);
  return db;
}

// src/index/store.ts
var WINDOW_COLUMNS = "id, kind, status, card_json, session_id, transcript_path, cwd, created_at, refreshed_at";
var IndexStore = class {
  db;
  constructor(db) {
    this.db = db;
  }
  addWindow(w) {
    const { card } = w;
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM windows WHERE name = ?").get(card.name)) {
        throw new Error(`window name already exists: ${card.name}`);
      }
      this.db.prepare(
        `INSERT INTO windows (id, name, collection, kind, status, card_json, session_id,
             transcript_path, cwd, source_session_id, created_at, refreshed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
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
        w.refreshedAt
      );
      this.db.prepare(
        `INSERT INTO windows_fts (window_id, name, key_entities, covers, summary)
           VALUES (?, ?, ?, ?, ?)`
      ).run(w.id, card.name, card.keyEntities.join(" "), card.covers.join(" "), card.summary);
    });
  }
  /** Looks a window up by id first, then by name. */
  getWindow(idOrName) {
    const row = this.db.prepare(`SELECT ${WINDOW_COLUMNS} FROM windows WHERE id = ?`).get(idOrName) ?? this.db.prepare(`SELECT ${WINDOW_COLUMNS} FROM windows WHERE name = ?`).get(idOrName);
    return row && toWindow(row);
  }
  listWindows() {
    return this.windows(`SELECT ${WINDOW_COLUMNS} FROM windows ORDER BY created_at, id`);
  }
  windowsForSourceSession(sourceSessionId) {
    return this.windows(
      `SELECT ${WINDOW_COLUMNS} FROM windows WHERE source_session_id = ? ORDER BY created_at, id`,
      sourceSessionId
    );
  }
  /**
   * Full-text matches for one term across name, key entities, covers and summary. The term is
   * searched as a single quoted phrase (its own double quotes stripped), so FTS5 syntax in it is
   * plain text. `inEntities` says whether the term also hits the window's key entities.
   */
  matchTerm(term) {
    const phrase = `"${term.replaceAll('"', "")}"`;
    const matching = (query) => this.db.prepare("SELECT window_id FROM windows_fts WHERE windows_fts MATCH ?").all(query).map((row) => row.window_id);
    const entityHits = new Set(matching(`key_entities : ${phrase}`));
    return matching(phrase).map((windowId) => ({ windowId, inEntities: entityHits.has(windowId) }));
  }
  /** Counts one more prompt in the session and returns the new count (the first prompt is 1). */
  bumpPrompt(sessionId) {
    const row = this.db.prepare(
      `INSERT INTO session_counters (session_id, prompt_count) VALUES (?, 1)
         ON CONFLICT (session_id) DO UPDATE SET prompt_count = prompt_count + 1
         RETURNING prompt_count`
    ).get(sessionId);
    return row?.prompt_count;
  }
  promptCount(sessionId) {
    const row = this.db.prepare("SELECT prompt_count FROM session_counters WHERE session_id = ?").get(sessionId);
    return row?.prompt_count ?? 0;
  }
  /** The session's per-window states, keyed by window id. */
  getSessionStates(sessionId) {
    const rows = this.db.prepare("SELECT window_id, state, until_prompt FROM session_state WHERE session_id = ?").all(sessionId);
    return new Map(
      rows.map((row) => [
        row.window_id,
        {
          state: row.state,
          untilPrompt: row.until_prompt
        }
      ])
    );
  }
  setSessionState(sessionId, windowId, state, untilPrompt) {
    this.db.prepare(
      `INSERT INTO session_state (session_id, window_id, state, until_prompt) VALUES (?, ?, ?, ?)
         ON CONFLICT (session_id, window_id)
         DO UPDATE SET state = excluded.state, until_prompt = excluded.until_prompt`
    ).run(sessionId, windowId, state, untilPrompt);
  }
  clearSessionState(sessionId, windowId) {
    this.db.prepare("DELETE FROM session_state WHERE session_id = ? AND window_id = ?").run(sessionId, windowId);
  }
  addIncarnation(i) {
    this.db.prepare(
      `INSERT INTO incarnations (handle, window_id, fork_session_id, owner_session_id, cwd,
           status, opened_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      i.handle,
      i.windowId,
      i.forkSessionId,
      i.ownerSessionId,
      i.cwd,
      i.status,
      i.openedAt,
      i.lastUsedAt
    );
  }
  getIncarnation(handle) {
    const row = this.db.prepare("SELECT * FROM incarnations WHERE handle = ?").get(handle);
    return row && toIncarnation(row);
  }
  /** Incarnations matching every filter field given; an empty filter lists them all. */
  listIncarnations(filter) {
    const owner = filter.ownerSessionId ?? null;
    const status = filter.status ?? null;
    return this.db.prepare(
      `SELECT * FROM incarnations
         WHERE (? IS NULL OR owner_session_id = ?) AND (? IS NULL OR status = ?)
         ORDER BY opened_at, handle`
    ).all(owner, owner, status, status).map((row) => toIncarnation(row));
  }
  touchIncarnation(handle, now) {
    this.db.prepare("UPDATE incarnations SET last_used_at = ? WHERE handle = ?").run(now, handle);
  }
  setIncarnationStatus(handle, status) {
    this.db.prepare("UPDATE incarnations SET status = ? WHERE handle = ?").run(status, handle);
  }
  /**
   * Marks the incarnation released if it still has status `from` and, when `idleBefore` is
   * given, was last used before it. One statement, so of two processes releasing the same
   * incarnation only one succeeds, and an incarnation used since the caller looked is kept.
   * Returns whether this call released it.
   */
  markReleased(handle, from, idleBefore = null) {
    const { changes } = this.db.prepare(
      `UPDATE incarnations SET status = 'released'
         WHERE handle = ? AND status = ? AND (? IS NULL OR last_used_at < ?)`
    ).run(handle, from, idleBefore, idleBefore);
    return Number(changes) > 0;
  }
  setForkSessionId(handle, forkSessionId) {
    this.db.prepare("UPDATE incarnations SET fork_session_id = ? WHERE handle = ?").run(forkSessionId, handle);
  }
  addPending(p) {
    this.db.prepare("INSERT INTO pending (id, json, created_at) VALUES (?, ?, ?)").run(p.id, JSON.stringify(p), p.createdAt);
  }
  getPending(id) {
    const row = this.db.prepare("SELECT json FROM pending WHERE id = ?").get(id);
    return row && JSON.parse(row.json);
  }
  /** Every pending registration, oldest first. */
  listPending() {
    return this.db.prepare("SELECT json FROM pending ORDER BY created_at, id").all().map((row) => JSON.parse(row.json));
  }
  deletePending(id) {
    this.db.prepare("DELETE FROM pending WHERE id = ?").run(id);
  }
  windows(sql, ...params) {
    return this.db.prepare(sql).all(...params).map((row) => toWindow(row));
  }
  /** Runs `fn` under a write lock taken up front, so its reads and writes see no other writer. */
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
};
function toWindow(row) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    card: JSON.parse(row.card_json),
    sessionId: row.session_id,
    transcriptPath: row.transcript_path,
    cwd: row.cwd,
    createdAt: row.created_at,
    refreshedAt: row.refreshed_at
  };
}
function toIncarnation(row) {
  return {
    handle: row.handle,
    windowId: row.window_id,
    forkSessionId: row.fork_session_id,
    ownerSessionId: row.owner_session_id,
    cwd: row.cwd,
    status: row.status,
    openedAt: row.opened_at,
    lastUsedAt: row.last_used_at
  };
}

// src/runtime/claude-cli.ts
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmdirSync as rmdirSync3, rmSync as rmSync2 } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir as homedir4 } from "node:os";
import { dirname as dirname2, join as join5 } from "node:path";

// src/isolation/run-env.ts
import {
  chmodSync as chmodSync2,
  lstatSync as lstatSync2,
  mkdirSync as mkdirSync2,
  mkdtempSync,
  readdirSync as readdirSync2,
  readFileSync as readFileSync3,
  realpathSync as realpathSync2,
  rmdirSync as rmdirSync2,
  rmSync,
  statSync as statSync4,
  writeFileSync
} from "node:fs";
import { homedir as homedir2 } from "node:os";
import { posix as posix4 } from "node:path";

// src/isolation/placeholders.ts
import { lstatSync, rmdirSync, unlinkSync } from "node:fs";
import { posix } from "node:path";
var HOME_PLACEHOLDER_PATHS = [
  ".bash_profile",
  ".bashrc",
  ".profile",
  ".zshrc",
  ".bash_aliases",
  ".gitconfig",
  ".netrc",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".bunfig.toml",
  ".pip",
  ".config/pip",
  ".config/gh",
  ".config/glab-cli"
];
var CWD_PLACEHOLDER_PATHS = [
  ".env",
  ".env.development",
  ".env.development.local",
  ".env.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "bunfig.toml",
  ".gitmodules",
  "node_modules/.bin",
  ".claude/agents",
  ".claude/commands"
];
function placeholderNet(roots) {
  const paths = dedupe(roots.flatMap(({ root, paths: paths2 }) => paths2.map((p) => posix.join(root, p))));
  const parents = dedupe(
    roots.flatMap(
      ({ root, paths: paths2 }) => paths2.flatMap((p) => {
        const parts = p.split("/").slice(0, -1);
        return parts.map((_, i) => posix.join(root, ...parts.slice(0, i + 1)));
      })
    )
  ).sort((a, b) => b.split("/").length - a.split("/").length);
  const existed = new Set([...paths, ...parents].filter((path) => lstatOrUndefined(path)));
  return () => {
    const warnings = [];
    const removed = (path) => warnings.push(`removed sandbox placeholder ${path}`);
    for (const path of paths) {
      if (existed.has(path)) continue;
      const stat = lstatOrUndefined(path);
      if (stat?.isFile() && stat.size === 0) {
        if (attempt(() => unlinkSync(path))) removed(path);
      } else if (stat?.isDirectory()) {
        if (attempt(() => rmdirSync(path))) removed(path);
      }
    }
    for (const path of parents) {
      if (existed.has(path) || !lstatOrUndefined(path)?.isDirectory()) continue;
      if (attempt(() => rmdirSync(path))) removed(path);
    }
    return warnings;
  };
}
function attempt(action) {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}
function lstatOrUndefined(path) {
  try {
    return lstatSync(path);
  } catch {
    return void 0;
  }
}
function dedupe(items) {
  return [...new Set(items)];
}

// src/isolation/rules.ts
import { posix as posix2 } from "node:path";
var CREDENTIAL_DIRS = [
  ".ssh",
  ".aws",
  ".config/gh",
  ".gnupg",
  ".kube",
  ".config/gcloud",
  ".azure"
];
var CREDENTIAL_FILES = [
  ".netrc",
  ".git-credentials",
  ".docker/config.json",
  ".npmrc",
  ".pgpass"
];
var RULE = /^(Bash|Read|Edit|Write|WebFetch)(?:\((.*)\))?$/;
var HOST = /^(?:\*\.(?=[^.]+\.))?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i;
function parseRule(raw) {
  const match = RULE.exec(raw);
  const specifier = match?.[2] ?? null;
  if (!match || specifier === "" || specifier !== null && !balanced(specifier)) {
    throw new Error(`invalid rule: ${raw}`);
  }
  const tool = match[1] === "Write" ? "Edit" : match[1];
  return { raw, tool, specifier };
}
function settingsRule(rule) {
  return rule.specifier === null ? rule.tool : `${rule.tool}(${rule.specifier})`;
}
function toolsForRules(rules) {
  const byRule = [
    ["Bash", ["Bash"]],
    ["Edit", ["Edit", "Write"]],
    ["WebFetch", ["WebFetch"]]
  ];
  return byRule.flatMap(([tool, tools]) => rules.some((r) => r.tool === tool) ? tools : []);
}
function domainsForRules(rules) {
  return dedupe2(rules.flatMap((rule) => domainOf(rule) ?? []));
}
function protectedPaths(p) {
  const inHome = (rel) => posix2.join(p.homeDir, rel);
  const paths = [
    inHome(".sibyl"),
    p.sibylHome,
    inHome(".claude"),
    p.claudeConfigDir,
    inHome(".claude.json"),
    ...CREDENTIAL_DIRS.map(inHome),
    ...CREDENTIAL_FILES.map(inHome),
    ...p.projectDirs.map((dir) => posix2.join(dir, ".claude")),
    ...p.extra.map((path) => expandHome(path, p.homeDir))
  ];
  return dedupe2(paths.map((path) => posix2.resolve(p.homeDir, path)));
}
function domainOf(rule) {
  if (rule.tool !== "WebFetch" || !rule.specifier?.startsWith("domain:")) return null;
  const host = rule.specifier.slice("domain:".length);
  return HOST.test(host) ? host : null;
}
function expandHome(path, homeDir) {
  if (path === "~") return homeDir;
  return path.startsWith("~/") ? posix2.join(homeDir, path.slice(2)) : path;
}
function balanced(text) {
  let depth = 0;
  for (const c of text) {
    if (c === "(") depth++;
    else if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}
function dedupe2(items) {
  return [...new Set(items)];
}

// src/isolation/sandbox.ts
import { statSync as statSync2 } from "node:fs";
import { join as join3 } from "node:path";
function detectSandbox(env = process.env, platform = process.platform) {
  if (platform === "darwin") return { available: true, reason: null };
  if (platform !== "linux") {
    return { available: false, reason: `sandbox not supported on ${platform}` };
  }
  if (!onPath("bwrap", env)) return { available: false, reason: "bubblewrap not installed" };
  if (!onPath("socat", env)) return { available: false, reason: "socat not installed" };
  return { available: true, reason: null };
}
function onPath(name, env) {
  const dirs = (env.PATH ?? "").split(":").filter(Boolean);
  return dirs.some((dir) => {
    try {
      const stat = statSync2(join3(dir, name));
      return stat.isFile() && (stat.mode & 73) !== 0;
    } catch {
      return false;
    }
  });
}

// src/isolation/settings.ts
import { readdirSync, readFileSync as readFileSync2, realpathSync, statSync as statSync3 } from "node:fs";
import { posix as posix3 } from "node:path";
var PATH_RULE = /^(Read|Edit|Write)\((.+)\)$/;
var PROJECT_DIR_VAR = /\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR(?!\w)/g;
var SETTINGS_FILES = ["settings.json", "settings.local.json"];
function readSettingsFile(path) {
  let text;
  try {
    text = readFileSync2(path, "utf8");
  } catch (error) {
    const code = error.code;
    if (code === "ENOENT" || code === "ENOTDIR") return void 0;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = void 0;
  }
  if (!isRecord(parsed)) throw new Error(`invalid settings file: ${path}`);
  const permissions = isRecord(parsed.permissions) ? parsed.permissions : {};
  return {
    allow: strings(permissions.allow),
    deny: strings(permissions.deny),
    ask: strings(permissions.ask),
    envKeys: isRecord(parsed.env) ? Object.keys(parsed.env) : [],
    hooks: parsed.hooks,
    disableAllHooks: parsed.disableAllHooks === true
  };
}
function claudeConfigDir(env, homeDir) {
  return env.CLAUDE_CONFIG_DIR ? posix3.resolve(env.CLAUDE_CONFIG_DIR) : posix3.join(homeDir, ".claude");
}
function userSettingsPath(env, homeDir) {
  return posix3.join(claudeConfigDir(env, homeDir), "settings.json");
}
function projectDirs(cwd, top = gitToplevel(cwd)) {
  if (top === null || top === cwd || top === realPath(cwd)) return [cwd];
  return [cwd, top];
}
function absoluteProjectRule(rule, root) {
  const match = PATH_RULE.exec(rule);
  if (!match) return [rule];
  const [, tool, spec] = match;
  if (spec.startsWith("//") || spec === "~" || spec.startsWith("~/")) return [rule];
  const relative = spec.replace(/^\.?\//, "");
  const anchored = (path) => `${tool}(${absolute(posix3.join(root, path))})`;
  const anyDepth = !spec.replace(/\/+$/, "").includes("/");
  return anyDepth ? [anchored(relative), anchored(`**/${relative}`)] : [anchored(relative)];
}
function protectedDenies(p) {
  const rules = [];
  const deny = (path, spelling, pairs) => {
    const real = realPath(path);
    for (const [tool, tail] of pairs) {
      rules.push(`${tool}(${spelling}${tail})`);
      if (real !== path) rules.push(`${tool}(${absolute(real)}${tail})`);
    }
  };
  const both = (tail) => [
    ["Read", tail],
    ["Edit", tail]
  ];
  const inHome = (name) => posix3.join(p.homeDir, name);
  deny(inHome(".sibyl"), "~/.sibyl", both("/**"));
  deny(inHome(".claude"), "~/.claude", both("/**"));
  deny(inHome(".claude.json"), "~/.claude.json", both(""));
  for (const dir of CREDENTIAL_DIRS) deny(inHome(dir), `~/${dir}`, both("/**"));
  for (const file of CREDENTIAL_FILES) deny(inHome(file), `~/${file}`, both(""));
  for (const dir of p.projectDirs) {
    const claude = posix3.join(dir, ".claude");
    deny(claude, absolute(claude), [
      ["Read", "/settings*.json"],
      ["Edit", "/**"]
    ]);
    deny(dir, absolute(dir), [["Edit", "/**/.claude/settings*.json"]]);
  }
  const sibylHome2 = posix3.resolve(p.sibylHome);
  if (sibylHome2 !== inHome(".sibyl")) deny(sibylHome2, absolute(sibylHome2), both("/**"));
  const configDir = posix3.resolve(p.claudeConfigDir);
  if (configDir !== inHome(".claude")) deny(configDir, absolute(configDir), both("/**"));
  for (const entry of p.extra) {
    const path = posix3.resolve(p.homeDir, expandHome2(entry, p.homeDir));
    deny(path, absolute(path), [
      ["Read", ""],
      ["Read", "/**"],
      ["Edit", ""],
      ["Edit", "/**"]
    ]);
  }
  return dedupe3(rules);
}
var MAX_WALK_DIRS = 1e4;
var PRUNED_DIRS = /* @__PURE__ */ new Set([".git", "node_modules"]);
function nestedClaudeDirs(roots, maxDirs = MAX_WALK_DIRS) {
  const found = [];
  const seen = /* @__PURE__ */ new Set();
  const queue = roots.map((root) => posix3.resolve(root));
  let read = 0;
  for (let next = 0; next < queue.length && read < maxDirs; next++) {
    const dir = queue[next];
    if (seen.has(dir)) continue;
    seen.add(dir);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    read++;
    for (const entry of entries) {
      const path = posix3.join(dir, entry.name);
      if (entry.name === ".claude") {
        if (entry.isDirectory() || entry.isSymbolicLink() && isDir(path)) {
          if (!found.includes(path)) found.push(path);
        }
      } else if (entry.isDirectory() && !PRUNED_DIRS.has(entry.name)) {
        queue.push(path);
      }
    }
  }
  return found;
}
function projectHooks(cwd, dirs = projectDirs(cwd), user) {
  if (user?.disableAllHooks) return void 0;
  const layers = [...dirs].reverse().map((dir) => ({
    dir,
    files: SETTINGS_FILES.map((name) => readSettingsFile(posix3.join(dir, ".claude", name)))
  }));
  if (layers.some(({ files }) => files.some((file) => file?.disableAllHooks))) return void 0;
  const merged = {};
  for (const { dir, files } of layers) {
    const hooks = files[0]?.hooks;
    if (!isRecord(hooks)) continue;
    for (const [event, groups] of Object.entries(hooks)) {
      if (!Array.isArray(groups) || groups.length === 0) continue;
      const copied = dir === cwd ? groups : groups.map((group) => withProjectDir(group, dir));
      merged[event] = [...merged[event] ?? [], ...copied];
    }
  }
  return Object.keys(merged).length > 0 ? merged : void 0;
}
function generateSettings(p) {
  const settings = {
    permissions: { allow: p.allow, deny: p.deny },
    autoCompactEnabled: false
  };
  if (p.hooks !== void 0) settings.hooks = p.hooks;
  if (p.sandbox) {
    settings.sandbox = {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: p.domains }
    };
  }
  return settings;
}
function withProjectDir(group, dir) {
  if (!isRecord(group) || !Array.isArray(group.hooks)) return group;
  const hooks = group.hooks.map(
    (hook) => isRecord(hook) && typeof hook.command === "string" ? { ...hook, command: hook.command.replace(PROJECT_DIR_VAR, () => dir) } : hook
  );
  return { ...group, hooks };
}
function absolute(path) {
  return `/${path}`;
}
function realPath(path) {
  const resolved = posix3.resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = posix3.dirname(resolved);
    return parent === resolved ? resolved : posix3.join(realPath(parent), posix3.basename(resolved));
  }
}
function isDir(path) {
  try {
    return statSync3(path).isDirectory();
  } catch {
    return false;
  }
}
function expandHome2(path, homeDir) {
  if (path === "~") return homeDir;
  return path.startsWith("~/") ? posix3.join(homeDir, path.slice(2)) : path;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function strings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
function dedupe3(items) {
  return [...new Set(items)];
}

// src/isolation/run-env.ts
var SCRUBBED_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
  "CLAUDE_CODE_TRANSCRIPT_LOCAL_GC",
  "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
  // Ruling: with it set, Claude Code's per-user temp root stays writable (S1 C9, run SM3).
  "CLAUDE_CODE_TMPDIR"
];
var KEPT_VARS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "CLAUDE_CONFIG_DIR",
  "SIBYL_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR"
];
var CLAUDE_TMP = /^claude(-host)?-\d+$/;
var MAX_RUN_DIR_CHARS = 40;
var RUN_DIR_SUFFIX = "/run-XXXXXX";
function privateTmpRoot(ctx, uid = currentUid(), avoid = []) {
  const root = posix4.join(tmpBase(ctx, avoid), `sibyl-${uid}`);
  if (root.length + RUN_DIR_SUFFIX.length <= MAX_RUN_DIR_CHARS) return root;
  return posix4.join("/tmp", `sibyl-${uid}`);
}
function dataRoot(env = process.env, uid = currentUid()) {
  const ctx = { env, homeDir: homedir2(), home: sibylHome(env) };
  return posix4.join(tmpBase(ctx), `sibyl-data-${uid}`);
}
function makePrivateDir(prefix, ctx, avoid = []) {
  return makeDirUnder(ctx.tmpRoot ?? privateTmpRoot(ctx, void 0, avoid), prefix);
}
function isolationContext(env = process.env, extraProtectedPaths = []) {
  let sandbox;
  return {
    home: sibylHome(env),
    env,
    homeDir: homedir2(),
    sandbox: () => {
      sandbox ??= detectSandbox(env);
      return sandbox;
    },
    extraProtectedPaths
  };
}
function prepareRun(spec, ctx) {
  const cwd = posix4.resolve(spec.cwd);
  const rules = spec.rules.map(parseRule);
  const tools = dedupe4([...spec.tools, ...toolsForRules(rules)]);
  const bash = tools.includes("Bash");
  if (bash) {
    const sandbox = ctx.sandbox();
    if (!sandbox.available) {
      const reason = sandbox.reason ?? "unknown reason";
      throw new Error(`sandbox unavailable (${reason}): Bash rules cannot run`);
    }
  }
  const top = gitToplevel(cwd);
  const dirs = projectDirs(cwd, top);
  const user = readSettingsFile(userSettingsPath(ctx.env, ctx.homeDir));
  const projects = dirs.flatMap(
    (dir2) => SETTINGS_FILES.flatMap((name) => {
      const file = readSettingsFile(posix4.join(dir2, ".claude", name));
      return file ? [{ dir: dir2, file }] : [];
    })
  );
  const hooks = spec.projectHooks ? projectHooks(cwd, dirs, user) : void 0;
  const writes = tools.some((tool) => tool === "Bash" || tool === "Edit" || tool === "Write");
  const claudeDirs = writes ? nestedClaudeDirs(dirs) : [];
  const claudeMd = spec.claudeMd ? claudeMdText(top ?? cwd, cwd, ctx) : "";
  const leftovers = writes ? [posix4.join(cwd, ".claude", ".cc-writes"), posix4.join(cwd, ".claude")].filter(
    (path) => !lstatOrUndefined2(path)
  ) : [];
  const sweep = placeholderNet([
    { root: ctx.homeDir, paths: HOME_PLACEHOLDER_PATHS },
    { root: cwd, paths: CWD_PLACEHOLDER_PATHS }
  ]);
  const dir = makePrivateDir("run-", ctx, dirs);
  const settingsPath = posix4.join(dir, "settings.json");
  const claudeMdPath = posix4.join(dir, "claude-md.txt");
  try {
    const deny = dedupe4([
      // In dontAsk an ask is a refusal, so ask rules are passed as deny rules.
      ...user ? [...user.deny, ...user.ask] : [],
      ...projects.flatMap(
        ({ dir: root, file }) => [...file.deny, ...file.ask].flatMap((rule) => absoluteProjectRule(rule, root))
      ),
      ...protectedDenies({
        homeDir: ctx.homeDir,
        sibylHome: ctx.home,
        claudeConfigDir: claudeConfigDir(ctx.env, ctx.homeDir),
        projectDirs: dirs,
        extra: ctx.extraProtectedPaths
      }),
      ...claudeDirDenies(claudeDirs),
      ...runDirDenies(dir),
      ...dataRootDenies(cwd, ctx.env),
      ...spec.extraDeny ?? []
    ]);
    const settings = generateSettings({
      allow: rules.map(settingsRule),
      deny,
      hooks,
      sandbox: bash,
      domains: domainsForRules(rules)
    });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}
`, { mode: 384 });
    if (claudeMd) writeFileSync(claudeMdPath, claudeMd, { mode: 384 });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const envFiles = [...user ? [user] : [], ...projects.map(({ file }) => file)];
  let cleaned = false;
  return {
    dir,
    args: [
      "--restricted",
      "--tools",
      tools.join(","),
      "--permission-mode",
      "dontAsk",
      "--strict-mcp-config",
      "--settings",
      settingsPath,
      ...claudeMd ? ["--append-system-prompt-file", claudeMdPath] : []
    ],
    env: childEnv(ctx.env, envFiles, dir, spec.compaction ?? "off"),
    tools,
    cleanup() {
      if (cleaned) return [];
      cleaned = true;
      const warnings = [];
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        warnings.push(`could not remove run dir ${dir}: ${errorText(error)}`);
      }
      for (const path of leftovers) {
        try {
          rmdirSync2(path);
        } catch {
        }
      }
      warnings.push(...sweep());
      return warnings;
    }
  };
}
function childEnv(env, files, dir, compaction) {
  const fromSettings = files.flatMap((file) => file.envKeys);
  const drop = /* @__PURE__ */ new Set([
    ...SCRUBBED_VARS,
    ...fromSettings.filter((key) => !KEPT_VARS.includes(key))
  ]);
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !drop.has(key))),
    SIBYL_INCARNATION: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    ...compaction === "off" ? { DISABLE_COMPACT: "1" } : {},
    TMPDIR: dir
  };
}
function runDirDenies(dir) {
  return dedupe4([dir, realPath(dir)]).flatMap((path) => [
    `Edit(/${posix4.join(path, "settings.json")})`,
    `Edit(/${posix4.join(path, "claude-md.txt")})`
  ]);
}
function claudeDirDenies(dirs) {
  return dirs.flatMap((path) => dedupe4([path, realPath(path)]).map((p) => `Edit(/${p}/**)`));
}
function dataRootDenies(cwd, env) {
  const root = dataRoot(env);
  const roots = dedupe4([root, realPath(root)]);
  if (roots.some((r) => within(cwd, r) || within(realPath(cwd), r))) return [];
  return roots.flatMap((r) => {
    const tree = `/${posix4.join(r, "**")}`;
    return [`Read(${tree})`, `Edit(${tree})`];
  });
}
function claudeMdText(top, cwd, ctx) {
  const guarded = protectedPaths({
    homeDir: ctx.homeDir,
    sibylHome: ctx.home,
    claudeConfigDir: claudeConfigDir(ctx.env, ctx.homeDir),
    projectDirs: [],
    extra: ctx.extraProtectedPaths
  }).flatMap((path) => dedupe4([path, realPath(path)]));
  let text = "";
  for (const dir of dirsDown(top, cwd)) {
    const rulesDir = posix4.join(dir, ".claude", "rules");
    const files = [
      posix4.join(dir, "CLAUDE.md"),
      posix4.join(dir, ".claude", "CLAUDE.md"),
      ...markdownIn(rulesDir).map((name) => posix4.join(rulesDir, name))
    ];
    for (const file of files) {
      const content = readMemoryFile(file, guarded);
      if (content !== void 0) text += `# ${posix4.relative(top, file)}
${content}
`;
    }
  }
  return text;
}
function dirsDown(top, cwd) {
  const relative = posix4.relative(top, realPath(cwd));
  if (relative === "") return [top];
  if (relative === ".." || relative.startsWith("../")) return dedupe4([top, cwd]);
  const parts = relative.split("/");
  return [top, ...parts.map((_, i) => posix4.join(top, ...parts.slice(0, i + 1)))];
}
function markdownIn(dir) {
  try {
    return readdirSync2(dir).filter((name) => name.endsWith(".md")).sort();
  } catch {
    return [];
  }
}
function readMemoryFile(file, guarded) {
  try {
    const real = realpathSync2(file);
    if (guarded.some((path) => within(real, path))) return void 0;
    if (!statSync4(real).isFile()) return void 0;
    return readFileSync3(real, "utf8");
  } catch {
    return void 0;
  }
}
function tmpBase(ctx, avoid = []) {
  const base = posix4.resolve(ctx.env.TMPDIR || "/tmp");
  const guarded = [ctx.home, claudeConfigDir(ctx.env, ctx.homeDir), ...avoid].flatMap(
    (dir) => dedupe4([posix4.resolve(dir), realPath(dir)])
  );
  const unsafe = dedupe4([base, realPath(base)]).some(
    (path) => path.split("/").some((segment) => CLAUDE_TMP.test(segment)) || guarded.some((dir) => within(path, dir))
  );
  return unsafe ? "/tmp" : base;
}
function makeDirUnder(root, prefix) {
  let stat = lstatOrUndefined2(root);
  if (!stat) {
    mkdirSync2(root, { recursive: true, mode: 448 });
    stat = lstatSync2(root);
  }
  const unsafe = (why) => new Error(`unsafe temp root ${root}: ${why}`);
  if (stat.isSymbolicLink()) throw unsafe("a symlink");
  if (!stat.isDirectory()) throw unsafe("not a directory");
  const uid = process.getuid?.();
  if (uid !== void 0 && stat.uid !== uid) throw unsafe(`owned by uid ${stat.uid}`);
  if (stat.mode & 63) chmodSync2(root, 448);
  return mkdtempSync(posix4.join(root, prefix));
}
function lstatOrUndefined2(path) {
  try {
    return lstatSync2(path);
  } catch {
    return void 0;
  }
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
function currentUid() {
  return process.getuid?.() ?? 0;
}
function within(path, dir) {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}
function dedupe4(items) {
  return [...new Set(items)];
}

// src/transcript/transcript.ts
import { existsSync, readdirSync as readdirSync3, readFileSync as readFileSync4 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { join as join4 } from "node:path";
function projectsRoot(env = process.env) {
  return join4(env.CLAUDE_CONFIG_DIR || join4(homedir3(), ".claude"), "projects");
}
function findTranscript(sessionId, root = projectsRoot()) {
  if (!isPlainId(sessionId)) return void 0;
  let projects;
  try {
    projects = readdirSync3(root);
  } catch {
    return void 0;
  }
  return projects.map((project) => join4(root, project, `${sessionId}.jsonl`)).find((path) => existsSync(path));
}

// src/runtime/claude-cli.ts
var KILL_GRACE_MS = 5e3;
var STRUCTURED_OUTPUT_FIELD = "structured_output";
var STDERR_TAIL = 500;
var STDERR_KEEP = 8e3;
var SANDBOX_MISSING = "sandbox required but unavailable";
var NO_STRUCTURED_OUTPUT = "error_max_structured_output_retries";
var EXTRA_FLAGS = /* @__PURE__ */ new Map([
  ["--model", "required"],
  ["--fallback-model", "required"],
  ["--effort", "required"],
  ["--max-turns", "required"],
  ["--verbose", "none"],
  ["--debug", "optional"]
]);
var liveGroups = /* @__PURE__ */ new Set();
var ClaudeCliRuntime = class {
  /**
   * `iso` overrides parts of the default `isolationContext()`; tests give a temp home. When the
   * allowlist drops any of `cfg.extraArgs`, one stderr line names the dropped flags, never a value.
   */
  constructor(cfg, spawnFn = spawn, iso = {}) {
    this.cfg = cfg;
    this.spawnFn = spawnFn;
    this.iso = iso;
    const { kept, dropped } = allowedExtraArgs(cfg.extraArgs);
    this.extraArgs = kept;
    if (dropped.length > 0) {
      process.stderr.write(
        `sibyl: config extraArgs: ignored ${dropped.join(", ")} (only ${allowedFlagList()} pass, each with the value it needs)
`
      );
    }
  }
  cfg;
  spawnFn;
  iso;
  sandboxStatus;
  /** The allowlisted part of `cfg.extraArgs`, which every turn appends. */
  extraArgs;
  /**
   * The fork's id is chosen before it runs and passed as `--session-id`, so even a fork killed
   * before it printed its result reports the id its transcript was written under. Forks carry
   * the source's system-prompt snapshot (S1 C8), so no `CLAUDE.md` is appended.
   */
  async fork(o) {
    const id = o.newSessionId ?? randomUUID();
    const result = await this.run({
      ...this.turn(o, false),
      head: [...this.head(o.model), "--resume", o.sessionId, "--fork-session", "--session-id", id],
      sessionId: id
    });
    if (result.sessionId !== o.sessionId) return result;
    return {
      ...result,
      sessionId: "",
      isError: true,
      errorMessage: `the fork reported the source session's id: ${o.sessionId}`,
      errorKind: "failed"
    };
  }
  /**
   * The spike found that `--resume` without `--fork-session` keeps the session id
   * (`resumeKeepsSessionId=ok`). The id is still read from the result, so if a CLI version
   * ever changes it, the caller gets the new id.
   */
  resume(o) {
    return this.run({
      ...this.turn(o, false),
      head: [...this.head(o.model), "--resume", o.sessionId],
      sessionId: o.sessionId
    });
  }
  start(o) {
    const id = o.newSessionId ?? randomUUID();
    return this.run({
      ...this.turn(o, o.claudeMd ?? true),
      head: [...this.head(o.model), "--session-id", id],
      sessionId: id
    });
  }
  /**
   * Runs in a fresh empty dir (S3: nothing is read or written there), removed afterwards. With
   * `--no-session-persistence` nothing is saved, so the result's session id is empty.
   */
  async judge(o) {
    const started = performance.now();
    if (o.signal?.aborted) return failure("aborted", "aborted", "", started);
    const ctx = this.context();
    let dir;
    try {
      dir = makePrivateDir("judge-", ctx);
    } catch (error) {
      return failure(errorText2(error), "failed", "", started);
    }
    try {
      const result = await this.run(
        {
          head: [
            ...this.head(o.model),
            "--no-session-persistence",
            "--system-prompt",
            o.systemPrompt
          ],
          spec: { cwd: dir, tools: [], rules: [], projectHooks: false, claudeMd: false },
          prompt: o.prompt,
          jsonSchema: o.jsonSchema,
          timeoutMs: o.timeoutMs,
          signal: o.signal,
          sessionId: ""
        },
        ctx,
        started
      );
      return { ...result, sessionId: "" };
    } finally {
      rmSync2(dir, { recursive: true, force: true });
    }
  }
  /**
   * Deletes the transcript, the session's side dir beside it, the project dir when that leaves
   * it empty, and the session's `session-env` entry, which a Bash-using session leaves even
   * when its transcript is already gone (S1 Cleanup).
   */
  async discard(sessionId) {
    if (!isPlainId(sessionId)) return;
    const configDir = claudeConfigDir(this.iso.env ?? process.env, this.iso.homeDir ?? homedir4());
    const transcript = findTranscript(sessionId, join5(configDir, "projects"));
    if (transcript) {
      await rm(transcript, { force: true });
      await rm(join5(dirname2(transcript), sessionId), { recursive: true, force: true });
      try {
        rmdirSync3(dirname2(transcript));
      } catch {
      }
    }
    await rm(join5(configDir, "session-env", sessionId), { recursive: true, force: true });
  }
  attachCommand(sessionId, cwd) {
    if (!isPlainId(sessionId)) throw new Error(`not a session id: ${sessionId}`);
    return `cd ${shellQuote(cwd)} && claude --resume ${sessionId}`;
  }
  /** The isolation context for one run: the defaults, read now, under the constructor's `iso`. */
  context() {
    const env = this.iso.env ?? process.env;
    return {
      ...isolationContext(env, this.cfg.extraProtectedPaths),
      // Detected lazily and once: a runtime that only discards (the hook's) never scans PATH.
      sandbox: () => {
        this.sandboxStatus ??= detectSandbox(env);
        return this.sandboxStatus;
      },
      ...this.iso
    };
  }
  head(model) {
    return ["-p", "--output-format", "json", "--model", model ?? this.cfg.model];
  }
  /** The parts of a fork, resume or start turn that do not depend on how it picks its session. */
  turn(o, claudeMd) {
    return {
      spec: {
        cwd: o.cwd,
        tools: o.tools,
        rules: o.rules ?? [],
        projectHooks: o.projectHooks ?? false,
        claudeMd
      },
      prompt: o.prompt,
      jsonSchema: o.jsonSchema,
      timeoutMs: o.timeoutMs,
      signal: o.signal
    };
  }
  /**
   * Prepares the isolated run, runs the child and, however it ended, cleans up after it: the run
   * dir, and any sandbox placeholders it left, which the result lists as warnings. Until a caller
   * shows warnings to the user, each also goes to stderr. A run that cannot be prepared, or whose
   * signal is already aborted, spawns nothing and resolves as an error rather than rejecting.
   */
  async run(t, ctx = this.context(), started = performance.now()) {
    if (t.signal?.aborted) return failure("aborted", "aborted", t.sessionId, started);
    let prepared;
    try {
      prepared = prepareRun(t.spec, ctx);
    } catch (error) {
      const message = errorText2(error);
      const kind = message.startsWith("sandbox unavailable") ? "sandbox-unavailable" : "failed";
      return failure(message, kind, t.sessionId, started);
    }
    let result;
    let warnings;
    try {
      const args = [
        ...t.head,
        ...prepared.args,
        ...t.jsonSchema ? ["--json-schema", JSON.stringify(t.jsonSchema)] : [],
        ...this.extraArgs
      ];
      const exit = await runProcess(this.spawnFn, this.cfg.claudeBin, args, {
        cwd: t.spec.cwd,
        env: prepared.env,
        prompt: t.prompt,
        timeoutMs: t.timeoutMs ?? this.cfg.timeoutMs,
        signal: t.signal
      });
      result = toResult(exit, t.sessionId, elapsed(started));
    } finally {
      warnings = prepared.cleanup();
      for (const warning of warnings) process.stderr.write(`sibyl: ${warning}
`);
    }
    return { ...result, warnings };
  }
};
function allowedExtraArgs(args) {
  const kept = [];
  const dropped = /* @__PURE__ */ new Set();
  const drop = (name) => {
    if (name.startsWith("-")) dropped.add(name);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const takes = EXTRA_FLAGS.get(name);
    if (takes === void 0) {
      drop(name);
      continue;
    }
    if (eq !== -1) {
      if (takes !== "none") kept.push(arg);
      else drop(name);
      continue;
    }
    const next = args[i + 1];
    const value = next !== void 0 && !next.startsWith("-") ? next : void 0;
    if (takes === "required" && value === void 0) {
      drop(name);
      continue;
    }
    kept.push(arg);
    if (takes !== "none" && value !== void 0) {
      kept.push(value);
      i++;
    }
  }
  return { kept, dropped: [...dropped] };
}
function allowedFlagList() {
  const flags = [...EXTRA_FLAGS.keys()];
  return `${flags.slice(0, -1).join(", ")} and ${flags.at(-1)}`;
}
function runProcess(spawnFn, command, args, run) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(command, args, { cwd: run.cwd, env: run.env, detached: true });
    } catch (error) {
      resolve({ kind: "failed", message: errorText2(error) });
      return;
    }
    const group = child.pid;
    if (group !== void 0) liveGroups.add(group);
    let stdout = "";
    let stderr = "";
    let killed;
    let grace;
    let done = false;
    const finish = (exit) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      run.signal?.removeEventListener("abort", onAbort);
      killGroup(child);
      if (group !== void 0) liveGroups.delete(group);
      resolve(exit);
    };
    const kill = (exit) => {
      if (killed || done) return;
      killed = exit;
      signalGroup(child, "SIGTERM");
      grace = setTimeout(() => {
        signalGroup(child, "SIGKILL");
        finish(exit);
      }, KILL_GRACE_MS);
    };
    const timer = setTimeout(
      () => kill({ kind: "killed", reason: "timeout", message: `timed out after ${run.timeoutMs} ms` }),
      run.timeoutMs
    );
    const onAbort = () => kill({ kind: "killed", reason: "aborted", message: "aborted" });
    run.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-STDERR_KEEP);
    });
    child.on("error", (error) => finish(killed ?? { kind: "failed", message: error.message }));
    child.on(
      "close",
      (code, signal) => finish(killed ?? { kind: "closed", code, signal, stdout, stderr })
    );
    child.stdin?.on("error", () => {
    });
    child.stdin?.end(run.prompt);
  });
}
function signalGroup(child, signal) {
  try {
    if (child.pid === void 0) throw new Error("no pid");
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}
function killGroup(child) {
  if (child.pid === void 0) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
  }
}
function toResult(exit, knownSessionId, durationMs) {
  const json = exit.kind === "closed" ? parseObject(exit.stdout) : void 0;
  const text = typeof json?.result === "string" ? json.result : "";
  const usage = asRecord(json?.usage);
  const tokens = (key) => {
    const value = usage?.[key];
    return typeof value === "number" ? value : 0;
  };
  let errorMessage = null;
  let errorKind = null;
  if (exit.kind === "failed") {
    errorMessage = exit.message;
    errorKind = "failed";
  } else if (exit.kind === "killed") {
    errorMessage = exit.message;
    errorKind = exit.reason;
  } else if (exit.code !== 0 || !json || json.is_error === true) {
    errorMessage = exit.stderr.trim().slice(-STDERR_TAIL) || text.trim().slice(-STDERR_TAIL) || `claude exited with ${exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`}`;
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
      output: tokens("output_tokens")
    },
    isError: errorMessage !== null,
    errorMessage,
    errorKind,
    permissionDenials: denials(json?.permission_denials),
    durationMs,
    warnings: []
  };
}
function errorKindOf(json, text, stderr) {
  const full = json?.is_error === true && text.trim() === "Prompt is too long";
  if (json?.terminal_reason === "blocking_limit" || full) return "context-full";
  if (stderr.includes(SANDBOX_MISSING) || text.includes(SANDBOX_MISSING)) {
    return "sandbox-unavailable";
  }
  if (json?.subtype === NO_STRUCTURED_OUTPUT) return "no-structured-output";
  return "failed";
}
function denials(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const denial = asRecord(item);
    return typeof denial?.tool_name === "string" ? [{ tool: denial.tool_name, input: denial.tool_input }] : [];
  });
}
function failure(message, kind, sessionId, started) {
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
    warnings: []
  };
}
function elapsed(started) {
  return Math.round(performance.now() - started);
}
function errorText2(error) {
  return error instanceof Error ? error.message : String(error);
}
function parseObject(text) {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return void 0;
  }
}
function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// src/session/current.ts
import { randomBytes } from "node:crypto";
import { readFileSync as readFileSync5, renameSync, rmSync as rmSync3, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname3 } from "node:path";
function launchKey(env, sessionId) {
  const pid = env.CLAUDE_PID;
  if (pid && /^\d+$/.test(pid)) return `pid-${pid}`;
  return env.CLAUDE_CODE_SESSION_ID || sessionId;
}
function recordLaunch(home, key, info) {
  const path = launchStatePath(home, key);
  ensurePrivateDir(home);
  ensurePrivateDir(dirname3(path));
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync2(tmp, JSON.stringify(info), { mode: 384 });
  renameSync(tmp, path);
}
function forgetLaunch(home, key) {
  rmSync3(launchStatePath(home, key), { force: true });
}

// src/bin/hook.ts
var EVENTS = ["session-start", "user-prompt-submit", "session-end"];
var STALENESS_BUDGET_MS = 100;
async function main() {
  if (process.env.SIBYL_INCARNATION === "1") return;
  const event = process.argv[2];
  if (!isEvent(event)) return;
  const input = parseInput(await readStdin());
  const home = sibylHome();
  try {
    const key = launchKey(process.env, input.sessionId);
    if (event !== "session-end") {
      const { sessionId, transcriptPath, cwd } = input;
      recordLaunch(home, key, { sessionId, transcriptPath, cwd });
    } else if (input.reason !== "clear") {
      forgetLaunch(home, key);
    }
  } catch {
  }
  if (event === "session-start") return;
  const dbPath = indexDbPath(home);
  if (!existsSync2(dbPath)) return;
  const db = openDb(dbPath);
  try {
    const store = new IndexStore(db);
    const config = loadConfig(home);
    if (event === "user-prompt-submit") {
      suggest(store, input, config);
    } else {
      await releaseSession(store, input.sessionId, config);
    }
  } finally {
    db.close();
  }
}
function suggest(store, input, config) {
  const promptNo = store.bumpPrompt(input.sessionId);
  if (input.prompt.startsWith("/")) return;
  const candidates = findCandidates(store, input.sessionId, input.prompt, config, promptNo);
  if (candidates.length === 0) return;
  for (const { window } of candidates) {
    store.setSessionState(
      input.sessionId,
      window.id,
      "cooldown",
      holdUntil(promptNo, config.cooldownPrompts)
    );
  }
  const output = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: renderContext(candidates, staleness(candidates))
    }
  };
  process.stdout.write(JSON.stringify(output));
}
function staleness(candidates) {
  const deadline = performance.now() + STALENESS_BUDGET_MS;
  const moved = /* @__PURE__ */ new Map();
  for (const { window } of candidates) {
    const source = window.card.sources[0];
    const left = Math.floor(deadline - performance.now());
    moved.set(
      window.id,
      source && left > 0 ? commitsSince(source.repo, source.commit, left) : null
    );
  }
  return moved;
}
async function releaseSession(store, sessionId, config) {
  const runtime = new ClaudeCliRuntime(config);
  for (const { handle } of store.listIncarnations({ ownerSessionId: sessionId, status: "open" })) {
    try {
      await releaseIncarnation({ store, runtime, config }, handle);
    } catch {
    }
  }
}
function isEvent(value) {
  return EVENTS.includes(value);
}
async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  return text;
}
function parseInput(text) {
  const raw = JSON.parse(text);
  const { session_id, transcript_path, cwd, prompt, reason } = raw;
  if (typeof session_id !== "string" || typeof transcript_path !== "string" || typeof cwd !== "string") {
    throw new Error("hook input lacks session_id, transcript_path or cwd");
  }
  return {
    sessionId: session_id,
    transcriptPath: transcript_path,
    cwd,
    prompt: typeof prompt === "string" ? prompt : "",
    reason: typeof reason === "string" ? reason : ""
  };
}
main().catch(() => {
});
