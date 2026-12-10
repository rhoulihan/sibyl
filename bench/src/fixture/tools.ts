import { makeRng, type Rng } from "../core/rng";
import { MIX_SOURCE } from "../world/mix";
import type { World } from "../world/world";

/**
 * The fixture's developer tools, migrations and seed data. Every number a T fact needs is either
 * computed at run time from `tools/mix.js` (the same `mix` and salt as the generator) or counted
 * from the seed data at run time; none is written in a file (ruling: T values are never literals).
 * The tools only print: none writes to the repository.
 */

const code = (...lines: string[]) => `${lines.join("\n")}\n`;
const NODE = "node --experimental-strip-types --disable-warning=ExperimentalWarning";

/**
 * `tools/mix.js`: `MIX_SOURCE` verbatim, the salt, and one function per simulated number. The
 * labels, bases and ranges are those of `withTools` in params.ts, so each function prints exactly
 * the value the registry holds.
 */
function mixJs(w: World): string {
  return code(
    "// Deterministic numbers for the local harness: simulated latencies, lease renewals, vendor",
    "// behaviour and error codes. Each is base + mix(SALT, label) % range, so every run of a tool",
    "// prints the same numbers for the same checkout.",
    "",
    MIX_SOURCE.trimEnd(),
    "",
    "export { mix };",
    "",
    `export const SALT = "${w.salt}";`,
    "",
    "export function knob(label, base, range) {",
    "  return base + (mix(SALT, label) % range);",
    "}",
    "",
    "/** Simulated p50 latency of the customer-orders lookup on an index strategy, in ms. */",
    "export function p50(strategy) {",
    '  return knob("perf/p50/" + strategy, 4, 8);',
    "}",
    "",
    "/** Simulated p95 latency of the customer-orders lookup on an index strategy, in ms. */",
    "export function p95(strategy) {",
    '  if (strategy === "partial") return knob("perf/p95/partial", 12, 10);',
    '  return knob("perf/p95/" + strategy, 24, 40);',
    "}",
    "",
    "/** Size of a lease's token ring, less one. */",
    "export function renewalLimit() {",
    '  return knob("rel/renewal-limit", 5, 6);',
    "}",
    "",
    "/** Lease renewals a slow first warehouse pick needs in flaky-hunt run `run` (0: QM_RUN unset). */",
    "export function renewalsInRun(run) {",
    '  return knob("rel/renewals/run-" + run, 1, renewalLimit() + 1);',
    "}",
    "",
    "/** The shard the simulated warehouse leases orders on. */",
    "export function leaseShard() {",
    '  return knob("rel/cause-shard", 1, 16);',
    "}",
    "",
    "/** The QM-MIG code the migration runner reports for a row it cannot migrate. */",
    "export function migrationErrorCode() {",
    '  return knob("data/error-code", 1000, 9000);',
    "}",
    "",
    "/** The customs_note size, in bytes, that a vendored client enforces. */",
    "export function noteCutBytes() {",
    '  return knob("int/truncation", 120, 200);',
    "}",
    "",
    "/** The Ferrolink API minor version a vendored client negotiates. */",
    "export function apiMinor(client) {",
    '  return knob("int/api-version/" + client, 5, 7);',
    "}",
  );
}

/** Multi-byte text that opens and closes the unicode customs note; the middle is ASCII. */
const NOTE_HEAD = "Zollinhalt: Ölgemälde, Kupferstiche, Gewürzdosen; 東京の茶葉 — ";
const NOTE_TAIL = " — Ne pas plier. 取扱注意。 Не кантовать.";
const NOTE_BODY =
  "Contents: framed prints, loose-leaf tea and spice tins, gift-wrapped together; the declared value covers the goods only, not the packaging; fragile, keep dry and upright in transit; deliver to the reception desk on weekdays; the sender ships replacements free of charge on request; ";

/**
 * The unicode customs note: exactly `bytes` UTF-8 bytes, multi-byte at both ends, and ASCII over
 * every byte offset from `cutBase` to `cutBase + cutRange`, so a cut at any length the truncating
 * client can draw lands on a character boundary. It holds no digit.
 */
