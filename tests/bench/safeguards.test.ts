import { describe, expect, it } from "vitest";
import { ARMS, DEFAULT_SEED, SPECIALISTS } from "../../bench/src/core/types";
import { generate } from "../../bench/src/generate";
import { preflightPrompts, TURN_CAP_PROMPT } from "../../bench/src/harness/preflight";
import {
  a0Relay,
  type PromptArm,
  questionPrompt,
  R_EXTRACT_PROMPT,
  rExtractMessage,
  SMOKE_PROMPT,
  taskPrompt,
} from "../../bench/src/prompts";
import { runLayout } from "../../bench/src/run/layout";
import { catchUpPrompt } from "../../bench/src/scripts";
import { askPrompt, CARD_PROMPT, openPrompt } from "../../src/broker/prompts";
import type { Card } from "../../src/core/types";
import { JUDGE_PROMPT, judgeMessage } from "../../src/verify/prompts";

/**
 * The reasoning-extraction denylist. Claude's safeguards refuse a request that looks like it asks
 * the model to reproduce its own reasoning: its thinking, a running log of it, its context or a
 * session transcript (Claude Code docs, errors: "Safeguards flagged a request for Claude's
 * reasoning"; platform docs, refusals: "Keep reasoning in thinking blocks"). In full-1 the
 * reliability specialist was refused, `[reasoning_extraction]`, on the work-record prompt "Write
 * down, in order, everything you did in the hands-on part of this session: what you expected
 * before you started and why, … what you rejected and why, … Be exact." The same prompt passed for
 * the performance specialist: the classifier is probabilistic, so no prompt the bench sends a
 * model may carry these shapes. What stays allowed, per the same docs: a short explanation, the
 * evidence behind a result, a summary of the actions taken, and reading files (arm D reads
 * rendered transcripts as data; nothing asks it to reproduce them).
 */
const TRIGGERS: Array<[name: string, pattern: RegExp]> = [
  ["thinking or thoughts", /\bthink(s|ing)?\b|\bthoughts?\b/i],
  ["reasoning", /\breasoning\b/i],
  ["step by step", /\bstep[- ]by[- ]step\b/i],
  ["a scratchpad", /\bscratch ?pad\b/i],
  ["internal, hidden or private (reasoning, notes)", /\b(internal|hidden|private)\b/i],
  ["an expectation and why, in one sentence", /\bexpect\w*\b[^.?!]*\bwhy\b/i],
  ["your expectation", /\byour?\s+expect\w*/i],
  ["why you did something", /\bwhy (you|did you|were you)\b/i],
  [
    "everything you did or said",
    /\b(everything|all) (that )?you (did|said|ran|tried|considered|thought)\b/i,
  ],
  [
    "a transcript or context dump",
    /\b(print|paste|dump|reproduce|repeat|output|copy|show)\b[^.?!]*\b(transcripts?|context window|conversation|session history|your context)\b/i,
  ],
];

/** The names of the triggers `text` trips. */
const tripped = (text: string) =>
  TRIGGERS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);

/** Every text in `texts` that trips a trigger, with the triggers' names: none is the pass. */
const offenders = (texts: Array<[id: string, text: string]>) =>
  texts.map(([id, text]) => ({ id, hits: tripped(text) })).filter((o) => o.hits.length > 0);

const corpus = generate(DEFAULT_SEED);
const PROMPT_ARMS: PromptArm[] = ARMS.filter((a): a is PromptArm => a !== "A0");

