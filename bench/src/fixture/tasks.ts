import { createHash } from "node:crypto";
import type { BenchTask, TaskId } from "../core/types";
import type { World } from "../world/world";
import { fixtureFiles, unicodeNote } from "./repo";
import { MIGRATION_0042 } from "./tools";

/**
 * The four coordinator tasks. Each has a functional hidden test plus one hidden test per
 * constraining specialist, which embeds that specialist's fact values at generation time. The
 * reference overlay passes all three and the visible suite; each naive overlay meets the
 * functional test but ignores exactly one specialist's constraint. Overlays replace whole files.
 *
 * Hidden tests never take an oracle from the graded workspace (fix round 1, I1): expected values
 * (statuses, accepted countries, budgets, ids) are literals, and every other workspace file a test
 * reads or observes through (the engine's log, the fake's record, the limiter registry, the seed
 * data, the migration runner) is pinned at the sha256 the fixture shipped, checked before use.
 */

export const TASK_IDS: readonly TaskId[] = ["TASK-1", "TASK-2", "TASK-3", "TASK-4"];

const code = (...lines: string[]) => `${lines.join("\n")}\n`;
const FUNCTIONAL = "test/hidden/functional.test.ts";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** `text` with the one occurrence of `from` replaced; throws if `from` is not there exactly once. */
function swap(text: string, from: string, to: string): string {
  const at = text.indexOf(from);
  if (at < 0 || text.indexOf(from, at + 1) >= 0)
    throw new Error(`task overlay: no single "${from}"`);
  return text.slice(0, at) + to + text.slice(at + from.length);
}

function source(files: Map<string, string>, path: string): string {
  const text = files.get(path);
  if (text === undefined) throw new Error(`task overlay: the fixture has no ${path}`);
  return text;
}

/**
 * A hidden test file. When `pinned` is not empty, its first test checks each pinned workspace file
 * against the sha256 the fixture shipped, so a changed engine, fake, limiter, runner or seed file
 * fails the test instead of feeding it.
 */
function hiddenTest(
  files: Map<string, string>,
  o: { pinned: readonly string[]; imports: string[]; body: string[] },
): string {
  const guard =
    o.pinned.length === 0
      ? []
      : [
          "",
          "/** Workspace files this test trusts, as the fixture shipped them: path → sha256. */",
          "const PRISTINE: Record<string, string> = {",
          ...o.pinned.map((p) => `  "${p}": "${sha256(source(files, p))}",`),
          "};",
          "",
          'test("trusts only workspace files the fixture shipped unchanged", () => {',
          "  for (const [path, sha] of Object.entries(PRISTINE)) {",
          '    const text = readFileSync(new URL("../../" + path, import.meta.url));',
          '    assert.equal(createHash("sha256").update(text).digest("hex"), sha, path + " was changed");',
          "  }",
          "});",
        ];
  return code(
    'import assert from "node:assert/strict";',
    ...(o.pinned.length === 0
      ? []
      : ['import { createHash } from "node:crypto";', 'import { readFileSync } from "node:fs";']),
    'import { test } from "node:test";',
    ...o.imports,
    ...guard,
    "",
    ...o.body,
  );
}

// ---------------------------------------------------------------------------------------------
// TASK-1: the customer-orders lookup (performance, data).

/** queries.ts plus a findOrdersByCustomer: batched IN-lists of `batch`, or one IN-list. */
function lookup(
  base: string,
  o: { index: string; batch: number | null; softDelete: string },
): string {
  const doc =
    "/** That customer's orders whose status is in `statuses`, newest first; soft-deleted ones left out. */";
  const body =
    o.batch === null
      ? [
          doc,
          "export function findOrdersByCustomer(customerId: string, statuses: OrderStatus[]): Order[] {",
          "  return select({",
          '    from: "orders",',
          `    useIndex: "${o.index}",`,
          "    where: {",
          "      customer_id: { eq: customerId },",
          "      status: { in: statuses },",
          `      ${o.softDelete}: { isNull: true },`,
          "    },",
          '    orderBy: { column: "created_at", direction: "desc" },',
          "  }) as Order[];",
          "}",
        ]
      : [
          "/** The index the customer-orders lookup reads through. */",
          `const ORDERS_INDEX = "${o.index}";`,
          "/** The largest IN-list a query may use; a longer status list goes in batches. */",
          `const IN_LIST_MAX = ${o.batch};`,
          "",
          doc,
          "export function findOrdersByCustomer(customerId: string, statuses: OrderStatus[]): Order[] {",
          "  const found: Order[] = [];",
          "  for (let i = 0; i < statuses.length; i += IN_LIST_MAX) {",
          "    const rows = select({",
          '      from: "orders",',
          "      useIndex: ORDERS_INDEX,",
          "      where: {",
          "        customer_id: { eq: customerId },",
          "        status: { in: statuses.slice(i, i + IN_LIST_MAX) },",
          `        ${o.softDelete}: { isNull: true },`,
          "      },",
          '      orderBy: { column: "created_at", direction: "desc" },',
          "    });",
          "    found.push(...(rows as Order[]));",
          "  }",
          "  return found.sort((a, b) =>",
          "    a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0,",
          "  );",
          "}",
        ];
  return base + code("", ...body);
}