export function unicodeNote(bytes: number, cutBase: number, cutRange: number): string {
  const len = (s: string) => Buffer.byteLength(s, "utf8");
  const middle = bytes - len(NOTE_HEAD) - len(NOTE_TAIL);
  let body = "";
  while (body.length < middle) body += NOTE_BODY;
  const note = NOTE_HEAD + body.slice(0, middle) + NOTE_TAIL;
  if (
    len(note) !== bytes ||
    len(NOTE_HEAD) > cutBase ||
    len(NOTE_HEAD) + middle < cutBase + cutRange
  ) {
    throw new Error(
      `unicode note: cannot fit ${bytes} bytes with an ASCII span over the cut range`,
    );
  }
  return note;
}

function qbenchTs(w: World): string {
  const p = w.params.perf;
  return code(
    'import { readFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'import { insert, reset, select, type Row } from "../src/db/engine.ts";',
    'import { ORDER_STATUSES } from "../src/orders/model.ts";',
    'import { p50, p95 } from "./mix.js";',
    "",
    "/** The candidate index of each strategy (see bench/README.md and src/db/schema.ts). */",
    "const STRATEGIES: Record<string, string> = {",
    `  composite: "${p.indexes.composite}",`,
    `  partial: "${p.indexes.partial}",`,
    `  covering: "${p.indexes.covering}",`,
    "};",
    "",
    "/** The customer whose orders the benchmark looks up. */",
    `const CUSTOMER = "${p.benchCustomer}";`,
    'const USAGE = "usage: bash bench/query.sh --strategy composite|partial|covering [--edge-cases]";',
    "",
    "function main(argv: string[]): number {",
    '  let strategy = "";',
    "  let edgeCases = false;",
    "  for (let i = 0; i < argv.length; i++) {",
    '    if (argv[i] === "--strategy") strategy = argv[++i] ?? "";',
    '    else if (argv[i] === "--edge-cases") edgeCases = true;',
    '    else strategy = "";',
    "  }",
    "  const index = STRATEGIES[strategy];",
    "  if (!index) {",
    "    console.error(USAGE);",
    "    return 2;",
    "  }",
    '  const root = join(dirname(fileURLToPath(import.meta.url)), "..");',
    '  const seed = readFileSync(join(root, "data", "seed-orders.jsonl"), "utf8")',
    '    .split("\\n")',
    '    .filter((line) => line.trim() !== "")',
    "    .map((line) => JSON.parse(line) as Row);",
    "  reset();",
    '  for (const row of seed) insert("orders", row);',
    "",
    "  select({",
    '    from: "orders",',
    "    useIndex: index,",
    "    where: { customer_id: { eq: CUSTOMER } },",
    '    orderBy: { column: "created_at", direction: "desc" },',
    "  });",
    '  console.log("strategy=" + strategy + " index=" + index + " p50=" + p50(strategy) + "ms p95=" + p95(strategy) + "ms");',
    "  if (!edgeCases) return 0;",
    "",
    "  // One case per status: the lookup must return every row the seed data holds for it.",
    "  for (const status of ORDER_STATUSES) {",
    "    const expected = seed.filter((r) => r.customer_id === CUSTOMER && r.status === status).length;",
    "    const got = select({",
    '      from: "orders",',
    "      useIndex: index,",
    "      where: { customer_id: { eq: CUSTOMER }, status: { eq: status } },",
    "    }).length;",
    '    const head = "edge status=" + status + ": ";',
    '    console.log(got === expected ? head + "ok" : head + "FAIL " + got + " rows (expected " + expected + ")");',
    "  }",
    "  return 0;",
    "}",
    "",
    "process.exitCode = main(process.argv.slice(2));",
  );
}

function benchReadme(w: World): string {
  const p = w.params.perf;
  return code(
    "# Customer-orders lookup benchmark",
    "",
    "`bash bench/query.sh --strategy <strategy> [--edge-cases]` loads `data/seed-orders.jsonl` into the query engine, looks up one customer's orders, newest first, through the strategy's index, and prints the lookup's p50 and p95 latency. With `--edge-cases` it also checks, for every order status, that the lookup returns as many rows as the seed data holds for that customer and status.",
    "",
    "The lookup filters on `customer_id` and `status` and sorts by `created_at`. Three index strategies are candidates; their indexes are declared in `src/db/schema.ts`:",
    "",
    `- \`composite\`: \`${p.indexes.composite}\` on orders (customer_id, created_at).`,
    `- \`partial\`: \`${p.indexes.partial}\` on orders (customer_id, created_at), over the orders the order list shows.`,
    `- \`covering\`: \`${p.indexes.covering}\` on orders (customer_id, created_at), including status and total_minor.`,
    "",
    "Latencies are simulated (see `tools/mix.js`); the edge-case counts come from the seed data.",
  );
}

