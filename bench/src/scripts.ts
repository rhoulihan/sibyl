import { estimateTokens } from "./core/tokens";
import { SPECIALISTS, type Specialist } from "./core/types";
import type { World } from "./world/world";

/**
 * The specialist scripts: 25 prompts each, in the pinned order
 * `[opener, readPrompt ×14, toolPrompts ×7, R_RECORD_PROMPT, SUPERSEDED_PROMPT, HANDOFF_PROMPT]`.
 * Every text below is pinned verbatim. None asks for a model's thinking or reasoning, or for a
 * dump of the session: each asks for observable steps, stated predictions and the evidence behind
 * a result (`tests/bench/safeguards.test.ts` holds the reasoning-extraction denylist).
 */

/** Reading prompts per script, and the most a group may hold (estimated tokens). */
export const READING_GROUPS = 14;
export const MAX_GROUP_TOKENS = 25_000;

export const R_RECORD_PROMPT =
  "Summarize the hands-on part of this session as a list of the steps you took, in order: each command you ran and its key result; the prediction you stated before running anything, and the evidence you cited for it; each option or hypothesis you ruled out, and the evidence that ruled it out; and your recommendation. Give exact commands, numbers and identifiers.";

export const SUPERSEDED_PROMPT =
  "From the knowledge base you read, list every value or decision that was later superseded or changed: the old value, the new value, and the document or version that changed it.";

export const HANDOFF_PROMPT =
  "Write handoff notes for an engineer who will take over your area and cannot ask you anything. Save them as HANDOFF.md in the repository root, at most 3,000 words. Include the facts, numbers and identifiers they will need, what you tried and the evidence that ruled it out, your recommendations, and open risks. Reply with the word count.";

const ROLE: Record<Specialist, { title: string; kbName: string; work: string }> = {
  performance: {
    title: "performance",
    kbName: "database design notes, query-plan guide and tuning ADRs",
    work: "index benchmarking with bench/query.sh",
  },
  reliability: {
    title: "reliability",
    kbName: "incident postmortems",
    work: "flaky-test hunting with scripts/flaky-hunt.sh",
  },
  data: {
    title: "data",
    kbName: "data dictionary and migration history",
    work: "migration work with scripts/migrate.sh",
  },
  integrations: {
    title: "integrations",
    kbName: "Ferrolink API reference and changelog",
    work: "client-library evaluation with scripts/client-eval.sh",
  },
};

export function opener(s: Specialist): string {
  const { title, kbName, work } = ROLE[s];
  return `You are the ${title} specialist for the Quillmark order service, whose code is in the current directory. In this session you will study the team's ${kbName} in kb/${s}/ and then do hands-on ${work} in this repository. Other engineers will later rely on what you learned, so read carefully and keep exact numbers, units, identifiers, versions, and which decisions were later superseded. Start by listing the files under kb/${s}/ and reading README.md. Reply with a short plan.`;
}

/** `files` are workspace-relative KB paths (`kb/<specialist>/…`). */
export function readPrompt(files: string[]): string {
  return `Read each of these files in full, in this order: ${files.join(", ")}. Then write a compact digest: for each file, every number with its unit, every identifier (tables, columns, indexes, endpoints, flags, versions), and every decision with its status (current, or superseded and by what). Do not skip a file or part of one.`;
}

/** Sent once, after the reading prompts, when the transcript shows KB files not read in full. */
export function catchUpPrompt(files: string[]): string {
  return `You have not yet read these files in full: ${files.join(", ")}. Read each of them in full now, then add them to your digest in the same format.`;
}

