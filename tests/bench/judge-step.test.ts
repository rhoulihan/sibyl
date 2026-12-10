import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Arm, Question } from "../../bench/src/core/types";
import type { MeterEntry } from "../../bench/src/harness/meter";
import {
  type AnswerRecord,
  appendJsonl,
  type GradeRecord,
  type RTruth,
  readJsonl,
} from "../../bench/src/run/state";
import { expectedHash } from "../../bench/src/score/expected";
import {
  CALIBRATION,
  type CalibrationItem,
  calibrateJudge,
  judgeAll,
  judgeFinished,
} from "../../bench/src/steps/judge";
import type { JudgeOptions, RunResult } from "../../src/runtime/types";
import { type GradeValue, JUDGE_PROMPT } from "../../src/verify/judge";
import { removeTestCorpus, type StepWorld, stepWorld } from "./step-fakes";

afterAll(removeTestCorpus);

let w: StepWorld;
beforeEach(() => {
  w = stepWorld("pilot");
});
afterEach(() => w.cleanup());

type Sent = { id: string; question: string; expected: string; candidate: string };

/** The items of a judge call, parsed from its message (one JSON object per line). */
const sentItems = (prompt: string): Sent[] =>
  prompt
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line.trim().replace(/,$/, "")) as Sent);

const USAGE = { input: 1, cacheRead: 0, cacheCreation: 0, output: 1 };

/**
 * Replaces the fake's judge: each call is answered by `decide`, from its items; it may return a
 * whole result instead (a failure, an invalid reply).
 */
function judgeWith(decide: (items: Sent[], call: number) => Partial<RunResult> | GradeValue[]) {
  const calls: JudgeOptions[] = [];
  w.fake.judge = async (o: JudgeOptions): Promise<RunResult> => {
    calls.push(o);
    const items = sentItems(o.prompt);
    const out = decide(items, calls.length);
    const base: RunResult = {
      sessionId: "",
      text: "",
      structured: null,
      usage: USAGE,
      isError: false,
      errorMessage: null,
      errorKind: null,
      permissionDenials: [],
      durationMs: 10,
      warnings: [],
    };
    if (!Array.isArray(out)) return { ...base, ...out };
    return {
      ...base,
      structured: {
        grades: items.map((item, i) => ({ id: item.id, grade: out[i], reason: `r${item.id}` })),
      },
    };
  };
  return calls;
}

const label = (c: CalibrationItem) => c.label;

describe("judge calibration", () => {
  it("the committed set: 6 items, 3 match, 2 partial, 1 miss", () => {
    expect(CALIBRATION).toHaveLength(6);
    expect(CALIBRATION.map(label).sort()).toEqual([
      "match",
      "match",
      "match",
      "miss",
      "partial",
      "partial",
    ]);
    for (const item of CALIBRATION) {
      expect(Object.keys(item).sort()).toEqual([
        "candidate",
        "expected",
        "id",
        "label",
        "question",
      ]);
    }
  });

  it("calibration passes on agreeing grades and names the disagreeing item otherwise", async () => {
    const byCandidate = new Map(CALIBRATION.map((c) => [c.candidate, c.label]));
    const calls = judgeWith((items) =>
      items.map((i) => {
        // A 3-way slip that is still binary-correct (partial for miss) passes.
        const l = byCandidate.get(i.candidate) as GradeValue;
        return l === "miss" ? "partial" : l;
      }),
    );
    await calibrateJudge(w.ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].systemPrompt).toBe(JUDGE_PROMPT);
    const saved = JSON.parse(readFileSync(w.l.files.calibration, "utf8"));
    expect(saved.pass).toBe(true);
    expect(saved.items).toHaveLength(6);
    expect(readJsonl<MeterEntry>(w.l.files.usage).map((e) => e.phase)).toEqual(["calibrate"]);

    // One match graded partial: that item is named.
    const slip = CALIBRATION.find((c) => c.label === "match") as CalibrationItem;
    judgeWith((items) =>
      items.map((i) =>
        i.candidate === slip.candidate ? "partial" : (byCandidate.get(i.candidate) as GradeValue),
      ),
    );
    await expect(calibrateJudge(w.ctx)).rejects.toThrow(`judge calibration failed: ${slip.id}`);
    expect(JSON.parse(readFileSync(w.l.files.calibration, "utf8")).pass).toBe(false);

    // A non-match graded match is named too; so is every item when the judge fails.
    const hedge = CALIBRATION.filter((c) => c.label !== "match").at(-1) as CalibrationItem;
    judgeWith((items) =>
      items.map((i) =>
        i.candidate === hedge.candidate ? "match" : (byCandidate.get(i.candidate) as GradeValue),
      ),
    );
    await expect(calibrateJudge(w.ctx)).rejects.toThrow(`judge calibration failed: ${hedge.id}`);
    judgeWith(() => ({
      isError: true,
      errorKind: "timeout",
      errorMessage: "timed out",
    }));
    await expect(calibrateJudge(w.ctx)).rejects.toThrow(
      `judge calibration failed: ${CALIBRATION.map((c) => c.id).join(", ")}`,
    );
  });
});

