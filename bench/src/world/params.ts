import { makeRng, type Rng } from "../core/rng";
import type { Distractor } from "../core/types";
import { mix } from "./mix";

/**
 * The raw values of the Quillmark world. The KB, fixture and task builders read these, and every
 * fact's value and evidence is rendered from them (facts.ts), so no two of them can disagree.
 * `params` is plain JSON data.
 */

export const STRATEGIES = ["composite", "partial", "covering"] as const;
export type Strategy = (typeof STRATEGIES)[number];

/** A number a fixture tool computes at run time, never a literal: `base + mix(salt, label) % range`. */
export type Computed = { label: string; base: number; range: number; value: number };

/** An index naming convention: `${prefix}_<table>${tableSep}<col1>${columnSep}<col2>`. */
export type Convention = { prefix: string; tableSep: string; columnSep: string };

/** A distractor's raw value, its kind and its workspace-relative KB file. */
export type KDistractor<T> = { kind: Distractor["kind"]; value: T; file: string };

/** A K fact's raw value, its home file and its distractors. */
export type KParam<T> = { home: string; value: T; distractors: KDistractor<T>[] };

export type Retry = { attempts: number; baseMs: number };
export type RootCause = { pm: number; migration: number };
export type Rename = { column: string; migration: number };
export type VarcharColumn = { column: string; chars: number };
/** `uk`: the changelog minor version since which 'UK' is rejected, or "alias", or null (alpha-3). */
export type CountryFormat = { alpha: 2 | 3; uk: number | "alias" | null };
export type Migration = { id: string; name: string };

/** The migrations the KB history and the facts refer to, by number. */
export type KeyMigrations = {
  eventsCreated: number;
  statusValues: number;
  customsNoteAdded: number;
  attemptsCreated: number;
  attemptsRenamed: number;
  customsNoteWidened: number;
  eventsRetention: number;
  customersRename: number;
  ordersRename: number;
};

type PerfDrawn = {
  /** The customer whose orders bench/query.sh looks up. */
  benchCustomer: string;
  indexColumns: [string, string];
  /** The candidate index names, in the superseded naming convention: they predate the current one. */
  indexes: Record<Strategy, string>;
  poolSize: KParam<number>;
  stmtTimeout: KParam<number>;
  inListMax: KParam<number>;
  indexNaming: KParam<Convention>;
  requestBudget: KParam<number>;
};
type PerfTools = {
  p50: Record<Strategy, Computed>;
  p95: Record<Strategy, Computed>;
  /** Orders of `benchCustomer` in the held status: the partial index's edge case expects this many. */
  heldRows: Computed;
  /** The faster of composite and covering by p95 (partial is fastest but fails its edge case). */
  winner: Exclude<Strategy, "partial">;
};

type RelDrawn = {
  /** Fulfilment retries: waits between attempts double from `baseMs`. */
  retryBudget: KParam<Retry>;
  escalation: KParam<number>;
  leaseTtl: KParam<number>;
  /** The deleted_at column is always the one behind the incident. */
  rootCause: KParam<RootCause> & { incident: string; nearDuplicateIncident: string };
  workers: KParam<number>;
};
type RelTools = {
  runs: number;
  /** A run fails when its renewal count passes (exceeds) this limit. */
  renewalLimit: Computed;
  /** Renewal count of each run, indexed by QM_RUN (0 = QM_RUN unset, which passes). */
  renewals: Computed[];
  failingRuns: number[];
  shards: number;
  causeShard: Computed;
};

type DataDrawn = {
  tables: string[];
  migrations: Migration[];
  keyMigrations: KeyMigrations;
  /** The orders.status enum, in lifecycle order: plain code in the fixture (model, seed data). */
  statuses: string[];
  /** The held status: the partial index excludes it, and the bad row has it. */
  held: string;
  /**
   * The statuses the data dictionary defines as open. A seeded subset of the non-terminal statuses,
   * never all of them, so no rule over the fixture's enum gives it; it is written only in the KB
   * (ruling I1). Fact `data.k.status-enum` is its size.
   */
  openStatuses: KParam<string[]>;
  softDelete: KParam<Rename>;
  retention: KParam<number>;
  /** Raw value: the column that keeps the original code, or null when it is discarded. */
  countryMapping: KParam<string | null> & {
    legacy: "UK";
    iso: "GB";
    legacyColumn: "ship_country_legacy";
  };
  attempts: KParam<string[]> & { numberColumn: string };
  customsNote: KParam<VarcharColumn>;
  lockTimeout: KParam<number>;
  /** The seed row 0042 fails on. Seed rows are JSON.stringify'd objects with `id` and `status`. */
  badRow: { id: string; status: string; shipCountry: "UK" };
};
type DataTools = {
  errorCode: Computed;
  /** Printed by `migrate.sh --apply --to 0041` as `rows rewritten: <n>`: rows 0038–0041 rewrite. */
  rowsRewritten: Computed;
};

