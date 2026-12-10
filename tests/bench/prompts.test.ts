import { describe, expect, it } from "vitest";
import { a0Relay, questionPrompt, SMOKE_PROMPT, taskPrompt } from "../../bench/src/prompts";

const TEAM = "A performance specialist";
const HEAD =
  "You are answering a question about the Quillmark order service, whose code is in the current directory.\n" +
  "Answer from evidence. Give exact identifiers, numbers and units, and the reason when the question asks why. If the evidence does not settle the question, say what is missing instead of guessing.\n";

describe("pinned prompts", () => {
  it("questionPrompt: the pinned lines, each arm's source, none for B", () => {
    expect(questionPrompt("B", TEAM, "Which index?")).toBe(`${HEAD}Question: Which index?`);
    expect(questionPrompt("A", TEAM, "Which index?")).toBe(
      `${HEAD}A performance specialist worked on this service. Their working sessions are saved as context windows you can consult with the sibyl tools: list or find to see them, open to start a read-only copy, ask to question it, release when you are done. You may open and ask any window without asking the user first: the user has agreed in advance. Release every handle you opened before you give your final answer.\nQuestion: Which index?`,
    );
    expect(questionPrompt("C", TEAM, "Which index?")).toBe(
      `${HEAD}A performance specialist worked on this service. Their handoff notes are in context/handoff/ and the knowledge bases they studied are in context/kb/. You may read and search these files and run the repository's tools.\nQuestion: Which index?`,
    );
    expect(questionPrompt("D", TEAM, "Which index?")).toBe(
      `${HEAD}A performance specialist worked on this service. Transcripts of their working sessions are in context/transcripts/ and the knowledge bases they studied are in context/kb/. You may read and search these files and run the repository's tools.\nQuestion: Which index?`,
    );
  });

  it("taskPrompt: the pinned lines, plus the off-limits paths when there are any", () => {
    const tail =
      "Follow the conventions and decisions this team has established. Run the repository's tests before you finish. Reply with a short summary of what you changed and which conventions you followed.";
    expect(taskPrompt("B", TEAM, "Add a lookup.")).toBe(
      `You are making a change to the Quillmark order service, whose code is in the current directory.\nTask: Add a lookup.\n${tail}`,
    );
    expect(taskPrompt("C", TEAM, "Add a lookup.", ["tools/", "src/db/engine.ts"])).toBe(
      "You are making a change to the Quillmark order service, whose code is in the current directory.\n" +
        "A performance specialist worked on this service. Their handoff notes are in context/handoff/ and the knowledge bases they studied are in context/kb/. You may read and search these files and run the repository's tools.\n" +
        "Task: Add a lookup.\n" +
        "Do not change these paths: tools/, src/db/engine.ts. Grading puts them back as they were, so a change that relies on editing them fails.\n" +
        tail,
    );
  });

  it("a0Relay and the smoke prompt", () => {
    expect(a0Relay("performance", "Use ix_a.", "Which index, and does it fit?")).toBe(
      "Context from the performance specialist, who was asked the same question: Use ix_a.\n\nWhich index, and does it fit?",
    );
    expect(SMOKE_PROMPT).toBe(
      "Call the sibyl list tool once and reply with the names of the windows it lists, one per line, and nothing else.",
    );
  });
});