/** One answer record per scope question for each arm, candidates named after arm and qid. */
function answerAll(arms: Arm[], rep = 1, over: (a: AnswerRecord) => AnswerRecord = (a) => a) {
  for (const arm of arms) {
    for (const q of w.ctx.scope.questions) {
      appendJsonl(
        w.l.files.answers,
        over({
          arm,
          rep,
          qid: q.id,
          candidate: `${arm} answer to ${q.id}`,
          error: null,
          errorKind: null,
          durationMs: 1000,
          attempt: `${arm}-${rep}-${q.id}`,
        }),
      );
    }
  }
}

function rTruth(): void {
  const out: Record<string, RTruth> = {};
  for (const q of w.ctx.scope.questions.filter((x) => x.type === "R")) {
    for (const lineage of ["specialist", "generalist"] as const) {
      out[`${lineage}/${q.id}`] = {
        qid: q.id,
        lineage,
        expected: `${lineage} truth of ${q.id}`,
        quotes: ["q"],
        error: null,
      };
    }
  }
  // A human override wins over the extracted answer.
  const r1 = w.ctx.scope.questions.find((x) => x.type === "R")?.id as string;
  out[`specialist/${r1}`].override = `overridden truth of ${r1}`;
  writeFileSync(w.l.files.rTruth, JSON.stringify(out));
}

const grades = () => readJsonl<GradeRecord>(w.l.files.grades);
const ARMS: Arm[] = ["A0", "A", "B", "C", "D"];

