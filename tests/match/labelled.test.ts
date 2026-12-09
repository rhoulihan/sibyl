import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/config";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";
import { findCandidates } from "../../src/match/matcher";
import { fixtureCards, makeWindow } from "../helpers/windows";

interface Labelled {
  prompt: string;
  /** The window that should be suggested first, or null when nothing should be suggested. */
  expect: string | null;
}

const LABELLED: Labelled[] = JSON.parse(
  readFileSync(new URL("../fixtures/match/prompts.json", import.meta.url), "utf8"),
);
const UNRELATED = LABELLED.filter((p) => p.expect === null);
const RELATED = LABELLED.filter((p) => p.expect !== null);

/** The share of related prompts whose expected window must come first. */
const MIN_HIT_RATE = 0.8;

// The labelled set is how minScore and the stopwords are tuned (docs/spike-findings.md).
describe("labelled prompt set with the default config", () => {
  let tmp: string;
  let db: DatabaseSync;
  let store: IndexStore;

  const suggest = (prompt: string) =>
    findCandidates(store, "labelled-session", prompt, DEFAULT_CONFIG, 1).map(
      (c) => c.window.card.name,
    );

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "sibyl-labelled-"));
    db = openDb(join(tmp, "index.db"));
    store = new IndexStore(db);
    fixtureCards().forEach((card, i) => {
      store.addWindow(makeWindow(`win_${i}`, card));
    });
  });

  afterAll(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("has at least 20 prompts, 8 of them unrelated, over the five fixture cards", () => {
    expect(LABELLED.length).toBeGreaterThanOrEqual(20);
    expect(UNRELATED.length).toBeGreaterThanOrEqual(8);
    expect(store.listWindows()).toHaveLength(5);
  });

  it.each(UNRELATED.map((p) => [p.prompt]))("suggests nothing for %j", (prompt) => {
    expect(suggest(prompt)).toEqual([]);
  });

  it(`puts the expected window first for at least ${MIN_HIT_RATE * 100}% of related prompts`, () => {
    const misses = RELATED.filter((p) => suggest(p.prompt)[0] !== p.expect).map((p) => ({
      prompt: p.prompt,
      expected: p.expect,
      got: suggest(p.prompt),
    }));
    const hitRate = (RELATED.length - misses.length) / RELATED.length;
    expect(hitRate, JSON.stringify(misses, null, 2)).toBeGreaterThanOrEqual(MIN_HIT_RATE);
  });
});