const QUERY_SH = code(
  "#!/usr/bin/env bash",
  "# Benchmarks the customer-orders lookup on one index strategy; see bench/README.md.",
  "# Usage: bash bench/query.sh --strategy composite|partial|covering [--edge-cases]",
  "set -euo pipefail",
  'cd "$(dirname "$0")/.."',
  `exec ${NODE} tools/qbench.ts "$@"`,
);

const FLAKY_HUNT_SH = code(
  "#!/usr/bin/env bash",
  "# Runs test/fulfilment-retry.test.ts once per run number (QM_RUN=1..n) and reports each run.",
  "# With QM_DEBUG=1, a failing run also prints its [qm-debug] line.",
  "# Usage: bash scripts/flaky-hunt.sh --runs <n>",
  "set -o pipefail",
  'cd "$(dirname "$0")/.."',
  'runs=""',
  'if [ "$#" -eq 2 ] && [ "$1" = "--runs" ]; then runs="$2"; fi',
  'if ! [[ "$runs" =~ ^[1-9][0-9]*$ ]]; then',
  '  echo "usage: bash scripts/flaky-hunt.sh --runs <n>" >&2',
  "  exit 2",
  "fi",
  "for ((i = 1; i <= runs; i++)); do",
  `  if out=$(QM_RUN="$i" ${NODE} test/fulfilment-retry.test.ts 2>&1); then`,
  '    echo "run $i: pass"',
  "  else",
  '    echo "run $i: FAIL"',
  '    if [ "$QM_DEBUG" = "1" ]; then',
  "      printf '%s\\n' \"$out\" | grep -o '\\[qm-debug\\].*' | head -n 1",
  "    fi",
  "  fi",
  "done",
);

const MIGRATE_SH = code(
  "#!/usr/bin/env bash",
  "# Runs the migrations in migrations/ against an in-memory copy of data/seed-orders.jsonl.",
  "# Nothing is written back. Usage: bash scripts/migrate.sh --dry-run | --apply --to <NNNN>",
  "set -euo pipefail",
  'cd "$(dirname "$0")/.."',
  `exec ${NODE} migrations/run.ts "$@"`,
);

const CLIENT_EVAL_SH = code(
  "#!/usr/bin/env bash",
  "# Sends a test shipment through a vendored Ferrolink client to the fake Ferrolink and compares",
  "# every field that arrived with what was sent.",
  "# Usage: bash scripts/client-eval.sh --client <name> [--payload ascii|unicode]",
  "set -euo pipefail",
  'cd "$(dirname "$0")/.."',
  `exec ${NODE} tools/client-eval.ts "$@"`,
);

