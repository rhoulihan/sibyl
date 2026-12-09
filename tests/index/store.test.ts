import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Card, Incarnation, PendingRegistration, WindowRecord } from "../../src/core/types";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    name: "billing",
    summary: "How the billing service charges customers.",
    covers: ["invoice generation"],
    notCovered: ["tax"],
    keyEntities: ["Invoice"],
    sources: [{ repo: "/repo", commit: "abc123", paths: ["src/billing.ts"] }],
    tokenSize: 120000,
    model: "claude-opus-5-5",
    compacted: false,
    preCompactionTokens: null,
    checkQuestions: [{ q: "Where are invoices built?", a: "src/billing.ts" }],
    lineage: { parentId: null, recipe: null, sourceSessionId: "src-1" },
    owner: "rick",
    visibility: "private",
    collection: "default",
    ...overrides,
  };
}

function makeWindow(id: string, card: Partial<Card> = {}): WindowRecord {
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
  };
}

function makeIncarnation(handle: string, ownerSessionId: string, status: Incarnation["status"]) {
  return {
    handle,
    windowId: "win_1",
    forkSessionId: `fork-${handle}`,
    ownerSessionId,
    cwd: "/repo",
    status,
    openedAt: 1000,
    lastUsedAt: 1000,
  } satisfies Incarnation;
}

const byWindowId = (a: { windowId: string }, b: { windowId: string }) =>
  a.windowId.localeCompare(b.windowId);

const lineage = (sourceSessionId: string) => ({ parentId: null, recipe: null, sourceSessionId });

/** Ids in sorted order: the store does not promise any listing order. */
const ids = (records: Array<{ id: string }>) => records.map((r) => r.id).sort();

describe("IndexStore", () => {
  let dir: string;
  let db: DatabaseSync;
  let store: IndexStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sibyl-store-"));
    db = openDb(join(dir, "nested", "index.db"));
    store = new IndexStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("windows", () => {
    it("round-trips a window by id and by name", () => {
      const window = makeWindow("win_1");
      store.addWindow(window);

      expect(store.getWindow("win_1")).toEqual(window);
      expect(store.getWindow("billing")).toEqual(window);
      expect(store.getWindow("nope")).toBeUndefined();
      expect(store.listWindows()).toEqual([window]);
    });

    it("rejects a duplicate name and leaves no trace of the rejected window", () => {
      store.addWindow(makeWindow("win_1", { covers: ["invoice generation"] }));

      expect(() => store.addWindow(makeWindow("win_2", { covers: ["payout schedule"] }))).toThrow(
        "window name already exists: billing",
      );
      expect(ids(store.listWindows())).toEqual(["win_1"]);
      expect(store.matchTerm("payout")).toEqual([]);
    });

    it("lists the windows saved from one source session", () => {
      store.addWindow(makeWindow("win_1", { name: "a", lineage: lineage("src-1") }));
      store.addWindow(makeWindow("win_2", { name: "b", lineage: lineage("src-2") }));
      store.addWindow(makeWindow("win_3", { name: "c", lineage: lineage("src-1") }));

      expect(ids(store.windowsForSourceSession("src-1"))).toEqual(["win_1", "win_3"]);
      expect(store.windowsForSourceSession("src-9")).toEqual([]);
    });
  });

  describe("matchTerm", () => {
    beforeEach(() => {
      store.addWindow(
        makeWindow("win_a", {
          name: "refund-flow",
          covers: ["refund ledger", "chargebacks"],
          keyEntities: ["Refund", "Ledger"],
        }),
      );
      store.addWindow(
        makeWindow("win_b", {
          name: "disputes",
          summary: "How customer refund disputes are handled.",
          covers: ["dispute intake"],
          keyEntities: ["Dispute"],
        }),
      );
      store.addWindow(
        makeWindow("win_c", {
          name: "deploys",
          summary: "Release pipeline.",
          covers: ["canary rollout"],
          keyEntities: ["Payout"],
        }),
      );
    });

    it("stems the term and flags whether it hit the key entities", () => {
      expect(store.matchTerm("refunds").sort(byWindowId)).toEqual([
        { windowId: "win_a", inEntities: true },
        { windowId: "win_b", inEntities: false },
      ]);
    });

    it("searches the window name", () => {
      expect(store.matchTerm("deploys")).toEqual([{ windowId: "win_c", inEntities: false }]);
    });

    it("strips double quotes from the term instead of throwing", () => {
      expect(store.matchTerm('pay"out')).toEqual([{ windowId: "win_c", inEntities: true }]);
      expect(store.matchTerm('"')).toEqual([]);
    });

    it("treats FTS5 operators in the term as plain text", () => {
      expect(() => store.matchTerm("refund OR NOT *")).not.toThrow();
      expect(store.matchTerm("canary:rollout")).toEqual([{ windowId: "win_c", inEntities: false }]);
    });
  });

  describe("prompt counters", () => {
    it("counts prompts per session, starting at 1", () => {
      expect(store.promptCount("s1")).toBe(0);
      expect(store.bumpPrompt("s1")).toBe(1);
      expect(store.bumpPrompt("s1")).toBe(2);
      expect(store.bumpPrompt("s2")).toBe(1);
      expect(store.promptCount("s1")).toBe(2);
      expect(store.promptCount("s2")).toBe(1);
    });
  });

  describe("session state", () => {
    it("sets, overwrites, reads and clears per-session window state", () => {
      store.setSessionState("s1", "win_1", "snoozed", 12);
      store.setSessionState("s1", "win_2", "suppressed", null);
      store.setSessionState("s2", "win_1", "opened", null);
      store.setSessionState("s1", "win_1", "cooldown", 20);

      expect(store.getSessionStates("s1")).toEqual(
        new Map([
          ["win_1", { state: "cooldown", untilPrompt: 20 }],
          ["win_2", { state: "suppressed", untilPrompt: null }],
        ]),
      );

      store.clearSessionState("s1", "win_1");
      expect(store.getSessionStates("s1")).toEqual(
        new Map([["win_2", { state: "suppressed", untilPrompt: null }]]),
      );
      expect(store.getSessionStates("s2")).toEqual(
        new Map([["win_1", { state: "opened", untilPrompt: null }]]),
      );
      expect(store.getSessionStates("s9")).toEqual(new Map());
    });
  });

  describe("incarnations", () => {
    const mine = makeIncarnation("inc_1", "s1", "open");
    const mineReleased = makeIncarnation("inc_2", "s1", "released");
    const theirs = makeIncarnation("inc_3", "s2", "open");

    beforeEach(() => {
      store.addIncarnation(mine);
      store.addIncarnation(mineReleased);
      store.addIncarnation(theirs);
    });

    it("round-trips an incarnation by handle", () => {
      expect(store.getIncarnation("inc_1")).toEqual(mine);
      expect(store.getIncarnation("nope")).toBeUndefined();
    });

    it("lists by owner, by status, by both, or all", () => {
      const handles = (filter: Parameters<IndexStore["listIncarnations"]>[0]) =>
        store
          .listIncarnations(filter)
          .map((i) => i.handle)
          .sort();
      expect(handles({ ownerSessionId: "s1" })).toEqual(["inc_1", "inc_2"]);
      expect(handles({ status: "open" })).toEqual(["inc_1", "inc_3"]);
      expect(handles({ ownerSessionId: "s1", status: "open" })).toEqual(["inc_1"]);
      expect(handles({})).toEqual(["inc_1", "inc_2", "inc_3"]);
    });

    it("touches and changes status", () => {
      store.touchIncarnation("inc_1", 5000);
      store.setIncarnationStatus("inc_1", "attached");

      expect(store.getIncarnation("inc_1")).toEqual({
        ...mine,
        lastUsedAt: 5000,
        status: "attached",
      });
      expect(store.getIncarnation("inc_3")).toEqual(theirs);
    });

    it("changes the fork session id", () => {
      store.setForkSessionId("inc_1", "fork-renewed");

      expect(store.getIncarnation("inc_1")).toEqual({ ...mine, forkSessionId: "fork-renewed" });
      expect(store.getIncarnation("inc_3")).toEqual(theirs);
    });
  });

  describe("pending registrations", () => {
    it("adds, reads and deletes a pending registration", () => {
      const pending: PendingRegistration = {
        id: "pend_1",
        forkSessionId: "fork-1",
        sourceSessionId: "src-1",
        cwd: "/repo",
        card: makeCard(),
        findings: [{ type: "github-token", count: 1, preview: "ghp_…****" }],
        createdAt: "2026-12-08T10:00:00.000Z",
      };
      store.addPending(pending);

      expect(store.getPending("pend_1")).toEqual(pending);
      store.deletePending("pend_1");
      expect(store.getPending("pend_1")).toBeUndefined();
    });
  });
});