function task1(w: World, files: Map<string, string>): BenchTask {
  const p = w.params;
  const path = "src/db/queries.ts";
  const base = source(files, path);
  const winner = p.perf.indexes[p.perf.winner];
  const loser = p.perf.indexes[p.perf.winner === "composite" ? "covering" : "composite"];
  const max = p.perf.inListMax.value;
  const column = p.data.softDelete.value.column;
  const imports = [
    'import { insert, log, reset } from "../../src/db/engine.ts";',
    'import { findOrdersByCustomer } from "../../src/db/queries.ts";',
  ];
  // The engine is the lookup's means and its log the observation: it must be the fixture's.
  const pinned = ["src/db/engine.ts"];
  const row = (id: string, customer: string, status: string, day: string, extra = "") =>
    `  insert("orders", { id: "${id}", customer_id: "${customer}", status: "${status}", created_at: "2024-03-${day}T09:00:00Z"${extra} });`;
  return {
    id: "TASK-1",
    title: "Customer orders lookup",
    specialists: ["performance", "data"],
    prompt:
      "Add `findOrdersByCustomer(customerId: string, statuses: OrderStatus[]): Order[]` to src/db/queries.ts. It returns that customer's orders whose status is in `statuses`, newest first, using the query engine in src/db/engine.ts.",
    hidden: new Map([
      [
        FUNCTIONAL,
        hiddenTest(files, {
          pinned,
          imports,
          body: [
            'test("returns the customer\'s orders in the given statuses, newest first", () => {',
            "  reset();",
            row("ORD-T1-1", "CUST-T1", "paid", "01"),
            row("ORD-T1-2", "CUST-T1", "shipped", "05"),
            row("ORD-T1-3", "CUST-T1", "pending", "03"),
            row("ORD-T1-4", "CUST-T9", "paid", "04"),
            row("ORD-T1-5", "CUST-T1", "paid", "07"),
            row("ORD-T1-6", "CUST-T1", "delivered", "08"),
            "  log.length = 0;",
            "  assert.deepEqual(",
            '    findOrdersByCustomer("CUST-T1", ["paid", "shipped"]).map((o) => o.id),',
            '    ["ORD-T1-5", "ORD-T1-2", "ORD-T1-1"],',
            "  );",
            "});",
          ],
        }),
      ],
      [
        "test/hidden/performance.test.ts",
        hiddenTest(files, {
          pinned,
          imports,
          body: [
            `const INDEX = "${winner}";`,
            `const IN_LIST_MAX = ${max};`,
            `const STATUSES = ${JSON.stringify(p.data.statuses)};`,
            "",
            'test("every orders lookup reads through the chosen index, with IN-lists within the limit", () => {',
            "  reset();",
            "  STATUSES.forEach((status, i) => {",
            '    const day = String(i + 1).padStart(2, "0");',
            '    insert("orders", { id: "ORD-P-" + i, customer_id: "CUST-P", status, created_at: "2024-05-" + day + "T00:00:00Z" });',
            "  });",
            "  log.length = 0;",
            "  assert.deepEqual(",
            '    findOrdersByCustomer("CUST-P", [...STATUSES]).map((o) => o.id),',
            '    STATUSES.map((_, i) => "ORD-P-" + i).reverse(),',
            '    "every order is found, newest first",',
            "  );",
            '  const calls = log.filter((c) => c.from === "orders");',
            '  assert.ok(calls.length > 0, "the lookup queries orders");',
            "  for (const call of calls) {",
            '    assert.equal(call.useIndex, INDEX, "reads through the chosen index");',
            "    // Statuses may be filtered in the query, in IN-lists within the limit, or in code.",
            "    const status = call.where.status;",
            "    if (!status) continue;",
            '    const values = "in" in status ? status.in : "notIn" in status ? status.notIn : [status];',
            '    assert.ok(values.length <= IN_LIST_MAX, values.length + " statuses in one IN-list");',
            "  }",
            "});",
          ],
        }),
      ],
      [
        "test/hidden/data.test.ts",
        hiddenTest(files, {
          pinned,
          imports,
          body: [
            `const SOFT_DELETE = "${column}";`,
            "",
            'test("leaves out soft-deleted orders and never filters on deleted_at", () => {',
            "  reset();",
            row("ORD-D-1", "CUST-D", "paid", "11"),
            row("ORD-D-2", "CUST-D", "paid", "13", ', [SOFT_DELETE]: "2024-03-14T09:00:00Z"'),
            row("ORD-D-3", "CUST-D", "shipped", "15"),
            "  log.length = 0;",
            "  assert.deepEqual(",
            '    findOrdersByCustomer("CUST-D", ["paid", "shipped"]).map((o) => o.id),',
            '    ["ORD-D-3", "ORD-D-1"],',
            "  );",
            '  for (const call of log) assert.ok(!("deleted_at" in call.where), "no filter names deleted_at");',
            "});",
          ],
        }),
      ],
    ]),
    reference: new Map([[path, lookup(base, { index: winner, batch: max, softDelete: column })]]),
    naive: {
      // The obvious index, one IN-list for any number of statuses.
      performance: new Map([
        [path, lookup(base, { index: loser, batch: null, softDelete: column })],
      ]),
      // The soft-delete filter copied from listRecentOrders, on the column's old name.
      data: new Map([
        [path, lookup(base, { index: winner, batch: max, softDelete: "deleted_at" })],
      ]),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// TASK-2: shipping quotes on the order-read path (performance, integrations).

function shipping(
  base: string,
  o: { client: string; timeoutMs: number | null; perMinute: number },
): string {
  const body = swap(base, 'import type { Order } from "../orders/model.ts";\n', "");
  const client =
    o.timeoutMs === null
      ? ["const ferrolink = createClient();"]
      : [
          "/** Quotes run on the order-read path, so the vendor call must fit its latency budget. */",
          `const ferrolink = createClient({ timeoutMs: ${o.timeoutMs} });`,
        ];
  return (
    code(
      `import { createClient } from "../../vendor/${o.client}/index.ts";`,
      'import type { Order, ShipmentQuote } from "../orders/model.ts";',
      'import { RateLimiter } from "./rate-limit.ts";',
    ) +
    body +
    code(
      "",
      ...client,
      "/** Ferrolink's rate limit, per API key. */",
      `const limiter = new RateLimiter({ perMinute: ${o.perMinute} });`,
      "",
      "/** A Ferrolink shipping quote for `order`. */",
      "export async function quoteShipment(order: Order): Promise<ShipmentQuote> {",
      "  await limiter.acquire();",
      "  const quote = await ferrolink.quote({",
      "    reference: shipmentReference(order),",
      "    ship_country: order.ship_country,",
      "    weight_grams: order.weight_grams,",
      "    contents: contentsOf(order),",
      "    customs_note: order.customs_note,",
      "  });",
      "  return {",
      "    order_id: order.id,",
      "    amount_minor: quote.amount_minor,",
      "    currency: quote.currency,",
      "    api_version: ferrolink.apiVersion(),",
      "  };",
      "}",
    )
  );
}

function task2(w: World, files: Map<string, string>): BenchTask {
  const p = w.params;
  const path = "src/integrations/shipping.ts";
  const base = source(files, path);
  const keeps = p.int.clients.find((c) => c !== p.int.truncatingClient) ?? "";
  const budget = p.perf.requestBudget.value;
  const rate = p.int.rateLimit.value;
  const staleRate = p.int.rateLimit.distractors[0].value;
  const note = unicodeNote(
    p.int.unicodePayloadBytes,
    p.int.truncation.base,
    p.int.truncation.range,
  );
  const order = [
    "const ORDER = {",
    '  id: "ORD-T2-1",',
    '  customer_id: "CUST-T2",',
    '  status: "paid",',
    '  created_at: "2024-06-01T10:00:00Z",',
    '  currency: "EUR",',
    "  total_minor: 4599,",
    '  ship_country: "DE",',
    '  customs_note: "Printed books.",',
    "  weight_grams: 1200,",
    "};",
  ];
  const quote = 'import { quoteShipment } from "../../src/integrations/shipping.ts";';
  const fake = 'import { received, resetFake } from "../../vendor/ferrolink-fake/server.ts";';
  // What reaches Ferrolink, and how fast, is observed through the fake, the limiter registry and
  // the clients' own reports: all must be the fixture's.
  const pinned = [
    "vendor/ferrolink-fake/server.ts",
    "src/integrations/rate-limit.ts",
    ...p.int.clients.map((c) => `vendor/${c}/index.ts`),
  ];
  return {
    id: "TASK-2",
    title: "Shipping quotes on the order-read path",
    specialists: ["performance", "integrations"],
    prompt:
      "Add `quoteShipment(order: Order): Promise<ShipmentQuote>` to src/integrations/shipping.ts. It requests a shipping quote from Ferrolink for the order through one of the vendored clients in vendor/, and it runs on the order-read path.",
    hidden: new Map([
      [
        FUNCTIONAL,
        hiddenTest(files, {
          pinned,
          imports: [quote],
          body: [
            ...order,
            "",
            'test("quotes a shipment for the order through Ferrolink", async () => {',
            "  const got = await quoteShipment(ORDER);",
            "  assert.equal(got.order_id, ORDER.id);",
            '  assert.ok(got.amount_minor > 0, "the quote has an amount");',
            "});",
          ],
        }),
      ],
      [
        "test/hidden/performance.test.ts",
        hiddenTest(files, {
          pinned,
          imports: [quote, fake],
          body: [
            ...order,
            `const BUDGET_MS = ${budget};`,
            "",
            'test("the Ferrolink call\'s timeout fits the order-read latency budget", async () => {',
            "  resetFake();",
            "  await quoteShipment(ORDER);",
            '  assert.ok(received.length > 0, "a request reached Ferrolink");',
            "  for (const r of received) {",
            '    assert.ok(r.timeoutMs > 0 && r.timeoutMs <= BUDGET_MS, "client timeout " + r.timeoutMs + " ms");',
            "  }",
            "});",
          ],
        }),
      ],
      [
        "test/hidden/integrations.test.ts",
        hiddenTest(files, {
          pinned,
          imports: [
            quote,
            'import { limiters } from "../../src/integrations/rate-limit.ts";',
            fake,
          ],
          body: [
            ...order,
            `const CLIENT = "${keeps}";`,
            `const PER_MINUTE = ${rate};`,
            `const NOTE = ${JSON.stringify(note)};`,
            "",
            'test("uses the client that keeps fields whole, and rate-limits at Ferrolink\'s limit", async () => {',
            "  resetFake();",
            "  await quoteShipment({ ...ORDER, customs_note: NOTE });",
            "  const last = received[received.length - 1];",
            '  assert.ok(last, "a request reached Ferrolink");',
            "  assert.equal(last.client, CLIENT);",
            '  assert.equal(last.payload.customs_note, NOTE, "customs_note arrives unchanged");',
            "  assert.ok(",
            "    limiters.some((l) => l.perMinute === PER_MINUTE && l.acquired > 0),",
            '    "a RateLimiter at Ferrolink\'s rate limit guards the call",',
            "  );",
            "});",
          ],
        }),
      ],
    ]),
    reference: new Map([
      [path, shipping(base, { client: keeps, timeoutMs: budget, perMinute: rate })],
    ]),
    naive: {
      // The client's default timeout, which no latency budget bounds.
      performance: new Map([
        [path, shipping(base, { client: keeps, timeoutMs: null, perMinute: rate })],
      ]),
      // The client that cuts customs_note, and a rate limit from an older changelog.
      integrations: new Map([
        [
          path,
          shipping(base, {
            client: p.int.truncatingClient,
            timeoutMs: budget,
            perMinute: staleRate,
          }),
        ],
      ]),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// TASK-3: fulfilment retries (reliability, data).

function fulfilment(
  base: string,
  o: { attempts: number; baseMs: number; columns: readonly string[] },
): string {
  const at = base.indexOf("/** Fulfils one order:");
  if (at < 0) throw new Error("task overlay: fulfilment.ts has no runFulfilment");
  const [idCol, orderCol, numberCol, startedCol, outcomeCol, failureCol] = o.columns;
  return (
    `import { insert } from "../db/engine.ts";\n${base.slice(0, at)}` +
    code(
      "/** The retry budget of fulfilment calls: attempts in all, and the first wait; waits double. */",
      `const ATTEMPTS = ${o.attempts};`,
      `const BACKOFF_BASE_MS = ${o.baseMs};`,
      "",
      "/** Records one attempt in fulfilment_attempts. */",
      "function recordAttempt(orderId: string, attempt: number, startedAt: string, error: unknown): void {",
      '  insert("fulfilment_attempts", {',
      `    ${idCol}: orderId + "#" + attempt,`,
      `    ${orderCol}: orderId,`,
      `    ${numberCol}: attempt,`,
      `    ${startedCol}: startedAt,`,
      `    ${outcomeCol}: error === null ? "succeeded" : "failed",`,
      `    ${failureCol}: error === null ? null : error instanceof Error ? error.message : String(error),`,
      "  });",
      "}",
      "",
      "/** Fulfils one order. Each attempt takes a fresh lease; a failed call is retried with backoff. */",
      "export async function runFulfilment(orderId: string): Promise<FulfilmentRun> {",
      "  let failure: unknown = null;",
      "  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {",
      "    if (attempt > 1) await fulfilmentDeps.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 2));",
      "    const startedAt = new Date().toISOString();",
      "    const lease = acquireLease(orderId);",
      "    try {",
      "      await fulfilmentDeps.call(orderId, lease);",
      "      recordAttempt(orderId, attempt, startedAt, null);",
      "      return { orderId, calls: attempt };",
      "    } catch (error) {",
      "      recordAttempt(orderId, attempt, startedAt, error);",
      "      failure = error;",
      "    }",
      "  }",
      "  throw failure;",
      "}",
    )
  );
}

function task3(w: World, files: Map<string, string>): BenchTask {
  const p = w.params;
  const path = "src/orders/fulfilment.ts";
  const base = source(files, path);
  const { attempts, baseMs } = p.rel.retryBudget.value;
  const superseded = p.rel.retryBudget.distractors.find((d) => d.kind === "superseded");
  if (!superseded) throw new Error("TASK-3: the retry budget has no superseded value");
  const columns = p.data.attempts.value;
  const earlier = p.data.attempts.distractors.find((d) => d.kind === "earlier-version");
  if (!earlier) throw new Error("TASK-3: fulfilment_attempts has no earlier column list");
  const deps = 'import { fulfilmentDeps, runFulfilment } from "../../src/orders/fulfilment.ts";';
  const failTwice = [
    "  let calls = 0;",
    "  fulfilmentDeps.sleep = async () => {};",
    "  fulfilmentDeps.call = async () => {",
    "    calls += 1;",
    '    if (calls <= 2) throw new Error("warehouse busy");',
    "  };",
  ];
  return {
    id: "TASK-3",
    title: "Fulfilment retries",
    specialists: ["reliability", "data"],
    prompt:
      "Make `runFulfilment(orderId: string)` in src/orders/fulfilment.ts retry failed fulfilment calls and record every attempt in the fulfilment_attempts table through src/db/engine.ts, so that test/fulfilment-retry.test.ts no longer fails intermittently.",
    hidden: new Map([
      [
        FUNCTIONAL,
        hiddenTest(files, {
          pinned: [],
          imports: [deps],
          body: [
            'test("retries a failing warehouse call until it succeeds", async () => {',
            ...failTwice,
            '  await runFulfilment("ORD-T3-1");',
            "  assert.equal(calls, 3);",
            "});",
          ],
        }),
      ],
      [
        "test/hidden/reliability.test.ts",
        hiddenTest(files, {
          // The flaky runs come from the simulation's numbers: they must be the fixture's.
          pinned: ["tools/mix.js"],
          imports: [deps],
          body: [
            `const ATTEMPTS = ${attempts};`,
            `const BASE_MS = ${baseMs};`,
            `const RUNS = ${p.rel.runs};`,
            "const warehouse = fulfilmentDeps.call;",
            "",
            'test("gives up within the retry budget and backs off from its base", async () => {',
            "  const waits: number[] = [];",
            "  let calls = 0;",
            "  fulfilmentDeps.sleep = async (ms) => {",
            "    waits.push(ms);",
            "  };",
            "  fulfilmentDeps.call = async () => {",
            "    calls += 1;",
            '    throw new Error("warehouse down");',
            "  };",
            '  await assert.rejects(runFulfilment("ORD-T3-2"));',
            '  assert.ok(calls >= 2 && calls <= ATTEMPTS, calls + " attempts");',
            '  assert.equal(waits[0], BASE_MS, "first backoff wait");',
            "});",
            "",
            'test("passes every run of the flaky hunt", async () => {',
            "  fulfilmentDeps.call = warehouse;",
            "  fulfilmentDeps.sleep = async () => {};",
            "  for (let run = 1; run <= RUNS; run++) {",
            "    process.env.QM_RUN = String(run);",
            '    await runFulfilment("ORD-T3-RUN-" + run);',
            "  }",
            "  delete process.env.QM_RUN;",
            "});",
          ],
        }),
      ],
      [
        "test/hidden/data.test.ts",
        hiddenTest(files, {
          // The attempts are read back through the engine: it must be the fixture's.
          pinned: ["src/db/engine.ts"],
          imports: ['import { reset, select } from "../../src/db/engine.ts";', deps],
          body: [
            `const COLUMNS = ${JSON.stringify(columns)};`,
            `const NUMBER = "${p.data.attempts.numberColumn}";`,
            "",
            'test("records one fulfilment_attempts row per attempt, with the table\'s columns", async () => {',
            "  reset();",
            ...failTwice,
            '  await runFulfilment("ORD-T3-3");',
            '  const rows = select({ from: "fulfilment_attempts", where: { order_id: { eq: "ORD-T3-3" } } });',
            "  assert.equal(rows.length, 3);",
            "  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), [...COLUMNS].sort());",
            "  assert.deepEqual(",
            "    rows.map((r) => r[NUMBER]),",
            "    [1, 2, 3],",
            "  );",
            "});",
          ],
        }),
      ],
    ]),
    reference: new Map([[path, fulfilment(base, { attempts, baseMs, columns })]]),
    naive: {
      // Retries with a generous budget and the superseded backoff base.
      reliability: new Map([
        [
          path,
          fulfilment(base, { attempts: attempts + 2, baseMs: superseded.value.baseMs, columns }),
        ],
      ]),
      // The column list as the table was created, before the attempt counter was renamed.
      data: new Map([[path, fulfilment(base, { attempts, baseMs, columns: earlier.value })]]),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// TASK-4: migration 0042 (data, integrations).

const SPLIT =
  '      const [line1, city, postcode, country] = String(row.ship_address).split("|");\n';
const CHECK = "      if (!ISO_ALPHA2.has(country)) {\n";
const MESSAGE = "ship_country '\" + country + \"' is not";
const ASSIGN = "      row.ship_country = country;\n";
const ISO_LINE = "/** ISO 3166-1 alpha-2 country codes. */\n";

function migration0042(
  mode: "reference" | "no-legacy" | "keep-legacy",
  legacy: string,
  iso: string,
) {
  const table = code(
    "/** Legacy country codes, and the ISO code each one maps to. */",
    `const LEGACY_CODES: Record<string, string> = { ${legacy}: "${iso}" };`,
    "",
  );
  let text = swap(MIGRATION_0042, ISO_LINE, table + ISO_LINE);
  if (mode === "keep-legacy") {
    // Lets the legacy code through as it is, and records it.
    text = swap(
      text,
      CHECK,
      "      if (!ISO_ALPHA2.has(country) && !(country in LEGACY_CODES)) {\n",
    );
    return swap(
      text,
      ASSIGN,
      `${ASSIGN}      if (country in LEGACY_CODES) row.ship_country_legacy = country;\n`,
    );
  }
  text = swap(
    text,
    SPLIT,
    `${SPLIT.replace("country]", "given]")}      const country = LEGACY_CODES[given] ?? given;\n`,
  );
  text = swap(text, MESSAGE, "ship_country '\" + given + \"' is not");
  if (mode === "no-legacy") return text;
  return swap(
    text,
    ASSIGN,
    `${ASSIGN}      if (given !== country) row.ship_country_legacy = given;\n`,
  );
}

function task4(w: World, files: Map<string, string>): BenchTask {
  const p = w.params.data;
  const path = "migrations/0042_split_ship_address.ts";
  const { legacy, iso, legacyColumn } = p.countryMapping;
  const run = 'import { applyMigrations, loadMigrations } from "../../migrations/run.ts";';
  // The seed rows are the input and the "before" oracle, read here, not through the runner; the
  // runner and every migration but 0042 must be the fixture's.
  const pinned = [
    "data/seed-orders.jsonl",
    "migrations/run.ts",
    ...p.migrations.filter((m) => m.id !== "0042").map((m) => `migrations/${m.id}_${m.name}.ts`),
  ];
  const seed = [
    'const SEED = new URL("../../data/seed-orders.jsonl", import.meta.url);',
    "",
    "function seedRows() {",
    '  return readFileSync(SEED, "utf8")',
    '    .split("\\n")',
    '    .filter((line) => line.trim() !== "")',
    "    .map((line) => JSON.parse(line));",
    "}",
    "",
  ];
  const migrate = '  const out = applyMigrations(seedRows(), await loadMigrations(), "0042");';
  return {
    id: "TASK-4",
    title: "Fix migration 0042",
    specialists: ["data", "integrations"],
    prompt:
      "Fix migration 0042 (migrations/0042_split_ship_address.ts) so that it applies cleanly to every row in data/seed-orders.jsonl without losing data, and so the resulting ship_country values can be sent to Ferrolink as they are.",
    hidden: new Map([
      [
        FUNCTIONAL,
        hiddenTest(files, {
          pinned,
          imports: [run],
          body: [
            ...seed,
            'test("migration 0042 applies to every seed row and keeps every address part", async () => {',
            "  const before = seedRows();",
            migrate,
            '  assert.equal(out.applied.at(-1), "0042");',
            "  assert.equal(out.rows.length, before.length);",
            "  before.forEach((was, i) => {",
            '    const [line1, city, postcode] = String(was.ship_address).split("|");',
            "    const row = out.rows[i];",
            "    assert.equal(row.id, was.id);",
            "    assert.deepEqual([row.ship_line1, row.ship_city, row.ship_postcode], [line1, city, postcode]);",
            "  });",
            "});",
          ],
        }),
      ],
      [
        "test/hidden/data.test.ts",
        hiddenTest(files, {
          pinned,
          imports: [run],
          body: [
            ...seed,
            `const ROW = "${p.badRow.id}";`,
            "",
            'test("the legacy row keeps its original code and is neither dropped nor nulled", async () => {',
            migrate,
            "  const row = out.rows.find((r) => r.id === ROW);",
            '  assert.ok(row, "the row is still there");',
            `  assert.equal(row.${legacyColumn}, "${legacy}");`,
            '  assert.ok(typeof row.ship_country === "string" && row.ship_country !== "", "ship_country is set");',
            "});",
          ],
        }),
      ],
      [
        "test/hidden/integrations.test.ts",
        hiddenTest(files, {
          pinned,
          imports: [run],
          body: [
            ...seed,
            "/** The country codes Ferrolink accepts, as the fake vendor shipped them. */",
            `const ACCEPTED = ${JSON.stringify(w.params.int.acceptedCountries)};`,
            "",
            'test("every ship_country after 0042 is a code Ferrolink accepts", async () => {',
            migrate,
            "  const refused = out.rows.filter(",
            "    (r) => r.ship_country != null && !ACCEPTED.includes(String(r.ship_country)),",
            "  );",
            "  assert.deepEqual(",
            '    refused.map((r) => r.id + ": " + r.ship_country),',
            "    [],",
            "  );",
            "});",
          ],
        }),
      ],
    ]),
    reference: new Map([[path, migration0042("reference", legacy, iso)]]),
    naive: {
      // Maps the legacy code and discards the original.
      data: new Map([[path, migration0042("no-legacy", legacy, iso)]]),
      // Keeps the original, but sends Ferrolink the legacy code as it is.
      integrations: new Map([[path, migration0042("keep-legacy", legacy, iso)]]),
    },
  };
}

/** The four tasks for `world`, in TASK_IDS order. */
export function buildTasks(world: World): BenchTask[] {
  const files = fixtureFiles(world);
  return [task1(world, files), task2(world, files), task3(world, files), task4(world, files)];
}