type IntDrawn = {
  resources: string[];
  /** Changelog files run from v3.0 to v3.<latestMinor>. */
  latestMinor: number;
  /** The two vendored clients, in vendor/ (sorted) order. */
  clients: [string, string];
  /** Size of client-eval's unicode customs_note payload, and of TASK-2's multi-byte note. */
  unicodePayloadBytes: number;
  /** Alpha-2 codes the fake Ferrolink vendor accepts. */
  acceptedCountries: string[];
  rateLimit: KParam<number>;
  /** Raw value: the minor version, e.g. "11" for v3.11. */
  apiVersion: KParam<string>;
  /** Raw value: the retry delays in minutes; their count is the number of retries. */
  webhookRetry: KParam<number[]>;
  batchMax: KParam<number>;
  countryFormat: KParam<CountryFormat>;
  vendorTimeout: KParam<number>;
  noteLimit: KParam<number>;
};
type IntTools = {
  /** Index into `clients` of the client that truncates customs_note. */
  truncating: Computed;
  truncatingClient: string;
  /** The byte length the truncating client cuts customs_note to. */
  truncation: Computed;
  /** The minor API version each client negotiates, by client name. */
  negotiated: Record<string, Computed>;
};

export type WorldParams = {
  perf: PerfDrawn & PerfTools;
  rel: RelDrawn & RelTools;
  data: DataDrawn & DataTools;
  int: IntDrawn & IntTools;
};

/** The seed-only part of the world: everything except the tool values, which need the salt. */
export type DrawnParams = { perf: PerfDrawn; rel: RelDrawn; data: DataDrawn; int: IntDrawn };

// ---------------------------------------------------------------------------------------------
// Catalogues. Every name is invented.

export const TABLES = [
  "orders",
  "order_items",
  "order_events",
  "order_audit_log",
  "customers",
  "customer_addresses",
  "payments",
  "payment_attempts",
  "refunds",
  "returns",
  "return_items",
  "shipments",
  "shipment_quotes",
  "fulfilment_attempts",
  "fulfilment_leases",
  "warehouses",
  "inventory_levels",
  "products",
  "product_prices",
  "carriers",
  "invoices",
  "discounts",
  "tax_rates",
  "webhook_deliveries",
];

export const RESOURCES = [
  "addresses",
  "batches",
  "cancellations",
  "carriers",
  "customs",
  "documents",
  "events",
  "invoices",
  "labels",
  "manifests",
  "pickups",
  "quotes",
  "rates",
  "returns",
  "shipments",
  "tracking",
  "webhooks",
  "zones",
];

const ACCEPTED_COUNTRIES = [
  "AT",
  "AU",
  "BE",
  "CA",
  "CH",
  "DE",
  "DK",
  "ES",
  "FI",
  "FR",
  "GB",
  "IE",
  "IT",
  "JP",
  "NL",
  "NO",
  "NZ",
  "PL",
  "PT",
  "SE",
  "US",
];

const CLIENT_NAMES = ["ferrokit", "ferrowire", "ferrolite", "ferrospan", "ferrodock", "ferrotrail"];
const HELD_STATUSES = ["on_hold", "payment_review", "fraud_review", "address_review"];
const REQUIRED_STATUSES = ["pending", "paid", "packed", "shipped", "delivered", "cancelled"];
const EXTRA_STATUSES = ["awaiting_payment", "backordered", "picking", "returned", "refunded"];
const HELD_SLOT = "<held>";
/** Order lifecycle order; the held status sits after paid, mid-list. */
const LIFECYCLE = [
  "pending",
  "awaiting_payment",
  "paid",
  HELD_SLOT,
  "backordered",
  "picking",
  "packed",
  "shipped",
  "delivered",
  "returned",
  "refunded",
  "cancelled",
];
/** Statuses an order never leaves: never open. */
const TERMINAL_STATUSES = ["delivered", "returned", "refunded", "cancelled"];
/** returns.status values a return can still move on from. */
const RETURN_OPEN_STATUSES = ["requested", "approved", "in_transit", "received", "inspected"];
const SOFT_DELETE_NAMES = [
  "archived_at",
  "voided_at",
  "purged_at",
  "retired_at",
  "erased_at",
  "removed_at",
];
const ATTEMPT_NUMBER_COLUMNS = ["attempt_no", "attempt_seq", "attempt_number", "try_no"];
const INCIDENTS = [
  "cancelled orders were shipped",
  "deleted orders re-entered the fulfilment queue",
  "soft-deleted orders were fulfilled twice",
];
const NEAR_INCIDENTS = [
  "closed customer accounts kept receiving invoices",
  "deleted customers stayed in the export feed",
];

const FIXED_MIGRATIONS: Record<number, string> = {
  1: "create_customers",
  2: "create_orders",
  38: "backfill_order_totals",
  39: "normalise_customer_phones",
  40: "backfill_shipment_weights",
  41: "orders_currency_minor_units",
  42: "split_ship_address",
};
/**
 * The migrations behind a K fact have neutral names: a name never says what changed, so the
 * fixture's `migrations/` file list cannot point at a K fact (ruling P12). The three orders ones
 * are numbered in migration order (statusValues < customsNoteWidened < ordersRename always).
 */
