import { readFileSync } from "node:fs";
import type { Card, WindowRecord } from "../../src/core/types";

/**
 * A complete card whose default text matches no test prompt, so each test's own fields decide
 * what matches; `overrides` replaces any field.
 */
export function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    name: "untitled",
    summary: "Notes from a saved session.",
    covers: ["notes"],
    notCovered: [],
    keyEntities: [],
    sources: [{ repo: "/repo", commit: "abc123", paths: [] }],
    tokenSize: 410000,
    model: "claude-opus-5-5",
    compacted: false,
    preCompactionTokens: null,
    checkQuestions: [],
    lineage: { parentId: null, recipe: null, sourceSessionId: "src-1" },
    owner: "rick",
    visibility: "private",
    collection: "default",
    ...overrides,
  };
}

/** An active captured window holding `makeCard(card)`; `overrides` replaces any window field. */
export function makeWindow(
  id: string,
  card: Partial<Card> = {},
  overrides: Partial<WindowRecord> = {},
): WindowRecord {
  return {
    id,
    kind: "captured",
    status: "active",
    card: makeCard(card),
    sessionId: `fork-${id}`,
    transcriptPath: `/projects/x/fork-${id}.jsonl`,
    cwd: "/repo",
    createdAt: "2026-12-08T10:00:00.000Z",
    refreshedAt: "2026-12-08T10:00:00.000Z",
    ...overrides,
  };
}

/** The matcher fields of the five labelled-set cards in tests/fixtures/match/cards.json. */
export function fixtureCards(): Partial<Card>[] {
  return JSON.parse(
    readFileSync(new URL("../fixtures/match/cards.json", import.meta.url), "utf8"),
  ) as Partial<Card>[];
}