describe("openDb", () => {
  let dir: string;
  let path: string;
  const open: DatabaseSync[] = [];

  const connect = () => {
    const db = openDb(path);
    open.push(db);
    return db;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sibyl-db-"));
    path = join(dir, "index.db");
  });

  afterEach(() => {
    for (const db of open.splice(0)) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("turns on WAL and a 2 s busy timeout", () => {
    const db = connect();
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(2000);
  });

  it("lets two connections on the same file both write", () => {
    const a = new IndexStore(connect());
    const b = new IndexStore(connect());

    a.addWindow(makeWindow("win_1", { name: "one" }));
    b.addWindow(makeWindow("win_2", { name: "two" }));
    a.bumpPrompt("s1");
    b.bumpPrompt("s1");

    expect(ids(b.listWindows())).toEqual(["win_1", "win_2"]);
    expect(b.promptCount("s1")).toBe(2);
  });

  it("waits for another writer's lock instead of failing with SQLITE_BUSY", async () => {
    const store = new IndexStore(connect());
    const holdMs = 400;
    const holder = new Worker(
      `const { DatabaseSync } = require("node:sqlite");
       const { parentPort, workerData } = require("node:worker_threads");
       const db = new DatabaseSync(workerData.path);
       db.exec("BEGIN IMMEDIATE");
       db.exec("INSERT INTO session_counters (session_id, prompt_count) VALUES ('worker', 1)");
       parentPort.postMessage("locked");
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
       db.exec("COMMIT");
       db.close();`,
      { eval: true, workerData: { path, holdMs } },
    );
    const exited = new Promise((resolve) => holder.once("exit", resolve));
    await new Promise((resolve) => holder.once("message", resolve));

    const started = Date.now();
    expect(store.bumpPrompt("main")).toBe(1);
    expect(Date.now() - started).toBeGreaterThan(100);
    expect(store.promptCount("worker")).toBe(1);
    await exited;
  });
});