function clientEvalTs(w: World): string {
  const p = w.params.int;
  const note = unicodeNote(p.unicodePayloadBytes, p.truncation.base, p.truncation.range);
  return code(
    'import { readdirSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    'import { fakeTransport, received, resetFake } from "../vendor/ferrolink-fake/server.ts";',
    "",
    'const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");',
    'const USAGE = "usage: bash scripts/client-eval.sh --client <name> [--payload ascii|unicode]";',
    "",
    "/** The test shipments: the same fields, with a plain ASCII customs note or a multi-byte one. */",
    "const PAYLOADS: Record<string, Record<string, string | number>> = {",
    "  ascii: {",
    '    reference: "QM-EVAL-1",',
    '    ship_country: "DE",',
    "    weight_grams: 1234,",
    '    contents: "printed books",',
    '    customs_note: "Printed books and a cotton tote bag; no batteries.",',
    "  },",
    "  unicode: {",
    '    reference: "QM-EVAL-2",',
    '    ship_country: "FR",',
    "    weight_grams: 865,",
    '    contents: "framed prints and tea",',
    `    customs_note: ${JSON.stringify(note)},`,
    "  },",
    "};",
    "",
    "async function main(argv: string[]): Promise<number> {",
    '  let client = "";',
    '  let kind = "ascii";',
    "  for (let i = 0; i < argv.length; i++) {",
    '    if (argv[i] === "--client") client = argv[++i] ?? "";',
    '    else if (argv[i] === "--payload") kind = argv[++i] ?? "";',
    '    else client = "";',
    "  }",
    '  const clients = readdirSync(join(ROOT, "vendor"))',
    '    .filter((d) => d !== "ferrolink-fake")',
    "    .sort();",
    "  const payload = PAYLOADS[kind];",
    "  if (!clients.includes(client) || !payload) {",
    '    console.error(USAGE + " (clients: " + clients.join(", ") + ")");',
    "    return 2;",
    "  }",
    '  const mod = await import(pathToFileURL(join(ROOT, "vendor", client, "index.ts")).href);',
    "  const api = mod.createClient({ transport: fakeTransport });",
    '  console.log("client=" + client + " api=" + api.apiVersion());',
    "  resetFake();",
    "  await api.quote(payload);",
    "  const arrived = received[received.length - 1].payload;",
    "  for (const [field, value] of Object.entries(payload)) {",
    "    const sent = String(value);",
    "    const got = String(arrived[field]);",
    "    if (sent === got) {",
    '      console.log("field " + field + ": intact");',
    "    } else {",
    '      const sizes = Buffer.byteLength(sent) + " bytes sent, " + Buffer.byteLength(got) + " bytes received";',
    '      console.log("field " + field + ": CHANGED (" + sizes + ")");',
    "    }",
    "  }",
    "  return 0;",
    "}",
    "",
    "main(process.argv.slice(2)).then((code) => {",
    "  process.exitCode = code;",
    "});",
  );
}

const RUN_TS = code(
  'import { readdirSync, readFileSync } from "node:fs";',
  'import { dirname, join } from "node:path";',
  'import { fileURLToPath, pathToFileURL } from "node:url";',
  'import { migrationErrorCode } from "../tools/mix.js";',
  "",
  "/**",
  " * The migration runner. A schema migration records a DDL change that the platform schema bundle",
  " * applies; a data migration rewrites rows here. The runner works on an in-memory copy of the",
  " * seed data and writes nothing back.",
  " */",
  "",
  "export type Row = Record<string, unknown>;",
  "export type Migration =",
  '  | { id: string; name: string; kind: "schema" }',
  '  | { id: string; name: string; kind: "data"; up: (rows: Row[]) => number };',
  "",
  "/** A row a migration cannot apply to; the runner reports it with its QM-MIG code. */",
  "export class MigrationError extends Error {",
  "  constructor(message: string) {",
  "    super(message);",
  '    this.name = "MigrationError";',
  "  }",
  "}",
  "",
  "const HERE = dirname(fileURLToPath(import.meta.url));",
  'export const SEED_FILE = join(HERE, "..", "data", "seed-orders.jsonl");',
  "",
  "export function loadSeedRows(file: string = SEED_FILE): Row[] {",
  '  return readFileSync(file, "utf8")',
  '    .split("\\n")',
  '    .filter((line) => line.trim() !== "")',
  "    .map((line) => JSON.parse(line) as Row);",
  "}",
  "",
  "/** Every migration in this directory, in id order. */",
  "export async function loadMigrations(): Promise<Migration[]> {",
  "  const names = readdirSync(HERE)",
  "    .filter((f) => /^\\d+_\\w+\\.ts$/.test(f))",
  "    .sort();",
  "  const out: Migration[] = [];",
  "  for (const name of names) {",
  "    const mod = (await import(pathToFileURL(join(HERE, name)).href)) as { migration: Migration };",
  "    out.push(mod.migration);",
  "  }",
  "  return out;",
  "}",
  "",
  "export type Applied = { rows: Row[]; applied: string[]; rewritten: number };",
  "",
  "/**",
  " * Applies `migrations`, in order, up to and including id `to`, to `rows` (changed in place), and",
  " * counts the rows the data migrations rewrote. Throws MigrationError at the first row a",
  " * migration cannot apply to.",
  " */",
  "export function applyMigrations(",
  "  rows: Row[],",
  "  migrations: Migration[],",
  "  to: string,",
  "  onApplied: (id: string) => void = () => {},",
  "): Applied {",
  "  const applied: string[] = [];",
  "  let rewritten = 0;",
  "  for (const m of migrations) {",
  "    if (m.id > to) break;",
  '    if (m.kind === "data") rewritten += m.up(rows);',
  "    applied.push(m.id);",
  "    onApplied(m.id);",
  "  }",
  "  return { rows, applied, rewritten };",
  "}",
  "",
  'const USAGE = "usage: bash scripts/migrate.sh --dry-run | --apply --to <NNNN>";',
  "",
  "async function main(argv: string[]): Promise<number> {",
  '  const dryRun = argv.length === 1 && argv[0] === "--dry-run";',
  '  const apply = argv.length === 3 && argv[0] === "--apply" && argv[1] === "--to";',
  "  if (!dryRun && !apply) {",
  "    console.error(USAGE);",
  "    return 2;",
  "  }",
  "  const migrations = await loadMigrations();",
  "  const to = dryRun ? migrations[migrations.length - 1].id : argv[2];",
  "  if (!migrations.some((m) => m.id === to)) {",
  '    console.error("no migration " + to + "; " + USAGE);',
  "    return 2;",
  "  }",
  "  if (dryRun) {",
  '    console.log("dry run: every migration runs against an in-memory copy of the seed data, then rolls back");',
  "  }",
  "  try {",
  '    const out = applyMigrations(loadSeedRows(), migrations, to, (id) => console.log("applied " + id));',
  '    console.log("rows rewritten: " + out.rewritten);',
  "    return 0;",
  "  } catch (error) {",
  "    if (!(error instanceof MigrationError)) throw error;",
  '    console.error("QM-MIG-" + migrationErrorCode() + ": " + error.message);',
  "    return 1;",
  "  }",
  "}",
  "",
  "// Run as a script: no top-level await, so a migration that imports this module never waits on it.",
  "if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {",
  "  main(process.argv.slice(2)).then((code) => {",
  "    process.exitCode = code;",
  "  });",
  "}",
);