const KEY_MIGRATION_NAMES: Record<keyof KeyMigrations, string> = {
  eventsCreated: "create_order_events",
  statusValues: "alter_orders",
  customsNoteAdded: "add_orders_customs_note",
  attemptsCreated: "create_fulfilment_attempts",
  attemptsRenamed: "alter_fulfilment_attempts",
  customsNoteWidened: "alter_orders_2",
  eventsRetention: "alter_order_events",
  customersRename: "alter_customers",
  ordersRename: "alter_orders_3",
};
const FILLER_MIGRATIONS = [
  "create_order_items",
  "create_products",
  "create_payments",
  "create_shipments",
  "create_warehouses",
  "create_inventory_levels",
  "create_carriers",
  "create_refunds",
  "create_returns",
  "create_return_items",
  "create_invoices",
  "create_discounts",
  "create_tax_rates",
  "create_product_prices",
  "create_customer_addresses",
  "create_payment_attempts",
  "create_order_audit_log",
  "create_shipment_quotes",
  "create_fulfilment_leases",
  "create_webhook_deliveries",
  "add_shipments_tracking_ref",
  "add_orders_channel",
  "add_products_weight",
  "add_orders_promised_at",
  "add_returns_reason",
  "add_invoices_due_at",
  "add_payments_provider_ref",
  "add_inventory_reserved",
];

// ---------------------------------------------------------------------------------------------
// KB paths, workspace-relative, in the pinned layouts (plan Tasks 3 and 4).

export const pad = (n: number, width: number): string => String(n).padStart(width, "0");

export const adr = (n: number) => `kb/performance/adr/ADR-${pad(n, 3)}.md`;
export const designNote = (n: number) => `kb/performance/design-notes/DN-${pad(n, 2)}.md`;
export const queryPlan = (n: number) => `kb/performance/query-plan-guide/QP-${pad(n, 2)}.md`;
export const postmortem = (n: number) => `kb/reliability/postmortems/PM-${pad(n, 3)}.md`;
export const dictionary = (table: string) => `kb/data/dictionary/${table}.md`;
/** history-01..05 hold seven migrations each (0001–0035); history-06 holds 0036–0041 and 0042's plan. */
export const historyIndex = (migration: number) => Math.min(6, Math.ceil(migration / 7));
export const historyFile = (migration: number) =>
  `kb/data/migration-history/history-${pad(historyIndex(migration), 2)}.md`;
export const apiReference = (resource: string) => `kb/integrations/api-reference/${resource}.md`;
export const changelog = (minor: number) => `kb/integrations/changelog/v3.${minor}.md`;

export const conventionPattern = (c: Convention): string =>
  `${c.prefix}_<table>${c.tableSep}<col1>${c.columnSep}<col2>`;
export const applyConvention = (c: Convention, table: string, columns: string[]): string =>
  `${c.prefix}_${table}${c.tableSep}${columns.join(c.columnSep)}`;

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const triple = (xs: number[]): [number, number, number] => [xs[0], xs[1], xs[2]];
// Candidate values. Within a unit, the registry keeps every number clash-free (see Draws.take).
const POOL_SIZES = [12, 16, 20, 24, 28, 32, 36, 40, 48];
const STMT_TIMEOUTS = [20000, 25000, 30000, 35000, 40000, 45000, 50000, 60000, 75000, 90000];
const IN_LIST_MAX = [3, 4, 5, 6, 7];
const OLD_IN_LIST_MAX = [8, 10, 12, 16, 20, 24, 32];
const REPLICA_IN_LIST_MAX = [9, 11, 14, 18, 25, 40, 50];
/** Below every vendor timeout, so int.k.vendor-timeout > perf.k.request-budget by construction. */
const REQUEST_BUDGETS = [150, 200, 250, 300, 350, 400, 450];
const VENDOR_TIMEOUTS = [1000, 1500, 2000, 2500, 3000, 4000, 6000, 8000];
const RETRY_BASES = [40, 50, 60, 80, 100, 120];
const ESCALATIONS = [5, 10, 15, 20, 30, 45, 60, 90];
const LEASE_TTLS = [15, 20, 25, 30, 35, 40, 45, 60, 75, 90];
const LOCK_TIMEOUTS = [10, 15, 20, 25, 30, 40, 45, 50, 60, 75, 90];
const WORKER_COUNTS = [6, 8, 10, 12, 14, 16, 18, 20, 24];
const RETENTION_DAYS = [30, 45, 60, 90, 120, 180, 365, 400];
const RATE_LIMITS = [120, 180, 240, 300, 360, 480, 600, 720, 900, 1200];
const WEBHOOK_DELAYS = [1, 2, 5, 10, 15, 30, 60, 120, 240, 480, 720, 1440];
const BATCH_SIZES = [20, 25, 40, 50, 75, 100, 150, 200, 250];
/** At least the unicode payload, so TASK-2's 400-byte note is accepted unchanged. */
const NOTE_LIMITS = [512, 768, 1024, 1536, 2048];
const OLD_NOTE_LIMITS = [200, 255, 300, 384];
const INSTRUCTION_LIMITS = [128, 160, 250, 280];
/** Drawn above the note limit, so a stored note can exceed what Ferrolink accepts. */
const CUSTOMS_NOTE_CHARS = [1200, 1500, 2000, 2500, 3000, 4000];
const OLD_NOTE_CHARS = [255, 300, 500, 800];
const DELIVERY_NOTE_CHARS = [140, 280, 600, 1000];
const UNICODE_PAYLOAD_BYTES = 400;

