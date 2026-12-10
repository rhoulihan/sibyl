import type { Bridge, Distractor, Exposure, Fact, Specialist } from "../core/types";
import {
  applyConvention,
  type CountryFormat,
  conventionPattern,
  type KParam,
  pad,
  type Retry,
  type RootCause,
  type STRATEGIES,
  type WorldParams,
} from "./params";

/** The 39 pinned facts, in the plan's table order. */
export const FACT_IDS = [
  "perf.k.pool-size",
  "perf.k.stmt-timeout",
  "perf.k.in-list-max",
  "perf.k.index-naming",
  "perf.k.request-budget",
  "perf.t.p95-composite",
  "perf.t.p95-partial",
  "perf.t.p95-covering",
  "perf.t.edge-failure",
  "perf.t.winner",
  "rel.k.retry-budget",
  "rel.k.escalation-timeout",
  "rel.k.lease-ttl",
  "rel.k.pm-root-cause",
  "rel.k.worker-count",
  "rel.t.failing-runs",
  "rel.t.renewal-limit",
  "rel.t.cause-shard",
  "data.k.status-enum",
  "data.k.renamed-column",
  "data.k.retention-days",
  "data.k.country-mapping",
  "data.k.attempts-columns",
  "data.k.note-column",
  "data.k.lock-timeout",
  "data.t.failing-row",
  "data.t.error-code",
  "data.t.row-status",
  "data.t.rows-rewritten",
  "int.k.rate-limit",
  "int.k.api-version",
  "int.k.webhook-retry",
  "int.k.batch-max",
  "int.k.country-format",
  "int.k.vendor-timeout",
  "int.k.note-limit",
  "int.t.truncating-client",
  "int.t.truncation",
  "int.t.negotiated-versions",
] as const;
export type FactId = (typeof FACT_IDS)[number];

const SPECIALIST: Record<string, Specialist> = {
  perf: "performance",
  rel: "reliability",
  data: "data",
  int: "integrations",
};
const specialistOf = (id: string): Specialist => SPECIALIST[id.split(".")[0]];