describe("judgeAll", () => {
  it("judges once per (question, expected) with every arm's candidates; B's R answers use the generalist truth", async () => {
    answerAll(ARMS);
    rTruth();
    const calls = judgeWith((items) => items.map(() => "match"));
    await judgeAll(w.ctx);
    const qs = w.ctx.scope.questions;
    const rCount = qs.filter((q) => q.type === "R").length;
    // One call per K/T question; two per R question (the specialist and generalist truths).
    expect(calls).toHaveLength(qs.length + rCount);
    for (const q of qs) {
      const mine = calls.filter((c) => sentItems(c.prompt).some((i) => i.question === q.question));
      if (q.type !== "R") {
        expect(mine).toHaveLength(1);
        const items = sentItems(mine[0].prompt);
        expect(items.map((i) => i.candidate).sort()).toEqual(
          ARMS.map((a) => `${a} answer to ${q.id}`).sort(),
        );
        expect(new Set(items.map((i) => i.expected))).toEqual(new Set([q.expected]));
        continue;
      }
      expect(mine).toHaveLength(2);
      const gen = mine.map((c) => sentItems(c.prompt)).find((items) => items.length === 1);
      expect(gen?.[0]).toMatchObject({
        candidate: `B answer to ${q.id}`,
        expected: `generalist truth of ${q.id}`,
      });
      const spec = mine.map((c) => sentItems(c.prompt)).find((items) => items.length === 4);
      expect(spec?.map((i) => i.candidate).sort()).toEqual(
        ["A0", "A", "C", "D"].map((a) => `${a} answer to ${q.id}`).sort(),
      );
      expect(new Set(spec?.map((i) => i.expected))).toEqual(
        new Set([
          q.id === qs.find((x) => x.type === "R")?.id
            ? `overridden truth of ${q.id}`
            : `specialist truth of ${q.id}`,
        ]),
      );
    }
    const g = grades();
    expect(g).toHaveLength(qs.length * ARMS.length);
    expect(g.every((x) => x.grade === "match" && x.judgeError === null)).toBe(true);
    const rq = qs.find((q) => q.type === "R")?.id;
    const kq = qs.find((q) => q.type === "K")?.id;
    expect(g.find((x) => x.arm === "B" && x.qid === rq)?.lineage).toBe("generalist");
    expect(g.find((x) => x.arm === "C" && x.qid === rq)?.lineage).toBe("specialist");
    expect(g.find((x) => x.arm === "B" && x.qid === kq)?.lineage).toBe("registry");
    const tags = readJsonl<MeterEntry>(w.l.files.usage);
    expect(tags.every((e) => e.phase === "judge" && typeof e.attempt === "string")).toBe(true);
  });

  it("the order sent is shuffled by a seed from the question id: the same every run", async () => {
    answerAll(ARMS);
    rTruth();
    const first = judgeWith((items) => items.map(() => "match"));
    await judgeAll(w.ctx);
    writeFileSync(w.l.files.grades, "");
    const second = judgeWith((items) => items.map(() => "match"));
    await judgeAll(w.ctx);
    expect(second.map((c) => c.prompt)).toEqual(first.map((c) => c.prompt));
    // Not simply arm order for every question.
    const orders = first.map((c) => sentItems(c.prompt).map((i) => i.candidate.split(" ")[0]));
    expect(
      orders.some(
        (o) =>
          o.join() !==
          [...o].sort((a, b) => ARMS.indexOf(a as Arm) - ARMS.indexOf(b as Arm)).join(),
      ),
    ).toBe(true);
  });

  it("an errored answer is a miss without the judge; an R question with no truth gets no grade", async () => {
    answerAll(["C"], 1, (a) =>
      a.qid === w.ctx.scope.questions[0].id
        ? { ...a, candidate: null, error: "turn cap", errorKind: "failed" }
        : a,
    );
    const out: Record<string, RTruth> = {};
    for (const q of w.ctx.scope.questions.filter((x) => x.type === "R")) {
      out[`specialist/${q.id}`] = {
        qid: q.id,
        lineage: "specialist",
        expected: null,
        quotes: [],
        error: "quote not found",
      };
    }
    writeFileSync(w.l.files.rTruth, JSON.stringify(out));
    const calls = judgeWith((items) => items.map(() => "match"));
    await judgeAll(w.ctx);
    const nonR = w.ctx.scope.questions.filter((q) => q.type !== "R");
    // The errored answer's question was the only candidate: no judge call for it.
    expect(calls).toHaveLength(nonR.length - 1);
    const g = grades();
    expect(g).toHaveLength(nonR.length);
    expect(g.find((x) => x.qid === w.ctx.scope.questions[0].id)).toMatchObject({
      grade: "miss",
      reason: "no answer",
    });
  });

  it("a failed or invalid judge leaves grades null, and a rerun judges only those", async () => {
    answerAll(["A", "C"]);
    rTruth();
    const [q0, q1] = w.ctx.scope.questions;
    const calls = judgeWith((items) => {
      const q = w.ctx.scope.questions.find((x) => x.question === items[0].question);
      if (q?.id === q0.id) {
        return { isError: true, errorKind: "failed", errorMessage: "judge exploded" };
      }
      if (q?.id === q1.id) return { structured: { grades: [{ id: "99", grade: "match" }] } };
      return items.map(() => "match");
    });
    await judgeAll(w.ctx);
    const first = calls.length;
    const g = grades();
    const nulls = g.filter((x) => x.grade === null);
    expect(nulls.map((x) => `${x.arm}/${x.qid}`).sort()).toEqual(
      [`A/${q0.id}`, `A/${q1.id}`, `C/${q0.id}`, `C/${q1.id}`].sort(),
    );
    expect(nulls.find((x) => x.qid === q0.id)?.judgeError).toMatch(/judge exploded/);
    expect(nulls.find((x) => x.qid === q1.id)?.reason).toBe("judge reply invalid");

    const rerun = judgeWith((items) => items.map(() => "partial"));
    await judgeAll(w.ctx);
    // Only the two questions with null grades are judged again, each with both arms.
    expect(rerun).toHaveLength(2);
    expect(
      rerun
        .flatMap((c) => sentItems(c.prompt))
        .map((i) => i.question)
        .sort(),
    ).toEqual([q0.question, q0.question, q1.question, q1.question].sort());
    // The last grade per key wins (P16).
    const last = new Map(grades().map((x) => [`${x.arm}/${x.rep}/${x.qid}`, x.grade]));
    expect([...last.values()].every((v) => v !== null)).toBe(true);
    expect(last.get(`A/1/${q0.id}`)).toBe("partial");
    expect(first).toBeGreaterThan(2);

    // Nothing left to judge: no call.
    const none = judgeWith(() => []);
    await judgeAll(w.ctx);
    expect(none).toHaveLength(0);
  });

  it("a usage limit in the judge pauses and records nothing for that question", async () => {
    answerAll(["C"]);
    rTruth();
    judgeWith(() => ({
      isError: true,
      errorKind: "failed",
      errorMessage: "API Error: 429 rate_limit_error",
      usage: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
    }));
    await expect(judgeAll(w.ctx)).rejects.toThrow(/paused/);
    expect(grades()).toHaveLength(0);
  });
});