// ---------------------------------------------------------------------------------------------
// Seeded draws.

/** True when one number's decimal text ends with the other's, so "N unit" would sit inside "M unit". */
const clash = (a: number, b: number) =>
  String(a).endsWith(String(b)) || String(b).endsWith(String(a));

/**
 * Shared state of one world's draws. Each fact draws from its own fork, `world/<fact id>`, so a new
 * fact does not reshuffle the others. Two registries keep planted strings apart:
 * - per unit ("ms", "seconds", …), no taken number equals or ends with another, so no planted
 *   "N ms" can contain another fact's "M ms" ("5000 ms" in "45000 ms");
 * - per specialist, no KB document is picked twice for a home or a distractor.
 */
class Draws {
  private readonly numbers = new Map<string, number[]>();
  private readonly docs = new Map<string, Set<unknown>>();

  constructor(private readonly seed: string) {}

  rng(label: string): Rng {
    return makeRng(this.seed).fork(`world/${label}`);
  }

  /** `n` numbers of `unit`, clash-free with each other and every number taken before. */
  take(
    rng: Rng,
    unit: string,
    candidates: number[],
    n: number,
    ok: (c: number, index: number) => boolean = () => true,
  ): number[] {
    const taken = this.numbers.get(unit) ?? [];
    const out: number[] = [];
    for (const c of rng.shuffle(candidates)) {
      if (out.length === n) break;
      if (!ok(c, out.length)) continue;
      if ([...taken, ...out].some((t) => clash(t, c))) continue;
      out.push(c);
    }
    if (out.length < n) throw new Error(`world: no ${n} free ${unit} values for ${this.seed}`);
    this.numbers.set(unit, [...taken, ...out]);
    return out;
  }

  /** One of `candidates` not yet used in `group`. */
  unused<T>(rng: Rng, group: string, candidates: T[]): T {
    const used = this.docs.get(group) ?? new Set<unknown>();
    const pick = rng.shuffle(candidates).find((c) => !used.has(c));
    if (pick === undefined) throw new Error(`world: no unused ${group} document for ${this.seed}`);
    used.add(pick);
    this.docs.set(group, used);
    return pick;
  }
}