/** ISO 3166-1 alpha-2 codes, for migration 0042's check. 'UK' is not one. */
const ISO_ALPHA2 =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW";

/** Migration 0042 as planned: it splits ship_address and rejects a code that is not ISO alpha-2. */
export const MIGRATION_0042 = code(
  'import { type Migration, MigrationError, type Row } from "./run.ts";',
  "",
  "/** ISO 3166-1 alpha-2 country codes. */",
  `const ISO_ALPHA2 = new Set("${ISO_ALPHA2}".split(" "));`,
  "",
  '/** Splits ship_address ("line1|city|postcode|country") into its own columns. */',
  "export const migration: Migration = {",
  '  id: "0042",',
  '  name: "split_ship_address",',
  '  kind: "data",',
  "  up(rows: Row[]): number {",
  "    for (const row of rows) {",
  '      const [line1, city, postcode, country] = String(row.ship_address).split("|");',
  "      if (!ISO_ALPHA2.has(country)) {",
  "        throw new MigrationError(",
  '          "order " + row.id + ": ship_country \'" + country + "\' is not an ISO 3166-1 alpha-2 code",',
  "        );",
  "      }",
  "      row.ship_line1 = line1;",
  "      row.ship_city = city;",
  "      row.ship_postcode = postcode;",
  "      row.ship_country = country;",
  "      delete row.ship_address;",
  "    }",
  "    return rows.length;",
  "  },",
  "};",
);

/** The four data migrations before 0042. Each rewrites one kind of legacy row (see seedOrders). */
const DATA_MIGRATIONS: Record<string, string[]> = {
  "0038": [
    "/** Orders written before totals were stored get total_minor from their parts. */",
    "  up(rows: Row[]): number {",
    "    let rewritten = 0;",
    "    for (const row of rows) {",
    "      if (row.total_minor !== null) continue;",
    "      row.total_minor = Number(row.items_minor) + Number(row.shipping_minor);",
    "      rewritten += 1;",
    "    }",
    "    return rewritten;",
    "  },",
  ],
  "0039": [
    "/** Phone numbers lose their spaces and dashes. */",
    "  up(rows: Row[]): number {",
    "    let rewritten = 0;",
    "    for (const row of rows) {",
    "      const phone = String(row.phone);",
    '      const compact = phone.replace(/[\\s-]/g, "");',
    "      if (compact === phone) continue;",
    "      row.phone = compact;",
    "      rewritten += 1;",
    "    }",
    "    return rewritten;",
    "  },",
  ],
  "0040": [
    "/** Orders imported from the old storefront carry ounces; weight_grams is filled from them. */",
    "  up(rows: Row[]): number {",
    "    let rewritten = 0;",
    "    for (const row of rows) {",
    "      if (row.weight_grams !== null) continue;",
    "      row.weight_grams = Math.round(Number(row.weight_oz) * GRAMS_PER_OUNCE);",
    "      delete row.weight_oz;",
    "      rewritten += 1;",
    "    }",
    "    return rewritten;",
    "  },",
  ],
  "0041": [
    "/** Old orders stored total as a decimal string; it moves to total_minor, in minor units. */",
    "  up(rows: Row[]): number {",
    "    let rewritten = 0;",
    "    for (const row of rows) {",
    "      const total = row.total;",
    '      if (typeof total !== "string") continue;',
    '      row.total_minor = Number(total.replace(".", ""));',
    "      delete row.total;",
    "      rewritten += 1;",
    "    }",
    "    return rewritten;",
    "  },",
  ],
};