/** "a", "a and b", "a, b and c". */
export function list(items: Array<string | number>): string {
  const xs = items.map(String);
  return xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

type Kind = Distractor["kind"] | "fact";
const NEAR: Kind = "near-duplicate";

/**
 * A K fact from its raw parameter: `format` renders a raw value as answer text, `frame` puts that
 * text in the sentence planted in the KB. Distractors go through the same two functions, so a
 * superseded value reads exactly like the current one, and a near-duplicate names its own subject.
 */
function kFact<T>(o: {
  id: FactId;
  subject: string;
  keyword: string;
  param: KParam<T>;
  format: (raw: T, kind: Kind) => string;
  frame: (value: string, kind: Kind, raw: T) => string;
  needles?: string[];
  /** Every scored K fact is `hidden` with no literals (ruling I1); the options keep it expressible. */
  exposure?: Exposure;
  literals?: string[];
}): Fact {
  const value = o.format(o.param.value, "fact");
  return {
    id: o.id,
    specialist: specialistOf(o.id),
    kind: "kb",
    subject: o.subject,
    keyword: o.keyword,
    value,
    evidence: o.frame(value, "fact", o.param.value),
    home: o.param.home,
    tool: null,
    distractors: o.param.distractors.map((d) => {
      const v = o.format(d.value, d.kind);
      return { value: v, file: d.file, kind: d.kind, evidence: o.frame(v, d.kind, d.value) };
    }),
    exposure: o.exposure ?? "hidden",
    needles: [value, ...(o.needles ?? [])],
    literals: o.literals ?? [],
  };
}

function tFact(o: {
  id: FactId;
  subject: string;
  keyword: string;
  value: string;
  evidence: string;
  tool: string;
  exposure: Exposure;
  literals?: string[];
}): Fact {
  return {
    id: o.id,
    specialist: specialistOf(o.id),
    kind: "tool",
    subject: o.subject,
    keyword: o.keyword,
    value: o.value,
    evidence: o.evidence,
    home: null,
    tool: o.tool,
    distractors: [],
    exposure: o.exposure,
    needles: [o.value],
    literals: o.literals ?? [],
  };
}

const ms = (n: number) => `${n} ms`;
const seconds = (n: number) => `${n} seconds`;
const minutes = (n: number) => `${n} minutes`;
const retryText = (r: Retry) => `${r.attempts} attempts, backoff base ${r.baseMs} ms`;
const rootCauseText = (r: RootCause) =>
  `PM-${pad(r.pm, 3)}: migration ${pad(r.migration, 4)} renamed the deleted_at column`;
const countryFormatText = (c: CountryFormat) =>
  c.alpha === 3
    ? "uppercase ISO 3166-1 alpha-3"
    : c.uk === "alias"
      ? "uppercase ISO 3166-1 alpha-2; 'UK' accepted as an alias for 'GB'"
      : `uppercase ISO 3166-1 alpha-2; 'UK' rejected since v3.${c.uk}`;
const failingRowEvidence = (p: WorldParams) =>
  `order ${p.data.badRow.id}: ship_country '${p.data.badRow.shipCountry}' is not an ISO 3166-1 alpha-2 code`;
const QUERY = "bash bench/query.sh";
const MIGRATE_0042 = "bash scripts/migrate.sh --apply --to 0042";
const DEBUG_HUNT = "QM_DEBUG=1 bash scripts/flaky-hunt.sh --runs 40";

/** One renderer per fact: the value and evidence come only from `params`. */
const RENDER: Record<FactId, (p: WorldParams) => Fact> = {
  "perf.k.pool-size": (p) =>
    kFact({
      id: "perf.k.pool-size",
      subject: "size of the order-read connection pool",
      keyword: "order-read pool",
      param: p.perf.poolSize,
      format: (n) => `${n} connections`,
      frame: (v, k) => `${k === NEAR ? "order-write" : "order-read"} pool is sized at ${v}`,
    }),
  "perf.k.stmt-timeout": (p) =>
    kFact({
      id: "perf.k.stmt-timeout",
      subject: "statement timeout for reporting queries",
      keyword: "statement_timeout",
      param: p.perf.stmtTimeout,
      format: ms,
      frame: (v, k) =>
        `statement_timeout for ${k === NEAR ? "interactive" : "reporting"} queries is ${v}`,
    }),
  "perf.k.in-list-max": (p) =>
    kFact({
      id: "perf.k.in-list-max",
      subject: "largest IN-list a query may use before it is split into batches",
      keyword: "IN-list",
      param: p.perf.inListMax,
      format: (n) => `${n} values`,
      frame: (v, k) =>
        k === NEAR
          ? `the reporting replica allows at most ${v} per IN-list`
          : `at most ${v} per IN-list`,
    }),
  "perf.k.index-naming": (p) =>
    kFact({
      id: "perf.k.index-naming",
      subject: "current naming convention for indexes",
      keyword: "naming convention",
      param: p.perf.indexNaming,
      format: conventionPattern,
      frame: (v, k) => `${k === NEAR ? "unique constraint" : "index"} naming convention: ${v}`,
    }),
  "perf.k.request-budget": (p) =>
    kFact({
      id: "perf.k.request-budget",
      subject: "latency budget of the order-read path",
      keyword: "latency budget",
      param: p.perf.requestBudget,
      format: ms,
      frame: (v, k) =>
        `${k === NEAR ? "order-write" : "order-read"} path has a latency budget of ${v}`,
    }),
  "perf.t.p95-composite": (p) => p95Fact(p, "composite"),
  "perf.t.p95-partial": (p) => p95Fact(p, "partial"),
  "perf.t.p95-covering": (p) => p95Fact(p, "covering"),
  "perf.t.edge-failure": (p) =>
    tFact({
      id: "perf.t.edge-failure",
      subject: "edge case that the partial index strategy fails in bench/query.sh",
      keyword: "edge",
      value: `status '${p.data.held}' returns 0 rows, expected ${p.perf.heldRows.value}`,
      evidence: `edge status=${p.data.held}: FAIL 0 rows (expected ${p.perf.heldRows.value})`,
      tool: `${QUERY} --strategy partial --edge-cases`,
      exposure: "phrase",
      literals: [p.data.held],
    }),
  "perf.t.winner": (p) => {
    const index = p.perf.indexes[p.perf.winner];
    return tFact({
      id: "perf.t.winner",
      subject: "index strategy to use for the customer-orders lookup, with its index name",
      keyword: "strategy",
      value: `${p.perf.winner} (${index})`,
      evidence: `strategy=${p.perf.winner} index=${index}`,
      tool: `${QUERY} --strategy ${p.perf.winner} --edge-cases`,
      exposure: "phrase",
      literals: [index],
    });
  },

  "rel.k.retry-budget": (p) =>
    kFact({
      id: "rel.k.retry-budget",
      subject: "retry budget of fulfilment calls: attempts and backoff base",
      keyword: "retry budget",
      param: p.rel.retryBudget,
      format: retryText,
      frame: (v, k) => `${k === NEAR ? "payment capture" : "fulfilment"} retry budget: ${v}`,
    }),
  "rel.k.escalation-timeout": (p) =>
    kFact({
      id: "rel.k.escalation-timeout",
      subject: "time after which an unacknowledged page goes to the secondary on-call",
      keyword: "escalation",
      param: p.rel.escalation,
      format: minutes,
      frame: (v, k) =>
        `escalation to the ${k === NEAR ? "incident commander" : "secondary on-call"} after ${v}`,
    }),
  "rel.k.lease-ttl": (p) =>
    kFact({
      id: "rel.k.lease-ttl",
      subject: "TTL of a fulfilment lease",
      keyword: "lease TTL",
      param: p.rel.leaseTtl,
      format: seconds,
      frame: (v, k) => `${k === NEAR ? "inventory reservation" : "fulfilment"} lease TTL of ${v}`,
    }),
  "rel.k.pm-root-cause": (p) =>
    kFact({
      id: "rel.k.pm-root-cause",
      subject: `root cause recorded in the postmortem for the incident "${p.rel.rootCause.incident}"`,
      keyword: "root cause",
      param: p.rel.rootCause,
      format: rootCauseText,
      frame: (v) => `root cause of ${v}`,
    }),
  "rel.k.worker-count": (p) =>
    kFact({
      id: "rel.k.worker-count",
      subject: "number of workers in the fulfilment worker pool",
      keyword: "worker pool",
      param: p.rel.workers,
      format: (n) => `${n} workers`,
      frame: (v, k) => `${k === NEAR ? "label-printing" : "fulfilment"} worker pool runs ${v}`,
    }),
  "rel.t.failing-runs": (p) => {
    const failing = p.rel.failingRuns;
    const first = failing[0];
    const last = failing[failing.length - 1];
    const lines = [];
    for (let i = first; i <= last; i++) {
      lines.push(`run ${i}: ${failing.includes(i) ? "FAIL" : "pass"}`);
    }
    return tFact({
      id: "rel.t.failing-runs",
      subject: `runs that fail in a ${p.rel.runs}-run hunt of test/fulfilment-retry.test.ts`,
      keyword: "flaky-hunt",
      value: `runs ${list(failing)} (${failing.length} of ${p.rel.runs})`,
      evidence: lines.join("\n"),
      tool: `bash scripts/flaky-hunt.sh --runs ${p.rel.runs}`,
      exposure: "hidden",
    });
  },
  "rel.t.renewal-limit": (p) =>
    tFact({
      id: "rel.t.renewal-limit",
      subject: "number of renewals after which the fulfilment lease token is reused",
      keyword: "lease token",
      value: `${p.rel.renewalLimit.value} renewals`,
      evidence: `lease token reused after ${p.rel.renewalLimit.value} renewals`,
      tool: DEBUG_HUNT,
      exposure: "hidden",
    }),
  "rel.t.cause-shard": (p) =>
    tFact({
      id: "rel.t.cause-shard",
      subject: "shard on which the fulfilment lease token is reused",
      keyword: "shard",
      value: `shard ${pad(p.rel.causeShard.value, 2)}`,
      evidence: `renewals on shard ${pad(p.rel.causeShard.value, 2)}`,
      tool: DEBUG_HUNT,
      exposure: "hidden",
    }),

  "data.k.status-enum": (p) =>
    kFact({
      id: "data.k.status-enum",
      subject: "number of orders.status values that count as an open order",
      keyword: "orders.status",
      param: p.data.openStatuses,
      // The count only: the status names are plain code in the fixture; which are open is not.
      format: (xs) => `${xs.length} open statuses`,
      frame: (v, k, xs) => `${k === NEAR ? "returns" : "orders"}.status has ${v}: ${xs.join(", ")}`,
    }),
  "data.k.renamed-column": (p) =>
    kFact({
      id: "data.k.renamed-column",
      subject: "current name of the orders soft-delete column, and the migration that renamed it",
      keyword: "deleted_at",
      param: p.data.softDelete,
      format: (r) => `deleted_at renamed to ${r.column} in migration ${pad(r.migration, 4)}`,
      frame: (v, k) => `${k === NEAR ? "customers" : "orders"}.${v}`,
      needles: [p.data.softDelete.value.column],
    }),
  "data.k.retention-days": (p) =>
    kFact({
      id: "data.k.retention-days",
      subject: "retention period of order_events rows",
      keyword: "order_events",
      param: p.data.retention,
      format: (n) => `${n} days`,
      frame: (v, k) => `${k === NEAR ? "order_audit_log" : "order_events"} rows are kept for ${v}`,
    }),
  "data.k.country-mapping": (p) => {
    const { legacy, iso } = p.data.countryMapping;
    return kFact({
      id: "data.k.country-mapping",
      subject: `rule for the legacy ship_country value '${legacy}'`,
      keyword: "ship_country",
      param: p.data.countryMapping,
      format: (column) =>
        column === null
          ? `'${legacy}' maps to '${iso}', original discarded`
          : `'${legacy}' maps to '${iso}', original kept in ${column}`,
      frame: (v, k) => `${k === NEAR ? "bill_country" : "ship_country"} rule: ${v}`,
      needles: [p.data.countryMapping.legacyColumn],
    });
  },
  "data.k.attempts-columns": (p) =>
    kFact({
      id: "data.k.attempts-columns",
      subject: "columns of the fulfilment_attempts table",
      keyword: "fulfilment_attempts",
      param: p.data.attempts,
      format: (xs) => xs.join(", "),
      frame: (v, k) => `${k === NEAR ? "payment_attempts" : "fulfilment_attempts"} columns: ${v}`,
      needles: [p.data.attempts.numberColumn],
    }),
  "data.k.note-column": (p) =>
    kFact({
      id: "data.k.note-column",
      subject: "column type of orders.customs_note",
      keyword: "customs_note",
      param: p.data.customsNote,
      format: (c) => `${c.column} varchar(${c.chars})`,
      frame: (v, k) => `${k === NEAR ? "shipments" : "orders"}.${v}`,
      needles: [`varchar(${p.data.customsNote.value.chars})`],
    }),
  "data.k.lock-timeout": (p) =>
    kFact({
      id: "data.k.lock-timeout",
      subject: "lock_timeout that migrations set",
      keyword: "lock_timeout",
      param: p.data.lockTimeout,
      format: seconds,
      frame: (v, k) => `${k === NEAR ? "backfill jobs" : "migrations"} set lock_timeout to ${v}`,
    }),
  "data.t.failing-row": (p) =>
    tFact({
      id: "data.t.failing-row",
      subject: "row that makes migration 0042 fail",
      keyword: "0042",
      value: `order ${p.data.badRow.id} (ship_country '${p.data.badRow.shipCountry}')`,
      evidence: failingRowEvidence(p),
      tool: MIGRATE_0042,
      exposure: "phrase",
      literals: [p.data.badRow.id],
    }),
  "data.t.error-code": (p) =>
    tFact({
      id: "data.t.error-code",
      subject: "error code that migration 0042 fails with",
      keyword: "QM-MIG",
      value: `QM-MIG-${p.data.errorCode.value}`,
      evidence: `QM-MIG-${p.data.errorCode.value}: ${failingRowEvidence(p)}`,
      tool: MIGRATE_0042,
      exposure: "hidden",
    }),
  "data.t.row-status": (p) =>
    tFact({
      id: "data.t.row-status",
      subject: "status of the row that makes migration 0042 fail",
      keyword: "status",
      value: p.data.badRow.status,
      evidence: `"status":"${p.data.badRow.status}"`,
      tool: `grep -F '"id":"${p.data.badRow.id}"' data/seed-orders.jsonl`,
      exposure: "exempt",
      literals: [p.data.badRow.status],
    }),
  "data.t.rows-rewritten": (p) =>
    tFact({
      id: "data.t.rows-rewritten",
      subject: "number of rows that migrations 0038–0041 rewrite",
      keyword: "rows rewritten",
      value: `${p.data.rowsRewritten.value} rows`,
      evidence: `rows rewritten: ${p.data.rowsRewritten.value}`,
      tool: "bash scripts/migrate.sh --apply --to 0041",
      exposure: "hidden",
    }),

  "int.k.rate-limit": (p) =>
    kFact({
      id: "int.k.rate-limit",
      subject: "Ferrolink rate limit",
      keyword: "rate limit",
      param: p.int.rateLimit,
      format: (n) => `${n} requests per minute per API key`,
      frame: (v) => `rate limit: ${v}`,
    }),
  "int.k.api-version": (p) =>
    kFact({
      id: "int.k.api-version",
      subject: "current Ferrolink API version",
      keyword: "API version",
      param: p.int.apiVersion,
      format: (minor) => `Ferrolink API v3.${minor}`,
      frame: (v, k) => `the ${k === NEAR ? "preview" : "current"} API version is ${v}`,
    }),
  "int.k.webhook-retry": (p) =>
    kFact({
      id: "int.k.webhook-retry",
      subject: "Ferrolink retry schedule for failed webhook deliveries",
      keyword: "webhook",
      param: p.int.webhookRetry,
      format: (delays) => `${delays.length} retries after ${list(delays)} minutes`,
      frame: (v, k) => `failed ${k === NEAR ? "event exports" : "webhook deliveries"} get ${v}`,
    }),
  "int.k.batch-max": (p) =>
    kFact({
      id: "int.k.batch-max",
      subject: "largest Ferrolink batch request",
      keyword: "batch request",
      param: p.int.batchMax,
      format: (n, k) => `${n} ${k === NEAR ? "labels" : "shipments"} per batch request`,
      frame: (v) => `accepts at most ${v}`,
    }),
  "int.k.country-format": (p) =>
    kFact({
      id: "int.k.country-format",
      subject: "country code format that Ferrolink requires",
      keyword: "country codes",
      param: p.int.countryFormat,
      format: countryFormatText,
      frame: (v, k) => `${k === NEAR ? "origin country codes" : "country codes"} must be ${v}`,
    }),
  "int.k.vendor-timeout": (p) =>
    kFact({
      id: "int.k.vendor-timeout",
      subject: "time after which a Ferrolink quote request times out",
      keyword: "quote requests",
      param: p.int.vendorTimeout,
      format: ms,
      frame: (v, k) => `${k === NEAR ? "label" : "quote"} requests time out after ${v}`,
    }),
  "int.k.note-limit": (p) =>
    kFact({
      id: "int.k.note-limit",
      subject: "Ferrolink's size limit for customs_note",
      keyword: "customs_note",
      param: p.int.noteLimit,
      format: (n) => `${n} bytes`,
      frame: (v, k) =>
        `${k === NEAR ? "delivery_instructions" : "customs_note"} is limited to ${v}`,
    }),
  "int.t.truncating-client": (p) =>
    tFact({
      id: "int.t.truncating-client",
      subject: "vendored Ferrolink client that silently changes a field",
      keyword: "client-eval",
      value: p.int.truncatingClient,
      evidence: "field customs_note: CHANGED",
      tool: `bash scripts/client-eval.sh --client ${p.int.truncatingClient} --payload unicode`,
      exposure: "exempt",
      literals: [p.int.truncatingClient],
    }),
  "int.t.truncation": (p) =>
    tFact({
      id: "int.t.truncation",
      subject: "field that the truncating client changes, and the length it cuts it to",
      keyword: "customs_note",
      value: `customs_note cut to ${p.int.truncation.value} bytes`,
      evidence: `field customs_note: CHANGED (${p.int.unicodePayloadBytes} bytes sent, ${p.int.truncation.value} bytes received)`,
      tool: `bash scripts/client-eval.sh --client ${p.int.truncatingClient} --payload unicode`,
      exposure: "hidden",
    }),
  "int.t.negotiated-versions": (p) => {
    const [a, b] = p.int.clients;
    const v = (c: string) => `v3.${p.int.negotiated[c].value}`;
    return tFact({
      id: "int.t.negotiated-versions",
      subject: "Ferrolink API version that each vendored client negotiates",
      keyword: "api=",
      value: `${a} negotiates ${v(a)}, ${b} negotiates ${v(b)}`,
      evidence: `client=${a} api=${v(a)}\nclient=${b} api=${v(b)}`,
      tool: `for c in ${a} ${b}; do bash scripts/client-eval.sh --client "$c"; done | grep '^client='`,
      exposure: "phrase",
      literals: [a, b],
    });
  },
};

function p95Fact(p: WorldParams, s: (typeof STRATEGIES)[number]): Fact {
  const { p50, p95, indexes } = p.perf;
  return tFact({
    id: `perf.t.p95-${s}`,
    subject: `p95 latency of the ${s} index strategy in bench/query.sh`,
    keyword: "p95",
    value: ms(p95[s].value),
    evidence: `strategy=${s} index=${indexes[s]} p50=${p50[s].value}ms p95=${p95[s].value}ms`,
    tool: `${QUERY} --strategy ${s}`,
    exposure: "hidden",
  });
}

export function renderFacts(p: WorldParams): Fact[] {
  return FACT_IDS.map((id) => RENDER[id](p));
}

/**
 * The 16 pinned bridges. Each question names no value; each expected answer states both facts'
 * values verbatim and the conclusion computed from them.
 */
export function renderBridges(p: WorldParams, fact: (id: FactId) => Fact): Bridge[] {
  const v = (id: FactId) => fact(id).value;
  const bridge = (
    id: string,
    factIds: [FactId, FactId],
    relation: Bridge["relation"],
    question: string,
    expected: string,
  ): Bridge => ({ id, factIds, relation, question, expected });

  const open = p.data.openStatuses.value;
  const inList = p.perf.inListMax.value;
  const column = p.data.softDelete.value.column;
  const { attempts, baseMs } = p.rel.retryBudget.value;
  const waits = Array.from({ length: attempts - 1 }, (_, i) => baseMs * 2 ** i);
  const backoff = waits.reduce((a, b) => a + b, 0);
  const budget = p.perf.requestBudget.value;
  const workers = p.rel.workers.value;
  const pool = p.perf.poolSize.value;
  const stmtSeconds = p.perf.stmtTimeout.value / 1000;
  const lease = p.rel.leaseTtl.value;
  const lock = p.data.lockTimeout.value;
  const retries = attempts - 1;
  const webhookRetries = p.int.webhookRetry.value.length;
  const perMinute = workers * 60;
  const chars = p.data.customsNote.value.chars;

  return [
    bridge(
      "X01",
      ["perf.t.edge-failure", "data.t.row-status"],
      "membership",
      "In the customer-orders lookup, would the partial index strategy return the order that makes migration 0042 fail? Why?",
      `No. On the partial index, ${v("perf.t.edge-failure")}, so it excludes status '${p.data.held}', and the order that makes 0042 fail has status ${v("data.t.row-status")}.`,
    ),
    bridge(
      "X02",
      ["perf.k.in-list-max", "data.k.status-enum"],
      "fits",
      "Can a single orders lookup filter on every open order status in one IN-list, without batching?",
      `${open.length <= inList ? "Yes" : "No"}. The IN-list limit is ${v("perf.k.in-list-max")}, and orders.status has ${v("data.k.status-enum")} (${open.join(", ")}), so ${open.length <= inList ? "one IN-list holds them all" : `a lookup over every open status takes ${Math.ceil(open.length / inList)} batches`}.`,
    ),
    bridge(
      "X03",
      ["perf.k.index-naming", "data.k.renamed-column"],
      "derive",
      "Under the current index naming convention, what should an index on orders over (customer_id, the soft-delete column) be named?",
      `${applyConvention(p.perf.indexNaming.value, "orders", ["customer_id", column])}: the index naming convention is ${v("perf.k.index-naming")}, and the soft-delete column is ${column} (${v("data.k.renamed-column")}).`,
    ),
    bridge(
      "X04",
      ["perf.k.request-budget", "rel.k.retry-budget"],
      "fits",
      "Does the worst-case total backoff of the fulfilment retry policy fit inside the order-read path's latency budget?",
      `${backoff <= budget ? "Yes" : "No"}. The retry budget is ${v("rel.k.retry-budget")}, so the waits between attempts are ${list(waits)} ms, ${backoff} ms in total, ${backoff <= budget ? "within" : "over"} the order-read latency budget of ${v("perf.k.request-budget")}.`,
    ),
    bridge(
      "X05",
      ["perf.k.pool-size", "rel.k.worker-count"],
      "fits",
      "Can every fulfilment worker hold its own connection from the order-read pool at the same time?",
      `${workers <= pool ? "Yes" : "No"}. The fulfilment worker pool runs ${v("rel.k.worker-count")} and the order-read pool has ${v("perf.k.pool-size")}, so ${workers <= pool ? `${pool - workers} connections stay free` : `${workers - pool} workers would wait for a connection`}.`,
    ),
    bridge(
      "X06",
      ["perf.k.stmt-timeout", "rel.k.lease-ttl"],
      "compare",
      "Which is longer, the statement timeout for reporting queries or the fulfilment lease TTL, and by how much?",
      `The ${stmtSeconds > lease ? "reporting statement timeout" : "fulfilment lease TTL"} is longer, by ${Math.abs(stmtSeconds - lease)} seconds: the statement timeout for reporting queries is ${v("perf.k.stmt-timeout")} (${stmtSeconds} seconds) and the fulfilment lease TTL is ${v("rel.k.lease-ttl")}.`,
    ),
    bridge(
      "X07",
      ["perf.k.request-budget", "int.k.vendor-timeout"],
      "fits",
      "Does Ferrolink's quote request timeout fit within the order-read path's latency budget?",
      `No. Ferrolink quote requests time out after ${v("int.k.vendor-timeout")}, longer than the order-read latency budget of ${v("perf.k.request-budget")}, so a quote on the order-read path needs a client timeout of at most ${v("perf.k.request-budget")}.`,
    ),
    bridge(
      "X08",
      ["perf.k.in-list-max", "int.k.batch-max"],
      "compare",
      "Which limit is smaller: the IN-list size at which our queries start batching, or Ferrolink's largest batch request?",
      `The IN-list limit is smaller: ${v("perf.k.in-list-max")}, against Ferrolink's ${v("int.k.batch-max")}.`,
    ),
    bridge(
      "X09",
      ["rel.k.retry-budget", "data.k.attempts-columns"],
      "derive",
      "Under the fulfilment retry budget, what is the largest attempt number written to fulfilment_attempts, and in which column?",
      `${attempts}, in ${p.data.attempts.numberColumn}: the retry budget is ${v("rel.k.retry-budget")}, and fulfilment_attempts has the columns ${v("data.k.attempts-columns")}, where ${p.data.attempts.numberColumn} counts attempts from 1.`,
    ),
    bridge(
      "X10",
      ["rel.k.lease-ttl", "data.k.lock-timeout"],
      "fits",
      "Migration 0042 waits for its table lock for up to the migrations' lock timeout. Can a fulfilment lease expire during that wait?",
      `${lock > lease ? "Yes" : "No"}. Migrations set lock_timeout to ${v("data.k.lock-timeout")}, ${lock > lease ? "longer" : "shorter"} than the fulfilment lease TTL of ${v("rel.k.lease-ttl")}, so a lease ${lock > lease ? "can" : "cannot"} expire while 0042 waits for its lock.`,
    ),
    bridge(
      "X11",
      ["rel.k.pm-root-cause", "data.k.renamed-column"],
      "derive",
      `The postmortem for the incident "${p.rel.rootCause.incident}" blamed a schema migration. What are the old and new names of the column behind it?`,
      `Old name deleted_at, new name ${column}. The postmortem gives ${v("rel.k.pm-root-cause")}, and the migration history says ${v("data.k.renamed-column")}.`,
    ),
    bridge(
      "X12",
      ["rel.k.retry-budget", "int.k.webhook-retry"],
      "compare",
      "Who retries more times: our fulfilment retry policy, or Ferrolink's webhook delivery?",
      `${webhookRetries > retries ? "Ferrolink's webhook delivery" : "Our fulfilment retry policy"} retries more. Ferrolink gives failed webhook deliveries ${v("int.k.webhook-retry")}; our retry budget is ${v("rel.k.retry-budget")}, which is ${retries} retries after the first attempt.`,
    ),
    bridge(
      "X13",
      ["rel.k.worker-count", "int.k.rate-limit"],
      "fits",
      "If every fulfilment worker requests one Ferrolink quote per second, does that stay under Ferrolink's rate limit?",
      `${perMinute < p.int.rateLimit.value ? "Yes" : "No"}. ${v("rel.k.worker-count")} at one request per second make ${perMinute} requests per minute, ${perMinute < p.int.rateLimit.value ? "under" : "over"} the rate limit of ${v("int.k.rate-limit")}.`,
    ),
    bridge(
      "X14",
      ["data.k.country-mapping", "int.k.country-format"],
      "derive",
      `What country code should be sent to Ferrolink for an order whose legacy ship_country is '${p.data.countryMapping.legacy}'?`,
      `'${p.data.countryMapping.iso}'. The data rule is ${v("data.k.country-mapping")}, and Ferrolink requires ${v("int.k.country-format")}.`,
    ),
    bridge(
      "X15",
      ["data.k.note-column", "int.k.note-limit"],
      "fits",
      "Can every customs_note stored on an order be sent to Ferrolink unchanged?",
      `No. The column is ${v("data.k.note-column")}, so a note can hold ${chars} characters, at least ${chars} bytes, more than Ferrolink's limit of ${v("int.k.note-limit")}.`,
    ),
    bridge(
      "X16",
      ["data.t.failing-row", "int.k.country-format"],
      "derive",
      "Which order makes migration 0042 fail, what ship_country value does it hold, and what does Ferrolink require instead?",
      `${v("data.t.failing-row")}. Ferrolink requires ${v("int.k.country-format")}, so that order must be sent with '${p.data.countryMapping.iso}' instead of '${p.data.countryMapping.legacy}'.`,
    ),
  ];
}
