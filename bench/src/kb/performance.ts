import type { Fact } from "../core/types";
import { adr, designNote, pad, queryPlan } from "../world/world";
import {
  addDays,
  anySection,
  type DocSpec,
  docAt,
  docId,
  drawFiller,
  forbiddenValues,
  type KbBuilder,
  kFactsOf,
  localPath,
  plantFact,
  plantMentions,
  renderKb,
  sectionOf,
} from "./compose";
import { BANKS, SLOTS, SUBJECTS } from "./phrases";

/**
 * The Performance KB: design notes DN-01..12 (~8K tokens each), the query-plan guide QP-01..08
 * (~7K) and the tuning ADRs ADR-001..030 (~3.3K), numbered in date order. A K fact's home is a
 * later ADR, its superseded value an earlier ADR on the same topic whose status names the home,
 * and its near-duplicate a design note or guide page.
 */

const DN_TOKENS = 8000;
const QP_TOKENS = 7000;
const ADR_TOKENS = 3300;

/** The ADR topic of each fact: both its superseded ADR and its home ADR are about it. */
const FACT_TOPICS: Record<string, { title: string; area: string }> = {
  "perf.k.pool-size": { title: "Order-read connection pool sizing", area: "connection management" },
  "perf.k.stmt-timeout": {
    title: "Statement timeouts for reporting queries",
    area: "query limits",
  },
  "perf.k.in-list-max": { title: "Batching long IN-lists", area: "query shape" },
  "perf.k.index-naming": { title: "Index naming convention", area: "schema conventions" },
  "perf.k.request-budget": {
    title: "Latency budget for the order-read path",
    area: "service objectives",
  },
};

const ADR_TOPICS: Array<[string, string]> = [
  ["Keyset pagination for order listings", "query shape"],
  ["Read replica for reporting queries", "topology"],
  ["Query plan review in pull requests", "process"],
  ["Sampling the slow-query log", "observability"],
  ["Batch size for the nightly export", "batch work"],
  ["Statistics refresh after backfills", "maintenance"],
  ["Concurrent index builds", "schema conventions"],
  ["Caching carrier rate lookups", "caching"],
  ["Prepared statements in the order API", "query shape"],
  ["Retrying serialization failures", "transactions"],
  ["Separate database roles per service", "connection management"],
  ["Advisory locks for the reconciliation job", "transactions"],
  ["Partitioning order_events by month", "schema conventions"],
  ["Limits on ad hoc production queries", "process"],
  ["Timeouts for idle transactions", "transactions"],
  ["Vacuum settings for hot tables", "maintenance"],
  ["Fill factor for frequently updated tables", "maintenance"],
  ["Materialized view for the revenue report", "reporting"],
  ["Cursor-based exports", "batch work"],
  ["JSON columns for event payloads", "schema conventions"],
  ["Estimated counts for order totals", "reporting"],
  ["Dropping unused indexes", "maintenance"],
  ["Benchmark harness for query changes", "process"],
  ["Plan regression alerts", "observability"],
];

const DN_TOPICS = [
  "Read path of the order history page",
  "Connection pooling across the order services",
  "Tail latency on order-facing requests",
  "Reporting queries and the replica",
  "Index usage on orders",
  "Hot rows in fulfilment tables",
  "Export job throughput",
  "Planner misestimates for large customers",
  "Lock contention during checkout peaks",
  "Caching in the quote service",
  "Write amplification from indexes",
  "Benchmark harness design",
];

const QP_TOPICS = [
  "Reading EXPLAIN output",
  "Scans: sequential, index and bitmap",
  "Composite indexes and column order",
  "Partial indexes and their predicates",
  "Covering indexes and index-only scans",
  "Joins and join order",
  "Sorting, LIMIT and pagination",
  "Statistics and misestimates",
];

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The planted clause, worded to follow a lead-in such as "As of <date> (…): ". */
function clause(f: Fact, evidence: string, near: boolean): string {
  if (f.id === "perf.k.in-list-max") return near ? evidence : `a query sends ${evidence}`;
  if (f.id === "perf.k.stmt-timeout") return evidence;
  return `the ${evidence}`;
}

