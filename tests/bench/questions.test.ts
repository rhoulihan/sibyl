import { describe, expect, it } from "vitest";
import { makeRng } from "../../bench/src/core/rng";
import { DEFAULT_SEED, SHORT, SPECIALISTS } from "../../bench/src/core/types";
import { KB_BUILDERS } from "../../bench/src/kb/index";
import { buildQuestions, R_QUESTIONS } from "../../bench/src/questions";
import { buildWorld } from "../../bench/src/world/world";

const w = buildWorld(DEFAULT_SEED);
const qs = buildQuestions(w);
const q = (id: string) => {
  const found = qs.find((x) => x.id === id);
  if (!found) throw new Error(`no question ${id}`);
  return found;
};

/** The pinned K and T facts per specialist, in question order. */
const PINNED: Record<string, string[]> = {
  "perf-K": ["perf.k.pool-size", "perf.k.stmt-timeout", "perf.k.in-list-max"],
  "perf-T": ["perf.t.winner", "perf.t.edge-failure", "perf.t.p95-partial"],
  "rel-K": ["rel.k.retry-budget", "rel.k.escalation-timeout", "rel.k.pm-root-cause"],
  "rel-T": ["rel.t.failing-runs", "rel.t.renewal-limit", "rel.t.cause-shard"],
  "data-K": ["data.k.status-enum", "data.k.renamed-column", "data.k.retention-days"],
  "data-T": ["data.t.failing-row", "data.t.error-code", "data.t.rows-rewritten"],
  "int-K": ["int.k.rate-limit", "int.k.api-version", "int.k.batch-max"],
  "int-T": ["int.t.truncating-client", "int.t.truncation", "int.t.negotiated-versions"],
};