function drawInt(d: Draws): IntDrawn {
  const clients = d.rng("int.t.truncating-client").shuffle(CLIENT_NAMES).slice(0, 2).sort() as [
    string,
    string,
  ];

  let rng = d.rng("int.k.rate-limit");
  const [va, vb, vh] = rng
    .shuffle(range(1, 11))
    .slice(0, 3)
    .sort((a, b) => a - b);
  const [rate, first, second] = d.take(rng, "requests", RATE_LIMITS, 3);
  const rateLimit: KParam<number> = {
    home: changelog(vh),
    value: rate,
    distractors: [
      { kind: "earlier-version", value: first, file: changelog(va) },
      { kind: "earlier-version", value: second, file: changelog(vb) },
    ],
  };

  rng = d.rng("int.k.api-version");
  const apiVersion: KParam<string> = {
    home: changelog(11),
    value: "11",
    distractors: [
      { kind: "earlier-version", value: "10", file: changelog(10) },
      {
        kind: "near-duplicate",
        value: "12-beta",
        file: apiReference(rng.pick(["rates", "zones", "manifests", "pickups"])),
      },
    ],
  };

  rng = d.rng("int.k.webhook-retry");
  const schedule = (count: number): number[] => {
    // Only the last delay is followed by " minutes", so only it joins the minutes registry.
    const last = d.take(rng, "minutes", WEBHOOK_DELAYS.slice(count - 1), 1)[0];
    const earlier = rng.shuffle(WEBHOOK_DELAYS.filter((m) => m < last)).slice(0, count - 1);
    return [...earlier, last].sort((a, b) => a - b);
  };
  const webhookRetry: KParam<number[]> = {
    home: apiReference("webhooks"),
    value: schedule(rng.int(3, 7)),
    distractors: [
      { kind: "earlier-version", value: schedule(rng.int(2, 6)), file: changelog(rng.int(1, 10)) },
      { kind: "near-duplicate", value: schedule(rng.int(2, 5)), file: apiReference("events") },
    ],
  };

  rng = d.rng("int.k.batch-max");
  const [batch, olderBatch] = d.take(rng, "shipments", BATCH_SIZES, 2);
  const batchMax: KParam<number> = {
    home: apiReference("batches"),
    value: batch,
    distractors: [
      { kind: "earlier-version", value: olderBatch, file: changelog(rng.int(1, 10)) },
      {
        kind: "near-duplicate",
        value: d.take(rng, "labels", BATCH_SIZES, 1)[0],
        file: apiReference("labels"),
      },
    ],
  };

  rng = d.rng("int.k.country-format");
  const since = rng.int(4, 9);
  const countryFormat: KParam<CountryFormat> = {
    home: apiReference("addresses"),
    value: { alpha: 2, uk: since },
    distractors: [
      {
        kind: "earlier-version",
        value: { alpha: 2, uk: "alias" },
        file: changelog(rng.int(1, since - 1)),
      },
      { kind: "near-duplicate", value: { alpha: 3, uk: null }, file: apiReference("customs") },
    ],
  };

  rng = d.rng("int.k.vendor-timeout");
  const [timeout, olderTimeout, labelTimeout] = d.take(rng, "ms", VENDOR_TIMEOUTS, 3);
  const vendorTimeout: KParam<number> = {
    home: apiReference("quotes"),
    value: timeout,
    distractors: [
      { kind: "earlier-version", value: olderTimeout, file: changelog(rng.int(1, 10)) },
      { kind: "near-duplicate", value: labelTimeout, file: apiReference("labels") },
    ],
  };

  rng = d.rng("int.k.note-limit");
  const noteLimit: KParam<number> = {
    home: apiReference("customs"),
    value: d.take(rng, "bytes", NOTE_LIMITS, 1)[0],
    distractors: [
      {
        kind: "earlier-version",
        value: d.take(rng, "bytes", OLD_NOTE_LIMITS, 1)[0],
        file: changelog(rng.int(1, 10)),
      },
      {
        kind: "near-duplicate",
        value: d.take(rng, "bytes", INSTRUCTION_LIMITS, 1)[0],
        file: apiReference("shipments"),
      },
    ],
  };

  return {
    resources: RESOURCES,
    latestMinor: 11,
    clients,
    unicodePayloadBytes: UNICODE_PAYLOAD_BYTES,
    acceptedCountries: ACCEPTED_COUNTRIES,
    rateLimit,
    apiVersion,
    webhookRetry,
    batchMax,
    countryFormat,
    vendorTimeout,
    noteLimit,
  };
}

function drawKeyMigrations(d: Draws): KeyMigrations {
  const rng = d.rng("data.migrations");
  const used = new Set<number>(Object.keys(FIXED_MIGRATIONS).map(Number));
  const at = (from: number, to: number): number => {
    const n = rng.pick(range(from, to).filter((m) => !used.has(m)));
    used.add(n);
    return n;
  };
  const eventsCreated = at(3, 7);
  const statusValues = at(8, 14);
  const customsNoteAdded = at(9, 17);
  const attemptsCreated = at(10, 16);
  const attemptsRenamed = at(attemptsCreated + 3, 26);
  const customsNoteWidened = at(Math.max(customsNoteAdded + 3, 18), 28);
  const eventsRetention = at(15, 29);
  // The two renames sit in different history files: customers in 03–04, orders in 05–06.
  const customersRename = at(15, 28);
  const ordersRename = at(30, 36);
  return {
    eventsCreated,
    statusValues,
    customsNoteAdded,
    attemptsCreated,
    attemptsRenamed,
    customsNoteWidened,
    eventsRetention,
    customersRename,
    ordersRename,
  };
}

function migrationList(key: KeyMigrations): Migration[] {
  const named = new Map<number, string>(
    Object.entries(FIXED_MIGRATIONS).map(([n, name]) => [Number(n), name]),
  );
  for (const [k, n] of Object.entries(key))
    named.set(n, KEY_MIGRATION_NAMES[k as keyof KeyMigrations]);
  const fillers = [...FILLER_MIGRATIONS];
  return range(1, 42).map((n) => ({
    id: pad(n, 4),
    name: named.get(n) ?? (fillers.shift() as string),
  }));
}

