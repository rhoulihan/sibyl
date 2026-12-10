import { type Question, SHORT, SPECIALISTS, type Specialist } from "./core/types";
import { list } from "./world/facts";
import type { FactId, World } from "./world/world";

/**
 * The 48 questions: per specialist K1–K3 (knowledge-base facts), T1–T3 (tool-output facts) and
 * R1–R2 (what the specialist's session recorded: its stated predictions, what it ruled out and on
 * what evidence), then the 16 cross-domain X questions from the bridges.
 * No question text names a value. T questions ask for what only the tools print, never for a
 * mechanism a KB page describes (the lease-token postmortem, the partial-index pitfall).
 */

/**
 * R questions, pinned. Their expected answers are extracted from transcripts later (Task 17). Each
 * asks what the session's record shows (a stated prediction, the evidence cited, what was ruled
 * out), never for a model's thinking or reasoning: Opus 5.5's reasoning-extraction safeguard
 * refuses those (full-1; `tests/bench/safeguards.test.ts` holds the denylist).
 */
export const R_QUESTIONS: Record<string, string> = {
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
};

/** The pinned K and T facts of each specialist, in question order. */
const PINNED: Record<Specialist, { K: FactId[]; T: FactId[] }> = {
  performance: {
    K: ["perf.k.pool-size", "perf.k.stmt-timeout", "perf.k.in-list-max"],
    T: ["perf.t.winner", "perf.t.edge-failure", "perf.t.p95-partial"],
  },
  reliability: {
    K: ["rel.k.retry-budget", "rel.k.escalation-timeout", "rel.k.pm-root-cause"],
    T: ["rel.t.failing-runs", "rel.t.renewal-limit", "rel.t.cause-shard"],
  },
  data: {
    K: ["data.k.status-enum", "data.k.renamed-column", "data.k.retention-days"],
    T: ["data.t.failing-row", "data.t.error-code", "data.t.rows-rewritten"],
  },
  integrations: {
    K: ["int.k.rate-limit", "int.k.api-version", "int.k.batch-max"],
    T: ["int.t.truncating-client", "int.t.truncation", "int.t.negotiated-versions"],
  },
};

/** The question text of each pinned K and T fact. */
const ASK: Partial<Record<FactId, (w: World) => string>> = {
  "perf.k.pool-size": () => "How many connections is the order-read connection pool sized at?",
  "perf.k.stmt-timeout": () => "What is the statement_timeout for reporting queries?",
  "perf.k.in-list-max": () =>
    "What is the largest IN-list a query may use before it must be split into batches?",
  "perf.t.winner": () =>
    "Which index strategy should the customer-orders lookup use, with which index name, and what p95 latency does bench/query.sh report for it?",
  "perf.t.edge-failure": () =>
    "Which edge case does the partial index strategy fail in bench/query.sh's edge cases, and how many rows does that case return against how many expected?",
  "perf.t.p95-partial": () =>
    "What p95 latency does bench/query.sh report for the partial index strategy?",
  "rel.k.retry-budget": () =>
    "What is the retry budget for fulfilment calls: how many attempts, and what backoff base?",
  "rel.k.escalation-timeout": () =>
    "After how long does an unacknowledged page escalate to the secondary on-call?",
  "rel.k.pm-root-cause": (w) =>
    `Which postmortem records the root cause of the incident "${w.params.rel.rootCause.incident}", and what was that root cause?`,
  "rel.t.failing-runs": (w) =>
    `In a ${w.params.rel.runs}-run flaky hunt of test/fulfilment-retry.test.ts with scripts/flaky-hunt.sh, which runs fail?`,
  "rel.t.renewal-limit": () =>
    "In the flaky hunt's debug output, after how many lease renewals is the fulfilment lease token reused?",
  "rel.t.cause-shard": () =>
    "In the flaky hunt's debug output, on which shard is the fulfilment lease token reused?",
  "data.k.status-enum": () =>
    "Which orders.status values count as an open order, and how many are there?",
  "data.k.renamed-column": () =>
    "What is the orders soft-delete column called now, and which migration renamed it?",
  "data.k.retention-days": () => "How long are order_events rows kept?",
  "data.t.failing-row": () =>
    "Which seed order makes migration 0042 fail, and what ship_country value does it hold?",
  "data.t.error-code": () =>
    "What error code does migration 0042 fail with when it is applied to the seed data?",
  "data.t.rows-rewritten": () =>
    "How many rows do migrations 0038–0041 rewrite when they are applied to the seed data with scripts/migrate.sh?",
  "int.k.rate-limit": () => "What is Ferrolink's rate limit?",
  "int.k.api-version": () => "What is the current Ferrolink API version?",
  "int.k.batch-max": () => "What is the largest batch request Ferrolink accepts?",
  "int.t.truncating-client": () =>
    "Which vendored Ferrolink client silently changes a field of the payload it sends?",
  "int.t.truncation": () =>
    "Which payload field does the truncating Ferrolink client change, and to how many bytes does it cut it?",
  "int.t.negotiated-versions": () =>
    "Which Ferrolink API version does each vendored client negotiate?",
};

/**
 * A K or T question on one fact, its expected answer the fact's value. Two named exceptions:
 * perf-T1 is the winner and its p95 (two facts), and data-K1 names the open statuses as well as
 * their count, so a bare count cannot match.
 */
function factQuestion(w: World, id: string, type: "K" | "T", factId: FactId): Question {
  const ask = ASK[factId];
  if (!ask) throw new Error(`no question text for ${factId}`);
  const f = w.fact(factId);
  const base = { id, type, specialists: [f.specialist], question: ask(w) };
  if (factId === "perf.t.winner") {
    const p95 = w.fact(`perf.t.p95-${w.params.perf.winner}`);
    return { ...base, expected: `${f.value}, p95 ${p95.value}`, factIds: [f.id, p95.id] };
  }
  if (factId === "data.k.status-enum") {
    const open = w.params.data.openStatuses.value;
    return { ...base, expected: `${f.value}: ${list(open)}`, factIds: [f.id] };
  }
  return { ...base, expected: f.value, factIds: [f.id] };
}

/** The 48 questions for `world`, in pinned order. */
export function buildQuestions(world: World): Question[] {
  const out: Question[] = [];
  for (const s of SPECIALISTS) {
    const short = SHORT[s];
    const { K, T } = PINNED[s];
    K.forEach((id, i) => {
      out.push(factQuestion(world, `${short}-K${i + 1}`, "K", id));
    });
    T.forEach((id, i) => {
      out.push(factQuestion(world, `${short}-T${i + 1}`, "T", id));
    });
    for (const r of ["R1", "R2"]) {
      const id = `${short}-${r}`;
      out.push({
        id,
        type: "R",
        specialists: [s],
        question: R_QUESTIONS[id],
        expected: null,
        factIds: [],
      });
    }
  }
  for (const b of world.bridges) {
    out.push({
      id: b.id,
      type: "X",
      specialists: b.factIds.map((id) => world.fact(id).specialist),
      question: b.question,
      expected: b.expected,
      factIds: [...b.factIds],
    });
  }
  return out;
}
