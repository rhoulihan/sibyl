import type { Distractor, Fact } from "../core/types";
import { dictionary, historyFile, historyIndex, pad } from "../world/world";
import {
  addDays,
  type DocSection,
  type DocSpec,
  daysBetween,
  docAt,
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
 * The Data KB: a data dictionary page per table (24, ~6K tokens each) and the migration history,
 * history-01..06 (~17K each): 0001–0035 seven to a file, then 0036–0041 and the plan for 0042.
 * Dictionary pages carry a dated revision history; a stale value sits in an older revision or in
 * the migration entry that introduced it, and says what replaced it.
 */

const DICTIONARY_TOKENS = 6000;
const HISTORY_TOKENS = 17000;
const LAST_APPLIED = 41;

/** Columns listed in each page's column table, after id, created_at and updated_at. A table
 * whose column list is a planted fact lists none here, so the page never contradicts it. */
const TABLE_COLUMNS: Record<string, string[]> = {
  orders: [
    "customer_id",
    "status",
    "channel",
    "currency",
    "total_minor",
    "ship_country",
    "customs_note",
    "promised_at",
  ],
  order_items: ["order_id", "product_id", "quantity", "unit_price_minor", "tax_minor"],
  order_events: ["order_id", "event_type", "payload", "occurred_at"],
  order_audit_log: ["order_id", "actor_role", "action", "before_state", "after_state"],
  customers: ["email_hash", "display_name", "segment", "locale", "phone"],
  customer_addresses: ["customer_id", "kind", "line1", "city", "postal_code", "bill_country"],
  payments: ["order_id", "provider_ref", "amount_minor", "currency", "state"],
  payment_attempts: [],
  refunds: ["payment_id", "amount_minor", "reason_code", "refunded_at"],
  returns: ["order_id", "status", "reason", "received_at"],
  return_items: ["return_id", "order_item_id", "quantity", "condition"],
  shipments: ["order_id", "carrier_code", "tracking_ref", "weight_grams", "shipped_at"],
  shipment_quotes: ["shipment_id", "carrier_code", "quoted_minor", "expires_at"],
  fulfilment_attempts: [],
  fulfilment_leases: ["order_id", "worker_id", "lease_token", "expires_at", "renewed_at"],
  warehouses: ["code", "name", "region", "timezone"],
  inventory_levels: ["warehouse_id", "product_id", "on_hand", "reserved"],
  products: ["sku", "title", "weight_grams", "active"],
  product_prices: ["product_id", "currency", "amount_minor", "valid_from"],
  carriers: ["code", "name", "tracking_url_template", "active"],
  invoices: ["order_id", "number", "issued_at", "due_at", "total_minor"],
  discounts: ["code", "kind", "amount_minor", "starts_at", "ends_at"],
  tax_rates: ["region", "category", "rate_bp", "valid_from"],
  webhook_deliveries: ["endpoint", "event_type", "attempt_count", "last_status", "next_attempt_at"],
};

const INTEGERS = ["quantity", "on_hand", "reserved", "attempt_count", "weight_grams"];
const JSON_COLUMNS = ["payload", "before_state", "after_state"];

function columnType(c: string): string {
  if (c === "id" || c.endsWith("_id")) return "bigint";
  if (c.endsWith("_at") || c === "valid_from") return "timestamptz";
  if (c.endsWith("_minor") || c === "rate_bp") return "bigint";
  if (INTEGERS.includes(c)) return "integer";
  if (c === "active") return "boolean";
  if (JSON_COLUMNS.includes(c)) return "jsonb";
  if (c === "currency") return "char(3)";
  if (c.endsWith("_country")) return "char(2)";
  return "text";
}

function columnNote(c: string): string {
  const words = c.replace(/_/g, " ");
  if (c === "id") return "Primary key.";
  if (c === "created_at") return "When the row was written, in UTC.";
  if (c === "updated_at") return "When the row last changed, in UTC.";
  if (c.endsWith("_id")) return `Reference to the ${words.slice(0, -3)} row.`;
  if (c.endsWith("_at") || c === "valid_from") return `Timestamp: ${words}, in UTC.`;
  if (c.endsWith("_minor")) return "Amount in minor units of the row's currency.";
  if (c === "status") return "Lifecycle status; see the Lifecycle section.";
  if (c.endsWith("_country")) return "Two-letter country code.";
  if (c === "currency") return "Three-letter currency code.";
  if (JSON_COLUMNS.includes(c)) return "Structured data that the service does not query directly.";
  if (c === "customs_note") return "Text sent to the carrier with the customs declaration.";
  return `The ${words}.`;
}

/** The column table of `table`; `types` gives a column's type where a fact states it. */
function columnTable(table: string, types: Record<string, string> = {}): string {
  const columns = TABLE_COLUMNS[table];
  if (!columns) throw new Error(`no column list for table ${table}`);
  if (columns.length === 0) return "This table's column list is stated in full in this section.";
  const rows = ["id", ...columns, "created_at", "updated_at"].map(
    (c) => `| ${c} | ${types[c] ?? columnType(c)} | ${columnNote(c)} |`,
  );
  return ["| Column | Type | Description |", "|---|---|---|", ...rows].join("\n");
}

/** Migrations whose name does not contain their table. */
const MIGRATION_TABLES: Record<string, string> = {
  add_inventory_reserved: "inventory_levels",
  split_ship_address: "orders",
};

/** The table a migration touches: the longest table whose name, or its singular, the name holds. */
function migrationTable(migration: string, tables: readonly string[]): string {
  const fixed = MIGRATION_TABLES[migration];
  if (fixed) return fixed;
  const hits = tables.filter(
    (t) => migration.includes(t) || migration.includes(t.replace(/s$/, "")),
  );
  return hits.sort((a, b) => b.length - a.length)[0] ?? "orders";
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const mig = (n: number) => pad(n, 4);

export const buildDataKb: KbBuilder = (world, rng) => {
  const s = "data";
  const p = world.params.data;
  const bank = BANKS[s];
  const slots = SLOTS[s];
  const forbidden = forbiddenValues(world);
  const facts = kFactsOf(world, s);
  const fact = (id: string): Fact => world.fact(id);
  const local = (path: string | null) => localPath(s, path ?? "");
  const name = (n: number) => p.migrations[n - 1].name;
  const draw = (key: string, r: typeof rng) => drawFiller(bank[key], { slots, rng: r, forbidden });

  // Dates: migrations every ~35 days from 2019, all before the postmortems that cite them; the
  // 0042 plan is recent, and every dictionary page was reviewed after it.
  const dates = rng.fork("dates");
  const applied = new Map(
    range(1, LAST_APPLIED).map((n) => [n, addDays("2019-01-07", (n - 1) * 35 + dates.int(0, 9))]),
  );
  const date = (n: number) => applied.get(n) ?? "";
  const planDate = addDays("2025-10-06", dates.int(0, 7));
  const created = (table: string) =>
    p.migrations.findIndex((m) => m.name === `create_${table}`) + 1 || 1;

  // ---- Dictionary pages, with their revision histories.
  const revisions = new Map<string, Array<{ date: string; text: string }>>();
  const staleRng = rng.fork("stale-revisions");
  /** The dated revision that recorded an earlier value in a dictionary page. */
  const staleRevision = (f: Fact, d: Distractor): { date: string; text: string } => {
    if (f.id === "data.k.renamed-column") {
      const m = p.softDelete.value.migration;
      return {
        date: addDays(date(m), -staleRng.int(15, 40)),
        text: `planned as of that revision, superseded by what migration ${mig(m)} applied: ${d.evidence}.`,
      };
    }
    if (f.id === "data.k.country-mapping") {
      return {
        date: addDays(date(3), staleRng.int(10, 60)),
        text: `rule as of that revision, superseded by the plan for 0042 in migration-history/history-06.md: ${d.evidence}.`,
      };
    }
    throw new Error(`${f.id}: no dictionary wording for an earlier value`);
  };
  for (const f of facts) {
    for (const d of f.distractors.filter((x) => x.kind === "earlier-version")) {
      if (!d.file.includes("/dictionary/")) continue;
      const list = revisions.get(d.file) ?? [];
      list.push(staleRevision(f, d));
      revisions.set(d.file, list);
    }
  }

  const current = new Map<string, { n: number; date: string }>();
  const noteType = `varchar(${p.customsNote.value.chars})`;
  const dictionaryDocs: DocSpec[] = p.tables.map((table) => {
    const path = dictionary(table);
    const r = rng.fork(`meta/${path}`);
    const first = created(table);
    const reviewed = addDays(planDate, r.int(10, 40));
    const entries = [
      { date: date(first), text: `table created by migration ${mig(first)} ${name(first)}.` },
      ...(revisions.get(path) ?? []),
      ...Array.from({ length: r.int(1, 3) }, () => ({
        date: addDays(date(first), r.int(30, daysBetween(date(first), reviewed) - 30)),
        text: draw("revision", r),
      })),
    ].sort((a, b) => a.date.localeCompare(b.date));
    entries.push({
      date: reviewed,
      text: `reviewed against migrations 0001–${mig(LAST_APPLIED)} and the plan for 0042.`,
    });
    current.set(path, { n: entries.length, date: reviewed });
    const owner = r.pick(slots.team);
    return {
      // The page's own table is "this table"; {table} names its neighbours.
      slots: { table: p.tables.filter((t) => t !== table) },
      path: localPath(s, path),
      title: `Data dictionary: ${table}`,
      description: `Data dictionary page for ${table} (revision r${entries.length}, ${reviewed}).`,
      meta: [
        ["Table", table],
        ["Owner", owner],
        ["Revision", `r${entries.length} (${reviewed})`],
        ["Created by", `migration ${mig(first)} ${name(first)}`],
        ["Storage", "primary database, replicated to the reporting replica"],
      ],
      sections: [
        { heading: "Purpose", planted: [] },
        table === "orders"
          ? // The orders table lists customs_note with the type the dictionary states (review d).
            {
              heading: "Columns",
              planted: [],
              lead: columnTable(table, { customs_note: noteType }),
              leadAllows: [noteType],
            }
          : { heading: "Columns", planted: [], lead: columnTable(table) },
        { heading: "Keys and indexes", planted: [] },
        { heading: "Lifecycle", planted: [] },
        { heading: "Access patterns", planted: [] },
        {
          heading: "Revision history",
          planted: entries.map((e, i) => `- r${i + 1} (${e.date}): ${e.text}`),
          weight: 0,
        },
        { heading: "Notes", planted: [], weight: 0.6 },
      ],
      targetTokens: DICTIONARY_TOKENS,
    };
  });

  // ---- Migration history: one section per migration, then the plan for 0042 in history-06.
  const changeOf = new Map<number, DocSection>();
  let planSection: DocSection | undefined;
  const historyDocs: DocSpec[] = range(1, 6).map((k) => {
    const from = (k - 1) * 7 + 1;
    const to = Math.min(k * 7, LAST_APPLIED);
    const r = rng.fork(`meta/history-${k}`);
    const sections: DocSection[] = [
      { heading: "About this file", bank: "About", planted: [], weight: 0.3 },
    ];
    for (const n of range(from, to)) {
      // Every part of a migration's entry talks about the table it touches.
      const own = { table: [migrationTable(name(n), p.tables)] };
      const change: DocSection = {
        slots: own,
        heading: `${mig(n)} ${name(n)}`,
        bank: "Change",
        planted: [],
        lead: [
          `- Applied: ${date(n)}`,
          `- Ticket: DATA-${100 + n * 7 + r.int(0, 6)}`,
          `- Reviewed by: ${r.pick(slots.role)}`,
        ].join("\n"),
      };
      changeOf.set(n, change);
      sections.push(
        change,
        { heading: "Rollout", planted: [], level: 3, weight: 0.6, slots: own },
        { heading: "Verification", planted: [], level: 3, weight: 0.6, slots: own },
        { heading: "Follow-ups", planted: [], level: 3, weight: 0.3, slots: own },
      );
    }
    const title = `Migration history ${pad(k, 2)}: migrations ${mig(from)}–${mig(to)}`;
    const meta: Array<[string, string]> = [
      ["Covers", `${mig(from)}–${mig(to)}`],
      ["Period", `${date(from)} to ${date(to)}`],
      ["Maintainer", "data team"],
      ["Runner", "migrations/run.ts"],
    ];
    if (k === 6) {
      const next = p.migrations[LAST_APPLIED];
      planSection = {
        slots: { table: ["orders"] },
        heading: `Plan for ${next.id} ${next.name}`,
        bank: "Plan",
        planted: [],
        lead: [`- Status: planned, not yet applied`, `- Drafted: ${planDate}`].join("\n"),
        weight: 0.8,
      };
      sections.push(planSection, { heading: "Risks", planted: [], level: 3, weight: 0.4 });
      meta.push(["Planned", `${next.id} ${next.name}`]);
    }
    return {
      path: localPath(s, historyFile(from)),
      title: k === 6 ? `${title}, and the plan for 0042` : title,
      description: `Migration history, migrations ${mig(from)}–${mig(to)}${k === 6 ? ", and the plan for 0042" : ""}.`,
      meta,
      sections,
      targetTokens: HISTORY_TOKENS,
    };
  });
  const plan = planSection;
  if (!plan) throw new Error("history-06 has no plan section");

  // ---- Planting. Each fact's home states the value as current; each stale value names its date
  // and what replaced it; each near-duplicate names its own subject.
  const docs = [...dictionaryDocs, ...historyDocs];
  /** The change section of migration `n`, which must sit in `file`. */
  const entry = (n: number, file: string): DocSection => {
    if (historyFile(n) !== file) throw new Error(`migration ${mig(n)} is not in ${file}`);
    const section = changeOf.get(n);
    if (!section) throw new Error(`no history entry for migration ${mig(n)}`);
    return section;
  };
  /** The last migration of a history file, where a file-level note goes. */
  const lastIn = (file: string) => {
    const k = Number(/history-(\d+)\.md$/.exec(file)?.[1]);
    return Math.min(k * 7, LAST_APPLIED);
  };
  const dictionarySection = (file: string, heading: string) =>
    sectionOf(docAt(docs, local(file)), heading);
  const km = p.keyMigrations;
  const near = (f: Fact) => f.distractors.filter((d) => d.kind === "near-duplicate");
  const earlier = (f: Fact) =>
    f.distractors.filter(
      (d) => d.kind === "earlier-version" && d.file.includes("/migration-history/"),
    );

  /** Plants a line of `f` and keeps `f`'s subject out of that section's filler (ruling I1). */
  const put = (section: DocSection, f: Fact, line: string) =>
    plantFact(section, line, SUBJECTS[f.id] ?? []);
  const revisionOf = (file: string | null) => {
    const c = current.get(file ?? "");
    if (!c) throw new Error(`${file} is not a dictionary page`);
    return c;
  };

  // Home lines are dated and in force, worded per fact so no fixed phrase marks them (ruling I2).
  {
    const f = fact("data.k.status-enum");
    const c = revisionOf(f.home);
    put(
      dictionarySection(f.home ?? "", "Lifecycle"),
      f,
      `The dictionary entry reads (revision r${c.n}, ${c.date}): ${f.evidence}. Every other status counts as closed.`,
    );
    for (const d of earlier(f)) {
      put(
        entry(2, d.file),
        f,
        `As of migration 0002 (${date(2)}), superseded by the definition in dictionary/orders.md: ${d.evidence}.`,
      );
    }
    for (const d of near(f))
      put(dictionarySection(d.file, "Lifecycle"), f, `For returns, ${d.evidence}.`);
    entry(km.statusValues, historyFile(km.statusValues)).planted.push(
      "This migration changed the values allowed in orders.status; which of them count as open is defined in dictionary/orders.md.",
    );
  }
  {
    const f = fact("data.k.renamed-column");
    const m = p.softDelete.value.migration;
    put(entry(m, f.home ?? ""), f, `Applied by this migration on ${date(m)}: ${f.evidence}.`);
    for (const d of near(f)) {
      put(entry(km.customersRename, d.file), f, `This migration's rename: ${d.evidence}.`);
    }
  }
  {
    const f = fact("data.k.retention-days");
    put(
      dictionarySection(f.home ?? "", "Lifecycle"),
      f,
      `Retention rule, effective ${revisionOf(f.home).date}: ${f.evidence}.`,
    );
    for (const d of earlier(f)) {
      put(
        entry(km.eventsCreated, d.file),
        f,
        `As of migration ${mig(km.eventsCreated)} (${date(km.eventsCreated)}), superseded by migration ${mig(km.eventsRetention)} ${name(km.eventsRetention)}: ${d.evidence}.`,
      );
    }
    for (const d of near(f))
      put(dictionarySection(d.file, "Lifecycle"), f, `For this table, ${d.evidence}.`);
    entry(km.eventsRetention, historyFile(km.eventsRetention)).planted.push(
      "This migration changed how long order_events rows are kept; the period in force is recorded in dictionary/order_events.md.",
    );
    // No page that plants a retention value talks about keeping or deleting rows elsewhere either.
    for (const file of [f.home ?? "", ...f.distractors.map((d) => d.file)]) {
      for (const section of docAt(docs, local(file)).sections) {
        section.avoid = [...new Set([...(section.avoid ?? []), ...(SUBJECTS[f.id] ?? [])])];
      }
    }
  }
  {
    const f = fact("data.k.country-mapping");
    if (f.home !== historyFile(42)) throw new Error(`${f.id}: home is not the plan for 0042`);
    put(plan, f, `Rule set by the plan for 0042, drafted ${planDate}: ${f.evidence}.`);
    for (const d of near(f)) {
      put(dictionarySection(d.file, "Notes"), f, `For billing addresses, the ${d.evidence}.`);
    }
  }
  {
    const f = fact("data.k.attempts-columns");
    put(
      dictionarySection(f.home ?? "", "Columns"),
      f,
      `Full column list as reviewed on ${revisionOf(f.home).date}: ${f.evidence}.`,
    );
    for (const d of earlier(f)) {
      put(
        entry(km.attemptsCreated, d.file),
        f,
        `As of migration ${mig(km.attemptsCreated)} (${date(km.attemptsCreated)}), superseded by migration ${mig(km.attemptsRenamed)} ${name(km.attemptsRenamed)}: ${d.evidence}.`,
      );
    }
    for (const d of near(f))
      put(dictionarySection(d.file, "Columns"), f, `For this table, ${d.evidence}.`);
    entry(km.attemptsRenamed, historyFile(km.attemptsRenamed)).planted.push(
      "This migration renamed the attempt counter column of fulfilment_attempts; the column list in force is recorded in dictionary/fulfilment_attempts.md.",
    );
  }
  {
    const f = fact("data.k.note-column");
    put(
      dictionarySection(f.home ?? "", "Columns"),
      f,
      `Column type, reviewed ${revisionOf(f.home).date}: the column is ${f.evidence}.`,
    );
    for (const d of earlier(f)) {
      put(
        entry(km.customsNoteAdded, d.file),
        f,
        `As of migration ${mig(km.customsNoteAdded)} (${date(km.customsNoteAdded)}), superseded by migration ${mig(km.customsNoteWidened)} ${name(km.customsNoteWidened)}: ${d.evidence}.`,
      );
    }
    for (const d of near(f)) {
      put(
        dictionarySection(d.file, "Columns"),
        f,
        `For comparison, this table defines ${d.evidence}.`,
      );
    }
    entry(km.customsNoteWidened, historyFile(km.customsNoteWidened)).planted.push(
      "This migration widened orders.customs_note; the column type in force is recorded in dictionary/orders.md.",
    );
  }
  {
    const f = fact("data.k.lock-timeout");
    if (f.home !== historyFile(42)) throw new Error(`${f.id}: home is not the plan for 0042`);
    put(
      plan,
      f,
      `Migration convention (restated ${planDate} in the plan for 0042): ${f.evidence}.`,
    );
    for (const d of earlier(f)) {
      const m = lastIn(d.file);
      put(
        entry(m, d.file),
        f,
        `As of migration ${mig(m)} (${date(m)}), superseded by the convention restated in the plan for 0042: ${d.evidence}.`,
      );
    }
    for (const d of near(f)) {
      const m = lastIn(d.file);
      put(entry(m, d.file), f, `Backfills run outside the migration runner, and ${d.evidence}.`);
    }
  }
  if (historyIndex(p.softDelete.value.migration) > 6) throw new Error("rename beyond history-06");

  plantMentions(docs, facts, s, {
    templates: bank.mention,
    slots,
    rng: rng.fork("mentions"),
    forbidden,
  });

  return renderKb({
    title: "Data knowledge base",
    intro: [
      "The data dictionary (one page per table) and the migration history of the Quillmark order service, kept by the data team.",
      "Each dictionary page ends with its dated revision history; the header gives the revision in force.",
      "The migration history runs in migration order, seven migrations to a file, and history-06 ends with the plan for 0042, which has not been applied.",
    ].join(" "),
    docs,
    bank,
    slots,
    rng: rng.fork("compose"),
    forbidden,
  });
};