describe("current grades (I2, M9)", () => {
  it("each grade records the expected answer's hash and the answer's attempt", async () => {
    answerAll(["C"]);
    rTruth();
    judgeWith((items) => items.map(() => "match"));
    await judgeAll(w.ctx);
    const q0 = w.ctx.scope.questions[0];
    const g = grades().find((x) => x.qid === q0.id) as GradeRecord;
    expect(g.expectedHash).toBe(expectedHash(q0.expected as string));
    expect(g.attempt).toBe(`C-1-${q0.id}`);
  });

  it("a grade is judged again when the expected answer changes (an override) or the answer's attempt changes", async () => {
    answerAll(["A", "C"]);
    rTruth();
    judgeWith((items) => items.map(() => "match"));
    await judgeAll(w.ctx);
    const r2 = w.ctx.scope.questions.filter((q) => q.type === "R")[1];
    // A human overrides the specialist truth of r2; an answer is recorded again (a new try).
    const truths = JSON.parse(readFileSync(w.l.files.rTruth, "utf8")) as Record<string, RTruth>;
    truths[`specialist/${r2.id}`].override = "the corrected truth";
    writeFileSync(w.l.files.rTruth, JSON.stringify(truths));
    const k0 = w.ctx.scope.questions[0];
    appendJsonl(w.l.files.answers, {
      arm: "C",
      rep: 1,
      qid: k0.id,
      candidate: "C answer, second try",
      error: null,
      errorKind: null,
      durationMs: 1,
      attempt: "C-second-try",
    } satisfies AnswerRecord);
    const again = judgeWith((items) => items.map(() => "partial"));
    await judgeAll(w.ctx);
    const sent = again.flatMap((c) => sentItems(c.prompt));
    expect(sent.map((i) => i.candidate).sort()).toEqual(
      [`A answer to ${r2.id}`, `C answer to ${r2.id}`, "C answer, second try"].sort(),
    );
    expect(
      sent
        .filter((i) => i.question === r2.question)
        .every((i) => i.expected === "the corrected truth"),
    ).toBe(true);
    // Nothing else is judged again, and the rerun is idempotent.
    const third = judgeWith((items) => items.map(() => "match"));
    await judgeAll(w.ctx);
    expect(third).toHaveLength(0);
  });

  it("judgeFinished: false while an answer lacks a current grade or its R truth is unresolved; an exclusion resolves it", async () => {
    answerAll(["A", "B"]);
    rTruth();
    expect(judgeFinished(w.ctx)).toBe(false);
    judgeWith((items) => items.map(() => "match"));
    await judgeAll(w.ctx);
    expect(judgeFinished(w.ctx)).toBe(true);
    // The generalist truth of r1 is unanswered in its transcript: B's answer waits on a human.
    const r1 = w.ctx.scope.questions.find((q) => q.type === "R") as Question;
    const truths = JSON.parse(readFileSync(w.l.files.rTruth, "utf8")) as Record<string, RTruth>;
    Object.assign(truths[`generalist/${r1.id}`], { expected: null, quotes: [] });
    writeFileSync(w.l.files.rTruth, JSON.stringify(truths));
    expect(judgeFinished(w.ctx)).toBe(false);
    // A failed truth waits too.
    Object.assign(truths[`generalist/${r1.id}`], { error: "quote not found" });
    writeFileSync(w.l.files.rTruth, JSON.stringify(truths));
    expect(judgeFinished(w.ctx)).toBe(false);
    // Excluded by hand: the question leaves every arm, so nothing waits.
    truths[`generalist/${r1.id}`].exclude = true;
    writeFileSync(w.l.files.rTruth, JSON.stringify(truths));
    expect(judgeFinished(w.ctx)).toBe(true);
    // A null grade is not finished.
    appendJsonl(w.l.files.grades, { ...grades()[0], grade: null });
    expect(judgeFinished(w.ctx)).toBe(false);
  });
});