describe("the question set", () => {
  it("48 questions: K3 T3 R2 per specialist and X01..X16", () => {
    expect(qs.length).toBe(48);
    const ids = SPECIALISTS.flatMap((s) =>
      ["K1", "K2", "K3", "T1", "T2", "T3", "R1", "R2"].map((k) => `${SHORT[s]}-${k}`),
    );
    const xs = Array.from({ length: 16 }, (_, i) => `X${String(i + 1).padStart(2, "0")}`);
    expect(qs.map((x) => x.id)).toEqual([...ids, ...xs]);
    for (const s of SPECIALISTS) {
      const own = qs.filter((x) => x.type !== "X" && x.specialists[0] === s);
      expect(own.map((x) => x.type).join("")).toBe("KKKTTTRR");
      for (const x of own) expect(x.specialists).toEqual([s]);
    }
    expect(qs.filter((x) => x.type === "X").length).toBe(16);
  });

  it("K and T expected answers are their facts' values; X's are the bridges'; R's are null", () => {
    for (const [key, ids] of Object.entries(PINNED)) {
      ids.forEach((factId, i) => {
        const question = q(`${key}${i + 1}`);
        expect(question.type).toBe(key.endsWith("K") ? "K" : "T");
        if (question.id === "perf-T1" || question.id === "data-K1") return;
        expect(question.factIds).toEqual([factId]);
        expect(question.expected).toBe(w.fact(factId).value);
      });
    }
    // Named exceptions: perf-T1 is the winner and its p95; data-K1 names the open statuses.
    const winner = w.params.perf.winner;
    expect(q("perf-T1").factIds).toEqual(["perf.t.winner", `perf.t.p95-${winner}`]);
    expect(q("perf-T1").expected).toBe(
      `${w.fact("perf.t.winner").value}, p95 ${w.fact(`perf.t.p95-${winner}`).value}`,
    );
    const k1 = q("data-K1");
    expect(k1.factIds).toEqual(["data.k.status-enum"]);
    expect(k1.expected).toContain(w.fact("data.k.status-enum").value);
    for (const s of w.params.data.openStatuses.value) expect(k1.expected).toContain(s);

    w.bridges.forEach((b, i) => {
      const x = qs[32 + i];
      expect(x.id).toBe(b.id);
      expect(x.type).toBe("X");
      expect(x.question).toBe(b.question);
      expect(x.expected).toBe(b.expected);
      expect(x.factIds).toEqual(b.factIds);
      expect(x.specialists).toEqual(b.factIds.map((id) => w.fact(id).specialist));
    });
    for (const x of qs.filter((y) => y.type === "R")) {
      expect(x.expected).toBeNull();
      expect(x.factIds).toEqual([]);
      expect(x.question).toBe(R_QUESTIONS[x.id]);
    }
  });

  it("X specialists follow the pinned pair table", () => {
    const pairs = qs
      .filter((x) => x.type === "X")
      .map((x) => x.specialists.map((s) => SHORT[s]).join("-"));
    expect(pairs).toEqual([
      ...Array(3).fill("perf-data"),
      ...Array(3).fill("perf-rel"),
      ...Array(2).fill("perf-int"),
      ...Array(3).fill("rel-data"),
      ...Array(2).fill("rel-int"),
      ...Array(3).fill("data-int"),
    ]);
  });

  it("X expected answers state both facts' values, so a guessed yes or no cannot match", () => {
    for (const x of qs.filter((y) => y.type === "X")) {
      for (const id of x.factIds)
        expect(x.expected, `${x.id} lacks ${id}`).toContain(w.fact(id).value);
      expect(x.expected?.length ?? 0).toBeGreaterThan(40);
    }
  });

  it("pins the R question texts", () => {
    expect(R_QUESTIONS).toEqual({
      "perf-R1":
        "In the performance work on the customer-orders lookup, which index strategy was benchmarked first, and what evidence ruled it out?",
      "perf-R2":
        "Before benchmarking, which index strategy did the performance work predict would win, and on what evidence? Did the benchmark bear that prediction out?",
      "rel-R1":
        "What was the first hypothesis for why test/fulfilment-retry.test.ts fails intermittently, and was it right? If not, what evidence showed it wrong?",
      "rel-R2":
        "Which past postmortem did the reliability work find most similar to the flaky fulfilment test's cause, and what similarity did it cite?",
      "data-R1":
        "Before migration 0042 was run, what did the data work predict could make it fail, and what actually failed?",
      "data-R2":
        "What fix for migration 0042 did the data work recommend, and what reason did it give for that rather than deleting or skipping the row?",
      "int-R1":
        "Before the clients were evaluated, which Ferrolink client did the integrations work predict would be safer, and on what evidence?",
      "int-R2":
        "Which Ferrolink client did the integrations work recommend, and what evidence decided it?",
    });
  });

  it("no question text contains its expected value, or any fact's value or evidence", () => {
    for (const x of qs) {
      if (x.expected !== null) expect(x.question.includes(x.expected), x.id).toBe(false);
      for (const f of w.facts) {
        expect(x.question.includes(f.value), `${x.id} names ${f.id}'s value`).toBe(false);
        expect(x.question.includes(f.evidence), `${x.id} names ${f.id}'s evidence`).toBe(false);
      }
    }
  });

  it("no T question is answerable from the KB: its expected answer is written in no KB file", () => {
    const kbText = SPECIALISTS.map((s) =>
      [...KB_BUILDERS[s](w, makeRng(w.seed).fork(`kb/${s}`)).values()].join("\n"),
    ).join("\n");
    for (const x of qs.filter((y) => y.type === "T")) {
      expect(kbText.includes(x.expected ?? ""), x.id).toBe(false);
      for (const id of x.factIds) expect(kbText.includes(w.fact(id).evidence), id).toBe(false);
    }
    // The KB's diagnosis hints give a mechanism, never these: the T questions ask for numbers the
    // tools print (int-T1's client name is the one identifier answer, exempt by name).
    for (const id of ["perf-T2", "rel-T2", "rel-T3", "data-T2", "data-T3", "int-T2"]) {
      expect(q(id).expected, id).toMatch(/\d/);
    }
  });

  it("is identical for the same seed", () => {
    expect(buildQuestions(buildWorld(DEFAULT_SEED))).toEqual(qs);
  });
});