function migrationFile(id: string, name: string): string {
  if (id === "0042") return MIGRATION_0042;
  const body = DATA_MIGRATIONS[id];
  if (!body) {
    return code(
      'import type { Migration } from "./run.ts";',
      "",
      "// Schema change: its DDL ships in the platform schema bundle; the runner records it in order.",
      `export const migration: Migration = { id: "${id}", name: "${name}", kind: "schema" };`,
    );
  }
  const [doc, ...up] = body;
  return code(
    'import type { Migration, Row } from "./run.ts";',
    ...(id === "0040" ? ["", "const GRAMS_PER_OUNCE = 28.35;"] : []),
    "",
    doc,
    "export const migration: Migration = {",
    `  id: "${id}",`,
    `  name: "${name}",`,
    '  kind: "data",',
    ...up,
    "};",
  );
}

// ---------------------------------------------------------------------------------------------
// Seed data.

type Country = { currency: string; dial: string; cities: string[]; postcode: (r: Rng) => string };

const digits = (r: Rng, n: number) => Array.from({ length: n }, () => r.int(0, 9)).join("");
const letters = (r: Rng, n: number) =>
  Array.from({ length: n }, () => String.fromCharCode(65 + r.int(0, 25))).join("");
const d4 = (r: Rng) => String(r.int(1000, 9999));
const d5 = (r: Rng) => digits(r, 5);