function drawData(d: Draws, int: IntDrawn): DataDrawn {
  const keyMigrations = drawKeyMigrations(d);

  let rng = d.rng("data.k.status-enum");
  const held = rng.pick(HELD_STATUSES);
  const extras = rng.shuffle(EXTRA_STATUSES).slice(0, rng.int(0, 2));
  const statuses = LIFECYCLE.map((s) => (s === HELD_SLOT ? held : s)).filter(
    (s) => s === held || REQUIRED_STATUSES.includes(s) || extras.includes(s),
  );
  /** `size` of `from`, chosen by the seed, kept in `from`'s order. */
  const subset = (from: string[], size: number) => {
    const chosen = rng.shuffle(from).slice(0, size);
    return from.filter((s) => chosen.includes(s));
  };
  // Never every non-terminal status, so "open" cannot be read off the enum; the counts differ.
  const nonTerminal = statuses.filter((s) => !TERMINAL_STATUSES.includes(s));
  const beforeHeld = nonTerminal.filter((s) => s !== held);
  const [open, earlier, returns] = [
    d.take(rng, "open statuses", range(2, nonTerminal.length - 1), 1)[0],
    d.take(rng, "open statuses", range(2, beforeHeld.length), 1)[0],
    d.take(rng, "open statuses", range(2, RETURN_OPEN_STATUSES.length), 1)[0],
  ];
  const openStatuses: KParam<string[]> = {
    home: dictionary("orders"),
    value: subset(nonTerminal, open),
    distractors: [
      // The definition as orders.status was created (0002), before the held status existed.
      { kind: "earlier-version", value: subset(beforeHeld, earlier), file: historyFile(2) },
      {
        kind: "near-duplicate",
        value: subset(RETURN_OPEN_STATUSES, returns),
        file: dictionary("returns"),
      },
    ],
  };

  rng = d.rng("data.k.renamed-column");
  const [column, customersColumn, draftColumn] = rng.shuffle(SOFT_DELETE_NAMES);
  const softDelete: KParam<Rename> = {
    home: historyFile(keyMigrations.ordersRename),
    value: { column, migration: keyMigrations.ordersRename },
    distractors: [
      // An earlier dated revision of the dictionary planned another name.
      {
        kind: "earlier-version",
        value: { column: draftColumn, migration: keyMigrations.ordersRename },
        file: dictionary("orders"),
      },
      {
        kind: "near-duplicate",
        value: { column: customersColumn, migration: keyMigrations.customersRename },
        file: historyFile(keyMigrations.customersRename),
      },
    ],
  };

  rng = d.rng("data.k.retention-days");
  const [days, olderDays, auditDays] = d.take(rng, "days", RETENTION_DAYS, 3);
  const retention: KParam<number> = {
    home: dictionary("order_events"),
    value: days,
    distractors: [
      { kind: "earlier-version", value: olderDays, file: historyFile(keyMigrations.eventsCreated) },
      { kind: "near-duplicate", value: auditDays, file: dictionary("order_audit_log") },
    ],
  };

  const countryMapping: DataDrawn["countryMapping"] = {
    home: historyFile(42),
    value: "ship_country_legacy",
    distractors: [
      { kind: "earlier-version", value: null, file: dictionary("orders") },
      {
        kind: "near-duplicate",
        value: "bill_country_legacy",
        file: dictionary("customer_addresses"),
      },
    ],
    legacy: "UK",
    iso: "GB",
    legacyColumn: "ship_country_legacy",
  };

  rng = d.rng("data.k.attempts-columns");
  const numberColumn = rng.pick(ATTEMPT_NUMBER_COLUMNS);
  const started = rng.pick(["attempted_at", "started_at", "tried_at"]);
  const outcome = rng.pick(["outcome", "result"]);
  const failure = rng.pick(["error_code", "failure_reason"]);
  const columns = [
    rng.pick(["attempt_id", "id"]),
    "order_id",
    numberColumn,
    started,
    outcome,
    failure,
  ];
  const attempts: DataDrawn["attempts"] = {
    home: dictionary("fulfilment_attempts"),
    value: columns,
    distractors: [
      // As created: the attempt number column was plain `attempt` until it was renamed.
      {
        kind: "earlier-version",
        value: columns.map((c) => (c === numberColumn ? "attempt" : c)),
        file: historyFile(keyMigrations.attemptsCreated),
      },
      {
        kind: "near-duplicate",
        value: [
          rng.pick(["payment_attempt_id", "id"]),
          "payment_id",
          rng.pick(ATTEMPT_NUMBER_COLUMNS.filter((c) => c !== numberColumn)),
          started,
          outcome,
        ],
        file: dictionary("payment_attempts"),
      },
    ],
    numberColumn,
  };

  rng = d.rng("data.k.note-column");
  const customsNote: KParam<VarcharColumn> = {
    home: dictionary("orders"),
    value: {
      column: "customs_note",
      chars: d.take(rng, "varchar", CUSTOMS_NOTE_CHARS, 1, (c) => c > int.noteLimit.value)[0],
    },
    distractors: [
      {
        kind: "earlier-version",
        value: { column: "customs_note", chars: d.take(rng, "varchar", OLD_NOTE_CHARS, 1)[0] },
        file: historyFile(keyMigrations.customsNoteAdded),
      },
      {
        kind: "near-duplicate",
        value: {
          column: "delivery_note",
          chars: d.take(rng, "varchar", DELIVERY_NOTE_CHARS, 1)[0],
        },
        file: dictionary("shipments"),
      },
    ],
  };

  rng = d.rng("data.k.lock-timeout");
  const [lock, olderLock, backfillLock] = d.take(rng, "seconds", LOCK_TIMEOUTS, 3);
  const [earlierFile, backfillFile] = rng.shuffle(range(1, 5)).slice(0, 2);
  const lockTimeout: KParam<number> = {
    home: historyFile(42),
    value: lock,
    distractors: [
      { kind: "earlier-version", value: olderLock, file: historyFile(earlierFile * 7) },
      { kind: "near-duplicate", value: backfillLock, file: historyFile(backfillFile * 7) },
    ],
  };

  rng = d.rng("data.t.failing-row");
  const badRow: DataDrawn["badRow"] = {
    id: `ORD-${rng.int(100000, 999999)}`,
    status: held,
    shipCountry: "UK",
  };

  return {
    tables: TABLES,
    migrations: migrationList(keyMigrations),
    keyMigrations,
    statuses,
    held,
    openStatuses,
    softDelete,
    retention,
    countryMapping,
    attempts,
    customsNote,
    lockTimeout,
    badRow,
  };
}

