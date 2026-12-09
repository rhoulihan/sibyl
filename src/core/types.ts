// Shared types. Later tasks add to this file as they need new types.

export interface SessionInfo {
  sessionId: string;
  transcriptPath: string;
  cwd: string;
}

export interface Source {
  repo: string;
  commit: string;
  paths: string[];
}

export interface CheckQuestion {
  q: string;
  a: string;
}

export interface Card {
  name: string;
  summary: string;
  covers: string[];
  notCovered: string[];
  keyEntities: string[];
  sources: Source[];
  tokenSize: number;
  model: string;
  compacted: boolean;
  preCompactionTokens: number | null;
  checkQuestions: CheckQuestion[];
  lineage: { parentId: string | null; recipe: null; sourceSessionId: string };
  owner: string;
  visibility: "private";
  collection: string;
}

export type WindowStatus = "active" | "stale" | "archived";

export interface WindowRecord {
  id: string;
  kind: "captured";
  status: WindowStatus;
  card: Card;
  sessionId: string;
  transcriptPath: string;
  cwd: string;
  createdAt: string;
  refreshedAt: string;
}

export type IncarnationStatus = "open" | "attached" | "released";

export interface Incarnation {
  handle: string;
  windowId: string;
  forkSessionId: string;
  ownerSessionId: string;
  cwd: string;
  status: IncarnationStatus;
  openedAt: number;
  lastUsedAt: number;
}

export interface Answer {
  answer: string;
  citations: string[];
  confidence: "high" | "medium" | "low";
  outOfScope: boolean;
  truncated: boolean;
}

export interface ScrubFinding {
  type: string;
  count: number;
  preview: string;
}

export type SessionWindowState = "snoozed" | "suppressed" | "cooldown" | "opened";

/** A registration between `begin` and `confirm`: the fork exists, the window does not yet. */
export interface PendingRegistration {
  id: string;
  forkSessionId: string;
  sourceSessionId: string;
  cwd: string;
  card: Card;
  findings: ScrubFinding[];
  createdAt: string;
}