/**
 * How each home ADR states its value: dated and in force, worded per fact, so no fixed phrase
 * marks the answers (ruling I2).
 */
const HOME_LINE: Record<string, (date: string, clause: string) => string> = {
  "perf.k.pool-size": (date, c) => `Accepted on ${date}: ${c}.`,
  "perf.k.stmt-timeout": (date, c) => `Decision, effective ${date}: ${c}.`,
  "perf.k.in-list-max": (date, c) => `From ${date} on, ${c}; longer lists are split into batches.`,
  "perf.k.index-naming": (date, c) => `Accepted ${date}, this ADR sets ${c}.`,
  "perf.k.request-budget": (date, c) => `In force since ${date}: ${c}.`,
};

export const buildPerformanceKb: KbBuilder = (world, rng) => {
  const s = "performance";
  const bank = BANKS[s];
  const slots = SLOTS[s];
  const forbidden = forbiddenValues(world);
  const facts = kFactsOf(world, s);
  const local = (path: string | null) => localPath(s, path ?? "");
  const roles = (r: typeof rng) => {
    const [a, b] = r.shuffle(slots.role);
    return `${a}, ${b}`;
  };

  // ADRs: numbered in date order, every 58 days or so from early 2021.
  const dates = rng.fork("dates");
  const adrDate = new Map(
    range(1, 30).map((n) => [adr(n), addDays("2021-01-11", (n - 1) * 58 + dates.int(0, 20))]),
  );
  const topic = new Map<string, { title: string; area: string }>();
  const status = new Map<string, string>();
  const supersedes = new Map<string, string>();
  for (const f of facts) {
    topic.set(f.home ?? "", FACT_TOPICS[f.id]);
    for (const d of f.distractors.filter((x) => x.kind === "superseded")) {
      if (!adrDate.has(d.file)) throw new Error(`${f.id}: superseded value outside the ADRs`);
      topic.set(d.file, FACT_TOPICS[f.id]);
      status.set(d.file, `Superseded by ${docId(f.home ?? "")}`);
      supersedes.set(f.home ?? "", docId(d.file));
    }
  }
  const spare = rng.fork("adr-topics").shuffle(ADR_TOPICS);
  const adrs: DocSpec[] = range(1, 30).map((n) => {
    const path = adr(n);
    const r = rng.fork(`meta/${path}`);
    const [title, area] = (() => {
      const t = topic.get(path);
      if (t) return [t.title, t.area];
      const next = spare.shift();
      if (!next) throw new Error("too few ADR topics");
      return next;
    })();
    const state = status.get(path) ?? "Accepted";
    const date = adrDate.get(path) ?? "";
    const id = `ADR-${pad(n, 3)}`;
    const meta: Array<[string, string]> = [
      ["Status", state],
      ["Date", date],
      ["Deciders", roles(r)],
      ["Area", area],
    ];
    const old = supersedes.get(path);
    if (old) meta.push(["Supersedes", old]);
    return {
      path: localPath(s, path),
      title: `${id}: ${title}`,
      description: `${id}, ${title}. ${state}, ${date}.`,
      meta,
      sections: [
        { heading: "Context", planted: [] },
        { heading: "Decision", planted: [] },
        { heading: "Consequences", planted: [] },
        { heading: "Alternatives considered", planted: [], weight: 0.7 },
      ],
      targetTokens: ADR_TOKENS,
    };
  });

  const notes: DocSpec[] = range(1, 12).map((n) => {
    const path = designNote(n);
    const r = rng.fork(`meta/${path}`);
    const date = addDays("2022-02-01", r.int(0, 1300));
    return {
      path: localPath(s, path),
      title: `DN-${pad(n, 2)}: ${DN_TOPICS[n - 1]}`,
      description: `Design note DN-${pad(n, 2)}, ${DN_TOPICS[n - 1]} (${date}).`,
      meta: [
        ["Author", r.pick(slots.team)],
        ["Date", date],
        ["Reviewed by", roles(r)],
        ["Related", `ADR-${pad(r.int(1, 30), 3)}`],
      ],
      sections: [
        { heading: "Background", planted: [] },
        { heading: "Measurements", planted: [] },
        { heading: "Analysis", planted: [] },
        { heading: "Proposal", planted: [] },
        { heading: "Open questions", planted: [], weight: 0.5 },
      ],
      targetTokens: DN_TOKENS,
    };
  });

  const guide: DocSpec[] = range(1, 8).map((n) => {
    const path = queryPlan(n);
    const r = rng.fork(`meta/${path}`);
    const reviewed = addDays("2024-06-01", r.int(0, 480));
    return {
      path: localPath(s, path),
      title: `Query-plan guide, part ${n}: ${QP_TOPICS[n - 1]}`,
      description: `Query-plan guide part ${n}, ${QP_TOPICS[n - 1]}.`,
      meta: [
        ["Maintainer", r.pick(slots.team)],
        ["Last reviewed", reviewed],
        ["Applies to", "the primary and the reporting replica"],
      ],
      sections: [
        { heading: "Overview", planted: [], weight: 0.6 },
        { heading: "Reading the plan", planted: [] },
        { heading: "Patterns", planted: [] },
        { heading: "Pitfalls", planted: [] },
        { heading: "Checklist", planted: [], weight: 0.5 },
      ],
      targetTokens: QP_TOKENS,
    };
  });

  const docs = [...notes, ...guide, ...adrs];
  const plantRng = rng.fork("plant");
  for (const f of facts) {
    const homeId = docId(f.home ?? "");
    const home = docAt(docs, local(f.home));
    const subject = SUBJECTS[f.id] ?? [];
    const homeLine = HOME_LINE[f.id];
    if (!homeLine) throw new Error(`${f.id}: no home wording in the performance KB`);
    const date = adrDate.get(f.home ?? "") ?? "";
    plantFact(sectionOf(home, "Decision"), homeLine(date, clause(f, f.evidence, false)), subject);
    for (const d of f.distractors) {
      const doc = docAt(docs, local(d.file));
      if (d.kind === "superseded") {
        plantFact(
          sectionOf(doc, "Decision"),
          `As of ${adrDate.get(d.file)} (superseded by ${homeId}): ${clause(f, d.evidence, false)}.`,
          subject,
        );
      } else if (d.kind === "near-duplicate") {
        plantFact(
          anySection(doc, plantRng),
          `For comparison, ${clause(f, d.evidence, true)}.`,
          subject,
        );
      } else {
        throw new Error(`${f.id}: the performance KB has no place for a ${d.kind} distractor`);
      }
    }
  }
  plantMentions(docs, facts, s, {
    templates: bank.mention,
    slots,
    rng: rng.fork("mentions"),
    forbidden,
  });
  // A short context line in each home ADR that points back at what it replaced, without a value.
  for (const [path, old] of supersedes) {
    const context = sectionOf(docAt(docs, local(path)), "Context");
    context.planted.unshift(
      `This decision revisits ${old}. ${drawFiller(bank.Context, { slots, rng: plantRng, forbidden })}`,
    );
  }

  return renderKb({
    title: "Performance knowledge base",
    intro: [
      "Design notes, the query-plan guide and the tuning ADRs of the Quillmark order service.",
      "ADRs are numbered in date order. An ADR whose status reads 'Superseded by' was replaced by the ADR it names; the replacing ADR lists it under 'Supersedes'.",
    ].join(" "),
    docs,
    bank,
    slots,
    rng: rng.fork("compose"),
    forbidden,
  });
};