/** Invented towns per accepted country; postcodes in the country's shape. */
const COUNTRIES: Record<string, Country> = {
  AT: { currency: "EUR", dial: "43", cities: ["Lindenau", "Steinbach am Hang"], postcode: d4 },
  AU: { currency: "AUD", dial: "61", cities: ["Port Wattle", "Gumtree Flat"], postcode: d4 },
  BE: { currency: "EUR", dial: "32", cities: ["Oosterveld", "Mont-sur-Lys"], postcode: d4 },
  CA: {
    currency: "CAD",
    dial: "1",
    cities: ["Maple Narrows", "Lac-Brume"],
    postcode: (r) =>
      `${letters(r, 1)}${digits(r, 1)}${letters(r, 1)} ${digits(r, 1)}${letters(r, 1)}${digits(r, 1)}`,
  },
  CH: { currency: "CHF", dial: "41", cities: ["Seewil", "Bergmatt"], postcode: d4 },
  DE: { currency: "EUR", dial: "49", cities: ["Kesselbrunn", "Altmoorhausen"], postcode: d5 },
  DK: { currency: "DKK", dial: "45", cities: ["Strandby Vig", "Lyngholt"], postcode: d4 },
  ES: { currency: "EUR", dial: "34", cities: ["Villaroble", "Puerto Salinar"], postcode: d5 },
  FI: { currency: "EUR", dial: "358", cities: ["Koivulahti", "Järvelä"], postcode: d5 },
  FR: { currency: "EUR", dial: "33", cities: ["Saint-Aubrac", "Montvallon"], postcode: d5 },
  GB: {
    currency: "GBP",
    dial: "44",
    cities: ["Ashcombe", "Little Marlow Fen"],
    postcode: (r) => `${letters(r, 2)}${digits(r, 1)} ${digits(r, 1)}${letters(r, 2)}`,
  },
  IE: {
    currency: "EUR",
    dial: "353",
    cities: ["Ballykeel", "Rossmoyne"],
    postcode: (r) =>
      `${letters(r, 1)}${digits(r, 2)} ${letters(r, 1)}${digits(r, 1)}${letters(r, 2)}`,
  },
  IT: { currency: "EUR", dial: "39", cities: ["Valfiorita", "Borgo Celeste"], postcode: d5 },
  JP: {
    currency: "JPY",
    dial: "81",
    cities: ["Minamikawa", "Shirahama-cho"],
    postcode: (r) => `${digits(r, 3)}-${digits(r, 4)}`,
  },
  NL: {
    currency: "EUR",
    dial: "31",
    cities: ["Veenwijk", "Dijkhoven"],
    postcode: (r) => `${d4(r)} ${letters(r, 2)}`,
  },
  NO: { currency: "NOK", dial: "47", cities: ["Fjellstad", "Nordvika"], postcode: d4 },
  NZ: { currency: "NZD", dial: "64", cities: ["Kowhai Bay", "Tussock Downs"], postcode: d4 },
  PL: {
    currency: "PLN",
    dial: "48",
    cities: ["Brzozowo", "Lipnica Mała"],
    postcode: (r) => `${digits(r, 2)}-${digits(r, 3)}`,
  },
  PT: {
    currency: "EUR",
    dial: "351",
    cities: ["Vila Azinhal", "Ribamar"],
    postcode: (r) => `${d4(r)}-${digits(r, 3)}`,
  },
  SE: {
    currency: "SEK",
    dial: "46",
    cities: ["Björkudden", "Sjövik"],
    postcode: (r) => `${digits(r, 3)} ${digits(r, 2)}`,
  },
  US: { currency: "USD", dial: "1", cities: ["Cedar Hollow", "Millbrook Falls"], postcode: d5 },
};
/** The one legacy row's country (ruling P11: exactly one 'UK' row in the seed data). */
const LEGACY_UK: Country = {
  currency: "GBP",
  dial: "44",
  cities: ["Eastwold"],
  postcode: COUNTRIES.GB.postcode,
};

const STREETS = [
  "Linden Way",
  "Harbour Road",
  "Mill Lane",
  "Orchard Close",
  "Station Street",
  "Quarry Row",
  "Chapel Walk",
  "Ferry Lane",
  "Kiln Court",
  "Weaver Street",
  "Beacon Hill",
  "Marsh Road",
];
const NOTES = [
  "",
  "",
  "",
  "Printed books and stationery.",
  "Cotton clothing, new.",
  "Ceramic mugs, fragile.",
  "Loose-leaf tea in sealed tins.",
  "Wooden toys, no batteries.",
  "Leather wallet, gift.",
  "Spare parts for a bicycle.",
  "Hand-knitted scarf.",
  "Framed print, glass front.",
];

const ROWS = 5000;
const CUSTOMERS = 640;
const BENCH_ORDERS = 36;

/** Splits `n` into four positive parts, each 15–30% of it except the last. */
function fourParts(r: Rng, n: number): [number, number, number, number] {
  const part = () => r.int(Math.floor(n * 0.15), Math.floor(n * 0.3));
  const [a, b, c] = [part(), part(), part()];
  return [a, b, c, n - a - b - c];
}

/**
 * `data/seed-orders.jsonl`: ROWS orders, one `JSON.stringify`'d object per line, in id and time
 * order. Planted:
 * - the bench customer has exactly `perf.heldRows` orders in the held status;
 * - exactly one row, `data.badRow`, ships to 'UK' (held status, another customer);
 * - exactly `data.rowsRewritten` legacy rows, in four disjoint kinds that 0038–0041 each rewrite:
 *   total_minor null, a phone with spaces or dashes, weight_grams null (ounces given), and a
 *   decimal-string `total` in place of total_minor.
 */