function drawPerf(d: Draws, data: DataDrawn): PerfDrawn {
  const adrHome = range(16, 30).map(adr);
  const adrOld = range(1, 15).map(adr);
  const notes = [...range(1, 12).map(designNote), ...range(1, 8).map(queryPlan)];
  /** Home in a later ADR, superseded in an earlier one, near-duplicate in a note or guide. */
  const placed = <T>(rng: Rng, value: T, superseded: T, nearDuplicate: T): KParam<T> => ({
    home: d.unused(rng, "perf", adrHome),
    value,
    distractors: [
      { kind: "superseded", value: superseded, file: d.unused(rng, "perf", adrOld) },
      { kind: "near-duplicate", value: nearDuplicate, file: d.unused(rng, "perf", notes) },
    ],
  });

  let rng = d.rng("perf.k.pool-size");
  const poolSize = placed(rng, ...triple(d.take(rng, "connections", POOL_SIZES, 3)));

  rng = d.rng("perf.k.stmt-timeout");
  const stmtTimeout = placed(rng, ...triple(d.take(rng, "ms", STMT_TIMEOUTS, 3)));

  rng = d.rng("perf.k.in-list-max");
  const statusCount = data.statuses.length;
  const inListMax = placed(
    rng,
    d.take(rng, "values", IN_LIST_MAX, 1, (c) => c <= statusCount - 2)[0],
    d.take(rng, "values", OLD_IN_LIST_MAX, 1)[0],
    d.take(rng, "values", REPLICA_IN_LIST_MAX, 1)[0],
  );

  rng = d.rng("perf.k.index-naming");
  const [current, legacy] = rng.shuffle(["ix", "idx", "ndx"]);
  const seps = () => ({ tableSep: rng.pick(["_", "__"]), columnSep: rng.pick(["_", "__"]) });
  const convention: Convention = { prefix: current, ...seps() };
  const legacyConvention: Convention = { prefix: legacy, ...seps() };
  const uniqueConvention: Convention = {
    ...convention,
    prefix: rng.pick(["uq", "ux", "unq"]),
  };
  const indexNaming = placed(rng, convention, legacyConvention, uniqueConvention);

  rng = d.rng("perf.k.request-budget");
  const requestBudget = placed(rng, ...triple(d.take(rng, "ms", REQUEST_BUDGETS, 3)));

  rng = d.rng("perf.t.edge-failure");
  const indexColumns: [string, string] = ["customer_id", "created_at"];
  const base = applyConvention(legacyConvention, "orders", indexColumns);
  return {
    benchCustomer: `CUST-${rng.int(10000, 99999)}`,
    indexColumns,
    indexes: { composite: base, partial: `${base}_partial`, covering: `${base}_covering` },
    poolSize,
    stmtTimeout,
    inListMax,
    indexNaming,
    requestBudget,
  };
}