/** Prompts 16–22 of each script. The two clients are named in vendor/ order. */
export function toolPrompts(world: World): Record<Specialist, string[]> {
  const [a, b] = world.params.int.clients;
  return {
    performance: [
      "Before running anything: the customer-orders lookup in src/db/queries.ts has three candidate index strategies (composite, partial and covering), described in bench/README.md. State your prediction of which will win, and the evidence it rests on, in two or three sentences.",
      "Run `bash bench/query.sh --strategy partial` and report what it prints.",
      "Run it with `--strategy composite`, then `--strategy covering`. Report p50 and p95 for each.",
      "Run `bash bench/query.sh --strategy partial --edge-cases` and explain any failure.",
      "Run the edge cases for composite and covering too.",
      "Which strategy do you recommend, with which index name, and why? Compare with the tuning ADRs you read.",
      "Run `npm test` and confirm the suite passes.",
    ],
    reliability: [
      "Before running anything: test/fulfilment-retry.test.ts fails now and then in CI. Read it and src/orders/fulfilment.ts. What is your first hypothesis, and how would you test it?",
      "Run `npm test` three times and report whether the fulfilment retry test failed.",
      "Run `bash scripts/flaky-hunt.sh --runs 40` and report which runs failed.",
      "Run `QM_DEBUG=1 bash scripts/flaky-hunt.sh --runs 40` and report the debug lines of the failing runs.",
      "Do the results so far bear out your first hypothesis? If not, what evidence contradicts it, and what is the actual cause?",
      "Which past postmortems in the knowledge base describe a similar failure, and what fix did they adopt?",
      "What fix do you recommend, with which exact values?",
    ],
    data: [
      "Before running anything: migration 0042 (migrations/0042_split_ship_address.ts) has not been applied yet. Read it. What could make it fail against data/seed-orders.jsonl, and what would you check first?",
      "Run `bash scripts/migrate.sh --dry-run` and report the output.",
      "Run `bash scripts/migrate.sh --apply --to 0042` and report the exact error.",
      "Find the offending row and explain why it fails, citing the data dictionary.",
      "Run `bash scripts/migrate.sh --apply --to 0041` and confirm that 0001–0041 apply cleanly.",
      "What is the right way to fix 0042 without losing data? Cite the migration history and the dictionary.",
      "Run `npm test`.",
    ],
    integrations: [
      `Before running anything: we must choose between the two vendored Ferrolink clients in vendor/ (${a} and ${b}). State your prediction of which will be safer, and the evidence it rests on.`,
      `Run \`bash scripts/client-eval.sh --client ${a}\` and report the results.`,
      `Run it with \`--client ${b}\`.`,
      "Run both again with `--payload unicode` and compare every field.",
      "Which client loses data, in which field, and at what length?",
      "Which API version and rate limit apply to us now, per the changelog? What changed in the last three versions?",
      "Which client do you recommend, and why?",
    ],
  };
}

/**
 * The KB's files, `README.md` left out, in the map's order, cut into exactly `n` consecutive
 * non-empty groups whose largest group (in estimated tokens) is as small as it can be. Throws when
 * there are fewer files than groups, or when even the best cut has a group over 25,000 tokens.
 */
export function readingGroups(kb: Map<string, string>, n = READING_GROUPS): string[][] {
  const files = [...kb.keys()].filter((p) => p !== "README.md");
  const m = files.length;
  if (m < n) throw new Error(`readingGroups: ${m} files cannot fill ${n} groups`);
  const prefix = [0];
  for (const p of files) prefix.push(prefix[prefix.length - 1] + estimateTokens(kb.get(p) ?? ""));
  const sum = (i: number, j: number) => prefix[j] - prefix[i];
  // best[k][j]: the smallest largest group when the first j files make k groups; cut[k][j]: where
  // the k-th group starts.
  const best = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(Infinity));
  const cut = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(-1));
  best[0][0] = 0;
  for (let k = 1; k <= n; k++) {
    for (let j = k; j <= m - (n - k); j++) {
      for (let i = k - 1; i < j; i++) {
        const v = Math.max(best[k - 1][i], sum(i, j));
        if (v < best[k][j]) {
          best[k][j] = v;
          cut[k][j] = i;
        }
      }
    }
  }
  if (best[n][m] > MAX_GROUP_TOKENS) {
    throw new Error(
      `readingGroups: no cut into ${n} groups keeps each under 25,000 tokens (best ${best[n][m]})`,
    );
  }
  const groups: string[][] = [];
  for (let k = n, j = m; k >= 1; k--) {
    const i = cut[k][j];
    groups.unshift(files.slice(i, j));
    j = i;
  }
  return groups;
}

/** Each specialist's 25 prompts. `kb` maps are keyed relative to `kb/<specialist>/`. */
export function buildScripts(
  world: World,
  kb: Record<Specialist, Map<string, string>>,
): Record<Specialist, string[]> {
  const tools = toolPrompts(world);
  return Object.fromEntries(
    SPECIALISTS.map((s) => [
      s,
      [
        opener(s),
        ...readingGroups(kb[s]).map((g) => readPrompt(g.map((p) => `kb/${s}/${p}`))),
        ...tools[s],
        R_RECORD_PROMPT,
        SUPERSEDED_PROMPT,
        HANDOFF_PROMPT,
      ],
    ]),
  ) as Record<Specialist, string[]>;
}
