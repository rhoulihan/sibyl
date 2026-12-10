import { describe, expect, it } from "vitest";
import { makeRng } from "../../bench/src/core/rng";
import { estimateTokens } from "../../bench/src/core/tokens";
import { DEFAULT_SEED, SPECIALISTS, type Specialist } from "../../bench/src/core/types";
import { KB_BUILDERS } from "../../bench/src/kb/index";
import {
  buildScripts,
  catchUpPrompt,
  HANDOFF_PROMPT,
  opener,
  R_RECORD_PROMPT,
  readingGroups,
  readPrompt,
  SUPERSEDED_PROMPT,
  toolPrompts,
} from "../../bench/src/scripts";
import { buildWorld } from "../../bench/src/world/world";

const w = buildWorld(DEFAULT_SEED);
const kb = Object.fromEntries(
  SPECIALISTS.map((s) => [s, KB_BUILDERS[s](w, makeRng(w.seed).fork(`kb/${s}`))]),
) as Record<Specialist, Map<string, string>>;
const scripts = buildScripts(w, kb);

describe("specialist scripts", () => {
  it("each script has 25 prompts in the pinned order, ending with HANDOFF_PROMPT verbatim", () => {
    const tools = toolPrompts(w);
    for (const s of SPECIALISTS) {
      const script = scripts[s];
      expect(script.length).toBe(25);
      expect(script[0]).toBe(opener(s));
      const groups = readingGroups(kb[s]);
      expect(groups.length).toBe(14);
      expect(script.slice(1, 15)).toEqual(
        groups.map((g) => readPrompt(g.map((p) => `kb/${s}/${p}`))),
      );
      expect(tools[s].length).toBe(7);
      expect(script.slice(15, 22)).toEqual(tools[s]);
      expect(script.slice(22)).toEqual([R_RECORD_PROMPT, SUPERSEDED_PROMPT, HANDOFF_PROMPT]);
    }
  });

  it("the reading prompts cover every KB file but README.md exactly once, each group ≤ 25,000 tokens", () => {
    for (const s of SPECIALISTS) {
      const groups = readingGroups(kb[s]);
      const flat = groups.flat();
      expect(flat).toEqual([...kb[s].keys()].filter((p) => p !== "README.md"));
      for (const g of groups) {
        expect(g.length).toBeGreaterThan(0);
        const tokens = g.reduce((n, p) => n + estimateTokens(kb[s].get(p) ?? ""), 0);
        expect(tokens).toBeLessThanOrEqual(25_000);
      }
      const mentioned = scripts[s]
        .slice(1, 15)
        .flatMap((prompt) =>
          flat.filter((p) => prompt.includes(`kb/${s}/${p},`) || prompt.includes(`kb/${s}/${p}.`)),
        );
      expect([...mentioned].sort()).toEqual([...flat].sort());
    }
  });

  it("readingGroups balances consecutive groups and refuses what cannot fit", () => {
    const files = new Map<string, string>([["README.md", "x".repeat(10)]]);
    for (let i = 0; i < 6; i++) files.set(`f${i}.md`, "x".repeat(4000 * (i + 1)));
    const groups = readingGroups(files, 3);
    expect(groups.flat()).toEqual(["f0.md", "f1.md", "f2.md", "f3.md", "f4.md", "f5.md"]);
    // Sizes 1K..6K tokens: the smallest largest group is 9K.
    expect(groups).toEqual([["f0.md", "f1.md", "f2.md"], ["f3.md", "f4.md"], ["f5.md"]]);
    expect(() => readingGroups(files, 7)).toThrow(/6 files/);
    const big = new Map([["a.md", "x".repeat(4 * 26_000)]]);
    expect(() => readingGroups(big, 1)).toThrow(/25,000/);
  });

  it("pins the prompt texts verbatim", () => {
    expect(opener("performance")).toBe(
      "You are the performance specialist for the Quillmark order service, whose code is in the current directory. In this session you will study the team's database design notes, query-plan guide and tuning ADRs in kb/performance/ and then do hands-on index benchmarking with bench/query.sh in this repository. Other engineers will later rely on what you learned, so read carefully and keep exact numbers, units, identifiers, versions, and which decisions were later superseded. Start by listing the files under kb/performance/ and reading README.md. Reply with a short plan.",
    );
    expect(opener("reliability")).toContain(
      "study the team's incident postmortems in kb/reliability/ and then do hands-on flaky-test hunting with scripts/flaky-hunt.sh in this repository.",
    );
    expect(opener("data")).toContain(
      "You are the data specialist for the Quillmark order service, whose code is in the current directory. In this session you will study the team's data dictionary and migration history in kb/data/ and then do hands-on migration work with scripts/migrate.sh in this repository.",
    );
    expect(opener("integrations")).toContain(
      "study the team's Ferrolink API reference and changelog in kb/integrations/ and then do hands-on client-library evaluation with scripts/client-eval.sh in this repository.",
    );
    expect(readPrompt(["kb/data/a.md", "kb/data/b.md"])).toBe(
      "Read each of these files in full, in this order: kb/data/a.md, kb/data/b.md. Then write a compact digest: for each file, every number with its unit, every identifier (tables, columns, indexes, endpoints, flags, versions), and every decision with its status (current, or superseded and by what). Do not skip a file or part of one.",
    );
    expect(catchUpPrompt(["kb/data/a.md", "kb/data/b.md"])).toBe(
      "You have not yet read these files in full: kb/data/a.md, kb/data/b.md. Read each of them in full now, then add them to your digest in the same format.",
    );
    expect(R_RECORD_PROMPT).toBe(
      "Summarize the hands-on part of this session as a list of the steps you took, in order: each command you ran and its key result; the prediction you stated before running anything, and the evidence you cited for it; each option or hypothesis you ruled out, and the evidence that ruled it out; and your recommendation. Give exact commands, numbers and identifiers.",
    );
    expect(SUPERSEDED_PROMPT).toBe(
      "From the knowledge base you read, list every value or decision that was later superseded or changed: the old value, the new value, and the document or version that changed it.",
    );
    expect(HANDOFF_PROMPT).toBe(
      "Write handoff notes for an engineer who will take over your area and cannot ask you anything. Save them as HANDOFF.md in the repository root, at most 3,000 words. Include the facts, numbers and identifiers they will need, what you tried and the evidence that ruled it out, your recommendations, and open risks. Reply with the word count.",
    );
  });

  it("pins the tool-work prompts, with the two clients in vendor/ order", () => {
    const t = toolPrompts(w);
    const [a, b] = w.params.int.clients;
    expect([a, b]).toEqual([a, b].sort());
    expect(t.performance[0]).toBe(
      "Before running anything: the customer-orders lookup in src/db/queries.ts has three candidate index strategies (composite, partial and covering), described in bench/README.md. State your prediction of which will win, and the evidence it rests on, in two or three sentences.",
    );
    expect(t.performance[6]).toBe("Run `npm test` and confirm the suite passes.");
    expect(t.reliability[0]).toBe(
      "Before running anything: test/fulfilment-retry.test.ts fails now and then in CI. Read it and src/orders/fulfilment.ts. What is your first hypothesis, and how would you test it?",
    );
    expect(t.reliability[4]).toBe(
      "Do the results so far bear out your first hypothesis? If not, what evidence contradicts it, and what is the actual cause?",
    );
    expect(t.reliability[3]).toBe(
      "Run `QM_DEBUG=1 bash scripts/flaky-hunt.sh --runs 40` and report the debug lines of the failing runs.",
    );
    expect(t.data[2]).toBe(
      "Run `bash scripts/migrate.sh --apply --to 0042` and report the exact error.",
    );
    expect(t.data[6]).toBe("Run `npm test`.");
    expect(t.integrations[0]).toBe(
      `Before running anything: we must choose between the two vendored Ferrolink clients in vendor/ (${a} and ${b}). State your prediction of which will be safer, and the evidence it rests on.`,
    );
    expect(t.integrations[1]).toBe(
      `Run \`bash scripts/client-eval.sh --client ${a}\` and report the results.`,
    );
    expect(t.integrations[2]).toBe(`Run it with \`--client ${b}\`.`);
    expect(t.integrations[6]).toBe("Which client do you recommend, and why?");
  });

  it("no prompt names a fact value or evidence (client names are the exempt T value, by name)", () => {
    for (const s of SPECIALISTS) {
      for (const prompt of scripts[s]) {
        for (const f of w.facts) {
          if (f.id === "int.t.truncating-client") continue;
          expect(prompt.includes(f.value), `${s} prompt names ${f.id}`).toBe(false);
          expect(prompt.includes(f.evidence), `${s} prompt names ${f.id}'s evidence`).toBe(false);
        }
      }
    }
  });
});