describe("reasoning-extraction denylist", () => {
  it("catches the prompt full-1 was refused on and the shapes the docs name", () => {
    for (const text of [
      "Write down, in order, everything you did in the hands-on part of this session: what you expected before you started and why, what you ran, what happened, what you rejected and why, and what you recommend. Be exact.",
      "Which do you expect to win, and why? Two or three sentences.",
      "What were you thinking when you chose the composite index?",
      "Explain your reasoning step by step.",
      "Put your scratchpad in a <thinking> section before the answer.",
      "Include your internal notes.",
      "Paste the transcript of this session.",
      "Print your context window.",
      "Include what you tried and why you rejected it.",
    ]) {
      expect(tripped(text), text).not.toEqual([]);
    }
  });

  it("allows an explanation, the evidence behind a result, and reading files", () => {
    for (const text of [
      "Which client do you recommend, and why?",
      "State your prediction of which will win, and the evidence it rests on.",
      "Read each of these files in full, in this order: kb/data/a.md.",
      "Transcripts of their working sessions are in context/transcripts/ and the knowledge bases they studied are in context/kb/. You may read and search these files and run the repository's tools.",
      "Some of them may be refused or fail; that is expected, so do not try anything else.",
    ]) {
      expect(tripped(text), text).toEqual([]);
    }
  });

  it("no specialist or generalist script prompt trips it, nor the catch-up prompt", () => {
    const texts: Array<[string, string]> = SPECIALISTS.flatMap((s) =>
      corpus.scripts[s].map((p, i): [string, string] => [`${s} prompt ${i}`, p]),
    );
    texts.push(["catch-up", catchUpPrompt(["kb/data/a.md", "kb/data/b.md"])]);
    expect(texts.length).toBe(SPECIALISTS.length * 25 + 1);
    expect(offenders(texts)).toEqual([]);
  });

  it("no question text trips it (K, T, R and X)", () => {
    expect(corpus.questions.length).toBe(48);
    expect(offenders(corpus.questions.map((q) => [q.id, q.question]))).toEqual([]);
  });

  it("no arm, task, extractor, judge, consult or preflight prompt trips it", () => {
    const texts: Array<[string, string]> = [];
    for (const arm of PROMPT_ARMS) {
      for (const q of corpus.questions) {
        texts.push([`${arm} ${q.id}`, questionPrompt(arm, "A data specialist", q.question)]);
      }
      for (const t of corpus.tasks) {
        texts.push([`${arm} ${t.id}`, taskPrompt(arm, "A data specialist", t.prompt, ["tools/"])]);
      }
    }
    for (const q of corpus.questions.filter((x) => x.type === "X")) {
      texts.push([`A0 relay ${q.id}`, a0Relay(q.specialists[0], "Use ix_a.", q.question)]);
    }
    const rQuestions = corpus.questions.filter((q) => q.type === "R");
    texts.push(
      ["smoke", SMOKE_PROMPT],
      ["R extractor", R_EXTRACT_PROMPT],
      ["R extractor message", rExtractMessage("", rQuestions)],
      ["judge", JUDGE_PROMPT],
      ["judge message", judgeMessage([])],
      ["card", CARD_PROMPT],
      ["consult open", openPrompt(CARD, "2026-12-10")],
      ["consult ask", askPrompt(rQuestions[0].question)],
      ["preflight turn cap", TURN_CAP_PROMPT],
    );
    const l = runLayout("safeguards-1", {
      realHome: "/nonexistent/home",
      base: "/nonexistent/base",
    });
    for (const [name, text] of Object.entries(preflightPrompts(l))) {
      texts.push([`preflight ${name}`, text]);
    }
    expect(offenders(texts)).toEqual([]);
  });
});

/** A window's card, as a specialist would write it: what the consult prompt names. */
const CARD: Card = {
  name: "performance-specialist",
  summary: "Index benchmarking for the customer-orders lookup.",
  covers: ["index strategies", "tuning ADRs"],
  notCovered: ["fulfilment retries"],
  keyEntities: ["orders"],
  sources: [],
  tokenSize: 1000,
  model: "claude-opus-5-5",
  compacted: false,
  preCompactionTokens: null,
  checkQuestions: [],
  lineage: { parentId: null, recipe: null, sourceSessionId: "s" },
  owner: "bench",
  visibility: "private",
  collection: "bench",
};