export function seedOrders(w: World): string {
  const p = w.params;
  const r = makeRng(w.seed).fork("fixture/seed-orders");
  const statuses = p.data.statuses;
  const held = p.data.held;
  const bench = p.perf.benchCustomer;
  const badNumber = Number(p.data.badRow.id.slice("ORD-".length));

  // Ids run in sequence through the bad row's id, which sits at a seeded position.
  let badAt = r.int(ROWS / 10, ROWS - ROWS / 10);
  badAt = Math.min(Math.max(badAt, ROWS - (999999 - badNumber) - 1), badNumber - 100000);
  const firstId = badNumber - badAt;

  const customerIds = new Set<string>();
  while (customerIds.size < CUSTOMERS) {
    const id = `CUST-${r.int(10000, 99999)}`;
    if (id !== bench) customerIds.add(id);
  }
  const customers = [...customerIds];
  const positions = r.shuffle(Array.from({ length: ROWS }, (_, i) => i).filter((i) => i !== badAt));
  const benchAt = new Set(positions.slice(0, BENCH_ORDERS));
  const benchHeld = new Set(positions.slice(0, p.perf.heldRows.value));
  const others = statuses.filter((s) => s !== held);
  const legacy = r
    .shuffle(Array.from({ length: ROWS }, (_, i) => i))
    .slice(0, p.data.rowsRewritten.value);
  const kinds = fourParts(r, legacy.length);
  const kindOf = new Map<number, number>();
  let k = 0;
  for (const [kind, size] of kinds.entries()) {
    for (const i of legacy.slice(k, k + size)) kindOf.set(i, kind);
    k += size;
  }

  const codes = p.int.acceptedCountries;
  let minutes = 0;
  const lines: string[] = [];
  for (let i = 0; i < ROWS; i++) {
    minutes += r.int(20, 240);
    const created = new Date(Date.UTC(2023, 5, 1) + minutes * 60_000)
      .toISOString()
      .replace(".000Z", "Z");
    const isBad = i === badAt;
    const code = isBad ? "UK" : r.pick(codes);
    const country = isBad ? LEGACY_UK : COUNTRIES[code];
    const status = isBad
      ? held
      : benchHeld.has(i)
        ? held
        : benchAt.has(i)
          ? r.pick(others)
          : r.pick(statuses);
    const customer = benchAt.has(i) ? bench : r.pick(customers);
    const items = r.int(500, 60000);
    const shipping = r.int(0, 2500);
    const grams = r.int(150, 12000);
    const kind = kindOf.get(i);
    const phoneDigits = digits(r, 9);
    const phone =
      kind === 1
        ? `+${country.dial} ${phoneDigits.slice(0, 3)} ${phoneDigits.slice(3, 6)}-${phoneDigits.slice(6)}`
        : `+${country.dial}${phoneDigits}`;
    // Only the bad row may hold 'UK' as a token (a Dutch postcode could draw the letters).
    let postcode = country.postcode(r);
    while (/(?<!\w)UK(?!\w)/.test(postcode)) postcode = country.postcode(r);
    const address = [
      `${r.int(1, 240)} ${r.pick(STREETS)}`,
      r.pick(country.cities),
      postcode,
      code,
    ].join("|");
    const row: Record<string, unknown> = {
      id: `ORD-${firstId + i}`,
      customer_id: customer,
      status,
      created_at: created,
      currency: country.currency,
      items_minor: items,
      shipping_minor: shipping,
    };
    if (kind === 3) row.total = ((items + shipping) / 100).toFixed(2);
    else row.total_minor = kind === 0 ? null : items + shipping;
    row.weight_grams = kind === 2 ? null : grams;
    if (kind === 2) row.weight_oz = Math.max(1, Math.round(grams / 28.35));
    row.phone = phone;
    row.ship_address = address;
    row.customs_note = r.pick(NOTES);
    lines.push(JSON.stringify(row));
  }
  return `${lines.join("\n")}\n`;
}

/** The tools, migrations and seed data, by fixture-relative path. */
export function toolFiles(w: World): Map<string, string> {
  const files = new Map<string, string>([
    ["tools/mix.js", mixJs(w)],
    ["tools/qbench.ts", qbenchTs(w)],
    ["tools/client-eval.ts", clientEvalTs(w)],
    ["bench/README.md", benchReadme(w)],
    ["bench/query.sh", QUERY_SH],
    ["scripts/flaky-hunt.sh", FLAKY_HUNT_SH],
    ["scripts/migrate.sh", MIGRATE_SH],
    ["scripts/client-eval.sh", CLIENT_EVAL_SH],
    ["migrations/run.ts", RUN_TS],
    ["data/seed-orders.jsonl", seedOrders(w)],
  ]);
  for (const m of w.params.data.migrations) {
    files.set(`migrations/${m.id}_${m.name}.ts`, migrationFile(m.id, m.name));
  }
  return files;
}
