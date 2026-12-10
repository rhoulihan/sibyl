import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeterEntry } from "../../bench/src/harness/meter";
import { loadState, readJsonl } from "../../bench/src/run/state";
import { PausedError } from "../../bench/src/steps/context";
import { registerWindows, windowName } from "../../bench/src/steps/register";
import { CARD_PROMPT } from "../../src/broker/prompts";
import { makeCard } from "../helpers/windows";
import {
  builtSpecialist,
  registeredWindow,
  removeTestCorpus,
  type StepWorld,
  stepWorld,
} from "./step-fakes";

afterAll(removeTestCorpus);

let w: StepWorld;
beforeEach(() => {
  w = stepWorld("pilot");
});
afterEach(() => w.cleanup());

/** The card a session drafts about itself (`CARD_SCHEMA`). */
const CARD = {
  name: "query-tuning-notes",
  summary: "Studied the tuning ADRs and benchmarked the index strategies.",
  covers: ["index strategies"],
  notCovered: ["payments"],
  keyEntities: ["orders"],
  keyPaths: ["src/db/queries.ts"],
  checkQuestions: [{ q: "Which strategy won?", a: "From the benchmark." }],
};

describe("registerWindows", () => {
  it("registers each specialist once with its fixed name and saves the card; a rerun registers nothing", async () => {
    vi.stubEnv("SIBYL_INCARNATION", "1");
    const source = builtSpecialist(w, "performance");
    const ws = w.l.ws.specialist("performance");
    writeFileSync(join(ws, ".git"), "gitdir: /elsewhere\n");
    w.fake.script("fork", { structured: CARD });
    await registerWindows(w.ctx);

    const [fork] = w.fake.calls;
    expect(fork.method === "fork" && fork.options).toMatchObject({
      sessionId: source,
      cwd: ws,
      prompt: CARD_PROMPT,
      tools: [],
    });
    expect(w.calls.map((c) => [c.role, c.cwd])).toEqual([["register", ws]]);
    const window = w.ctx.store.getWindow(windowName("performance"));
    expect(window).toMatchObject({ cwd: ws, status: "active" });
    expect(window?.card).toMatchObject({
      name: "performance-specialist",
      summary: CARD.summary,
      sources: [],
      lineage: { sourceSessionId: source },
    });
    expect(w.ctx.state.windows.performance).toEqual({
      id: window?.id,
      name: "performance-specialist",
    });
    expect(loadState(w.l.files.state)?.windows).toEqual(w.ctx.state.windows);
    expect(JSON.parse(readFileSync(join(w.l.dirs.cards, "performance.json"), "utf8"))).toEqual(
      window?.card,
    );
    // A model's .git never becomes the card's source.
    expect(existsSync(join(ws, ".git"))).toBe(false);
    const tags = readJsonl<MeterEntry>(w.l.files.usage);
    expect(tags.map((e) => [e.phase, e.id, e.role])).toEqual([
      ["register", "performance", "register"],
    ]);
    expect(tags[0].attempt).toMatch(/^[0-9a-f-]{36}$/);

    const before = w.fake.calls.length;
    await registerWindows(w.ctx);
    expect(w.fake.calls.length).toBe(before);
  });

  it("opens a dir the model made unreadable before it removes the .git inside it (u5)", async () => {
    builtSpecialist(w, "performance");
    const ws = w.l.ws.specialist("performance");
    mkdirSync(join(ws, "locked", ".git"), { recursive: true });
    chmodSync(join(ws, "locked"), 0o000);
    w.fake.script("fork", { structured: CARD });
    await registerWindows(w.ctx);
    expect(existsSync(join(ws, "locked", ".git"))).toBe(false);
    expect(w.ctx.state.windows.performance?.name).toBe("performance-specialist");
  });

  it("adopts a window a killed run confirmed but never saved in the state", async () => {
    const record = registeredWindow(w, "performance");
    w.ctx.state.windows = {};
    await registerWindows(w.ctx);
    expect(w.fake.calls).toEqual([]);
    expect(w.ctx.state.windows.performance).toEqual({ id: record.id, name: record.card.name });
    expect(existsSync(join(w.l.dirs.cards, "performance.json"))).toBe(true);
  });

  it("cancels a registration a killed run left pending, discarding its fork", async () => {
    const source = builtSpecialist(w, "performance");
    w.ctx.store.addPending({
      id: "pend_old",
      forkSessionId: "fork-old",
      sourceSessionId: source,
      cwd: w.l.ws.specialist("performance"),
      card: makeCard(),
      findings: [],
      createdAt: "2026-12-09T10:00:00.000Z",
    });
    w.fake.script("fork", { structured: CARD });
    await registerWindows(w.ctx);
    expect(w.fake.discarded).toContain("fork-old");
    expect(w.ctx.store.listPending()).toEqual([]);
    expect(w.ctx.state.windows.performance?.name).toBe("performance-specialist");
  });

  it("a usage limit while the card is drafted pauses and registers nothing", async () => {
    builtSpecialist(w, "performance");
    w.fake.script("fork", {
      isError: true,
      errorKind: "failed",
      errorMessage: "Claude AI usage limit reached|1765000000",
    });
    await expect(registerWindows(w.ctx)).rejects.toBeInstanceOf(PausedError);
    expect(w.ctx.state.windows).toEqual({});
    expect(w.ctx.store.listWindows()).toEqual([]);
  });

  it("refuses to register a specialist that is not built", async () => {
    await expect(registerWindows(w.ctx)).rejects.toThrow(/performance specialist is not built/);
  });
});