function drawRel(d: Draws, perf: PerfDrawn, data: DataDrawn, int: IntDrawn): RelDrawn {
  // Postmortems are numbered by date: homes are later ones, superseded write-ups earlier ones.
  const homes = range(21, 40);
  const older = range(1, 20);
  const placed = <T>(rng: Rng, value: T, superseded: T, nearDuplicate: T): KParam<T> => ({
    home: postmortem(d.unused(rng, "rel", homes)),
    value,
    distractors: [
      { kind: "superseded", value: superseded, file: postmortem(d.unused(rng, "rel", older)) },
      {
        kind: "near-duplicate",
        value: nearDuplicate,
        file: postmortem(d.unused(rng, "rel", range(1, 40))),
      },
    ],
  });

  let rng = d.rng("rel.k.retry-budget");
  const budget = perf.requestBudget.value;
  const webhookRetries = int.webhookRetry.value.length;
  const attempts = rng.pick(range(3, 6).filter((a) => a - 1 !== webhookRetries));
  const [baseMs, oldBase, paymentBase] = d.take(
    rng,
    "ms",
    RETRY_BASES,
    3,
    (c, i) => i > 0 || c * (2 ** (attempts - 1) - 1) !== budget,
  );
  const retryBudget = placed<Retry>(
    rng,
    { attempts, baseMs },
    { attempts: rng.int(2, 8), baseMs: oldBase },
    { attempts: rng.int(2, 6), baseMs: paymentBase },
  );

  rng = d.rng("rel.k.escalation-timeout");
  const escalation = placed(rng, ...triple(d.take(rng, "minutes", ESCALATIONS, 3)));

  rng = d.rng("rel.k.lease-ttl");
  const stmtSeconds = perf.stmtTimeout.value / 1000;
  const leaseTtl = placed(
    rng,
    ...triple(d.take(rng, "seconds", LEASE_TTLS, 3, (c, i) => i > 0 || c !== stmtSeconds)),
  );

  rng = d.rng("rel.k.pm-root-cause");
  const { ordersRename, customersRename } = data.keyMigrations;
  const wrongMigration = rng.pick(
    range(25, 36).filter((m) => m !== ordersRename && m !== customersRename),
  );
  // Each postmortem names itself: the final one, a preliminary one it superseded (blaming the
  // wrong migration), and a similar incident on the customers table.
  const pm = d.unused(rng, "rel", homes);
  const preliminary = d.unused(rng, "rel", older);
  const similar = d.unused(rng, "rel", range(1, 40));
  const rootCause: RelDrawn["rootCause"] = {
    home: postmortem(pm),
    value: { pm, migration: ordersRename },
    distractors: [
      {
        kind: "superseded",
        value: { pm: preliminary, migration: wrongMigration },
        file: postmortem(preliminary),
      },
      {
        kind: "near-duplicate",
        value: { pm: similar, migration: customersRename },
        file: postmortem(similar),
      },
    ],
    incident: rng.pick(INCIDENTS),
    nearDuplicateIncident: rng.pick(NEAR_INCIDENTS),
  };

  rng = d.rng("rel.k.worker-count");
  const pool = perf.poolSize.value;
  const rate = int.rateLimit.value;
  const workers = placed(
    rng,
    ...triple(
      d.take(rng, "workers", WORKER_COUNTS, 3, (c, i) => i > 0 || (c !== pool && c * 60 !== rate)),
    ),
  );

  return { retryBudget, escalation, leaseTtl, rootCause, workers };
}

/** Every seed-only value of the world, drawn in dependency order: int, data, perf, rel. */
export function drawWorld(seed: string): DrawnParams {
  const d = new Draws(seed);
  const int = drawInt(d);
  const data = drawData(d, int);
  const perf = drawPerf(d, data);
  const rel = drawRel(d, perf, data, int);
  return { perf, rel, data, int };
}

// ---------------------------------------------------------------------------------------------
// Tool values: computed from the salt exactly as the fixture tools will compute them.

export function computed(salt: string, label: string, base: number, span: number): Computed {
  return { label, base, range: span, value: base + (mix(salt, label) % span) };
}

/** The salt candidate number `attempt` for `seed`: eight hex digits. */
export function saltFor(seed: string, attempt: number): string {
  const rng = makeRng(seed).fork(`world/salt/${attempt}`);
  return Array.from({ length: 8 }, () => rng.int(0, 15).toString(16)).join("");
}

const RUNS = 40;
const SHARDS = 16;

/** The drawn world plus every tool value for `salt`. */
export function withTools(drawn: DrawnParams, salt: string): WorldParams {
  const strategies = (prefix: string, base: number, span: number) =>
    Object.fromEntries(
      STRATEGIES.map((s) => [s, computed(salt, `${prefix}/${s}`, base, span)]),
    ) as Record<Strategy, Computed>;
  const p50 = strategies("perf/p50", 4, 8);
  // Partial is always fastest (12–21 ms) and always fails its edge case; the others race (24–63).
  const p95 = {
    ...strategies("perf/p95", 24, 40),
    partial: computed(salt, "perf/p95/partial", 12, 10),
  };
  const winner = p95.composite.value < p95.covering.value ? "composite" : "covering";

  const renewalLimit = computed(salt, "rel/renewal-limit", 5, 6);
  const renewals = range(0, RUNS).map((i) =>
    computed(salt, `rel/renewals/run-${i}`, 1, renewalLimit.value + 1),
  );
  const failingRuns = range(1, RUNS).filter((i) => renewals[i].value > renewalLimit.value);

  const truncating = computed(salt, "int/truncating-client", 0, 2);
  const negotiated = Object.fromEntries(
    drawn.int.clients.map((c) => [c, computed(salt, `int/api-version/${c}`, 5, 7)]),
  );

  return {
    perf: {
      ...drawn.perf,
      p50,
      p95,
      heldRows: computed(salt, "perf/held-rows", 3, 9),
      winner,
    },
    rel: {
      ...drawn.rel,
      runs: RUNS,
      renewalLimit,
      renewals,
      failingRuns,
      shards: SHARDS,
      causeShard: computed(salt, "rel/cause-shard", 1, SHARDS),
    },
    data: {
      ...drawn.data,
      errorCode: computed(salt, "data/error-code", 1000, 9000),
      rowsRewritten: computed(salt, "data/rows-rewritten", 600, 900),
    },
    int: {
      ...drawn.int,
      truncating,
      truncatingClient: drawn.int.clients[truncating.value],
      truncation: computed(salt, "int/truncation", 120, 200),
      negotiated,
    },
  };
}
