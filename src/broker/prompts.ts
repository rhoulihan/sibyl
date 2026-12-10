import { oneLine } from "../core/text";
import type { Card } from "../core/types";

/** How an incarnation answers when consulted. It opens the incarnation's first turn. */
export const consultInstruction = (card: Card, snapshotDate: string) => {
  const notCovered = card.notCovered.map((item) => oneLine(item, 200)).join("; ");
  return `You are being consulted as the saved context window "${oneLine(card.name, 64)}" (snapshot taken ${snapshotDate}).
Another Claude session is asking you questions on its user's behalf. Each later message that starts with "Question:" is one question.
- Answer only from what this conversation already knows, plus files you read now to check it.
- Files may have changed since the snapshot; if what you read differs from what you remember, say so.
- If the question is outside what you know (${notCovered || "anything not covered above"}), set outOfScope to true and say so in one sentence. Do not guess.
- Cite where each claim comes from: file paths, commits, or "from session".
- Keep answers short: under 300 words unless the question needs more.
- You cannot change anything. Do not offer to.`;
};

/**
 * The first turn of a new incarnation: the consult instruction, then a cheap reply that loads the
 * window into the prompt cache. The instruction goes in a user turn, not `--append-system-prompt`:
 * that flag has no effect with `--resume` (final review F1), and a user turn is written to the
 * fork's transcript, so every later turn still has it. The turn runs under `ANSWER_SCHEMA`, as
 * every ask does (the broker's `consultTurn`), so the reply takes that shape; `open` ignores it.
 */
export const openPrompt = (card: Card, snapshotDate: string) =>
  `${consultInstruction(card, snapshotDate)}\n\nIf you understand, reply with answer "READY", no citations, confidence "high" and outOfScope false.`;

/**
 * One question to an open incarnation. The fixed prefix keeps a question that starts with `/` from
 * running as a slash command or skill in the incarnation.
 */
export const askPrompt = (question: string) => `Question: ${question}`;

/** The shape every `ask` reply must take. */
export const ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    answer: { type: "string" },
    citations: { type: "array", items: { type: "string" } },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    outOfScope: { type: "boolean" },
  },
  required: ["answer", "citations", "confidence", "outOfScope"],
};

/** Asks a session being registered to write its own index card. */
export const CARD_PROMPT = `This session is being saved as a reusable context window. Describe it for an index that decides when to consult it.
Give: a short kebab-case name; a 2-4 sentence summary; what it covers; what it does NOT cover (things a reader might wrongly expect it to know);
key entities (systems, files, terms, people's roles) that should trigger a match; up to 10 key file paths; and 3-5 check questions
whose correct answers this session knows, each with its answer. Do not include secrets.`;

/** The shape of the card a session writes about itself. */
export const CARD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{2,63}$" },
    summary: { type: "string" },
    covers: { type: "array", items: { type: "string" } },
    notCovered: { type: "array", items: { type: "string" } },
    keyEntities: { type: "array", items: { type: "string" } },
    keyPaths: { type: "array", items: { type: "string" }, maxItems: 10 },
    checkQuestions: {
      type: "array",
      minItems: 3,
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        properties: { q: { type: "string" }, a: { type: "string" } },
        required: ["q", "a"],
      },
    },
  },
  required: [
    "name",
    "summary",
    "covers",
    "notCovered",
    "keyEntities",
    "keyPaths",
    "checkQuestions",
  ],
};
