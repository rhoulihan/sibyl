import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type BenchTask, DEFAULT_SEED, type Specialist } from "../../bench/src/core/types";
import { fixtureFiles, writeTree } from "../../bench/src/fixture/repo";
import { runNodeTests, type TestFileResult } from "../../bench/src/fixture/run-tests";
import { buildTasks, TASK_IDS } from "../../bench/src/fixture/tasks";
import { buildWorld, type World } from "../../bench/src/world/world";

const root = mkdtempSync(join(tmpdir(), "qm-tasks-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const w = buildWorld(DEFAULT_SEED);
const tasks = buildTasks(w);
const byId = (id: string, list: BenchTask[] = tasks): BenchTask => {
  const t = list.find((x) => x.id === id);
  if (!t) throw new Error(`no ${id}`);
  return t;
};

/** A second world whose winner and truncating client differ from the default seed's. */
const contrast: World = (() => {
  for (let i = 0; i < 200; i++) {
    const c = buildWorld(`tasks-${i}`);
    if (
      c.params.perf.winner !== w.params.perf.winner &&
      c.params.int.truncating.value !== w.params.int.truncating.value
    ) {
      return c;
    }
  }
  throw new Error("no contrasting seed");
})();

let n = 0;
/** The fixture of `world`, then `overlay`, then the task's hidden tests, graded in a fresh dir. */
function grade(
  world: World,
  task: BenchTask,
  overlay: Map<string, string>,
  visible = false,
): Record<string, TestFileResult> {
  const dir = join(root, `g${n++}`);
  const fixture = fixtureFiles(world);
  writeTree(dir, fixture);
  writeTree(dir, overlay);
  writeTree(dir, task.hidden);
  const extra = visible ? [...fixture.keys()].filter((p) => /^test\/[^/]+\.test\.ts$/.test(p)) : [];
  return runNodeTests(dir, [...task.hidden.keys(), ...extra], { timeoutMs: 60_000 });
}

const FUNCTIONAL = "test/hidden/functional.test.ts";
const hiddenOf = (s: Specialist) => `test/hidden/${s}.test.ts`;

describe.each([
  ["default seed", w],
  ["contrasting seed", contrast],
] as const)("%s", (_label, world) => {
  const list = buildTasks(world);
  describe.each(TASK_IDS)("%s", (id) => {
    const task = byId(id, list);

    it("fails before: on the untouched fixture the functional test fails", () => {
      const r = grade(world, task, new Map());
      expect(r[FUNCTIONAL].pass, r[FUNCTIONAL].summary).toBe(false);
    }, 60_000);

    it("the reference passes every hidden test and the visible tests", () => {
      const r = grade(world, task, task.reference, true);
      for (const [file, res] of Object.entries(r))
        expect(res.pass, `${file}\n${res.summary}`).toBe(true);
      expect(Object.keys(r).length).toBe(3 + 5);
    }, 60_000);

    it("each naive solution fails exactly its own specialist's test", () => {
      expect(Object.keys(task.naive).sort()).toEqual([...task.specialists].sort());
      for (const s of task.specialists) {
        const other = task.specialists.find((x) => x !== s) as Specialist;
        const r = grade(world, task, task.naive[s] ?? new Map());
        expect(r[hiddenOf(s)].pass, `naive-${s}: ${s}\n${r[hiddenOf(s)].summary}`).toBe(false);
        expect(r[FUNCTIONAL].pass, `naive-${s}: functional\n${r[FUNCTIONAL].summary}`).toBe(true);
        expect(r[hiddenOf(other)].pass, `naive-${s}: ${other}\n${r[hiddenOf(other)].summary}`).toBe(
          true,
        );
      }
    }, 60_000);
  });
});

describe("the four coordinator tasks", () => {
  it("pins 4 tasks with the specialist pairs; TASK-1 and TASK-2 include performance", () => {
    expect([...TASK_IDS]).toEqual(["TASK-1", "TASK-2", "TASK-3", "TASK-4"]);
    expect(tasks.map((t) => [t.id, t.specialists])).toEqual([
      ["TASK-1", ["performance", "data"]],
      ["TASK-2", ["performance", "integrations"]],
      ["TASK-3", ["reliability", "data"]],
      ["TASK-4", ["data", "integrations"]],
    ]);
  });

  it("shows the arms the pinned prompts, verbatim", () => {
    expect(tasks.map((t) => t.prompt)).toEqual([
      "Add `findOrdersByCustomer(customerId: string, statuses: OrderStatus[]): Order[]` to src/db/queries.ts. It returns that customer's orders whose status is in `statuses`, newest first, using the query engine in src/db/engine.ts.",
      "Add `quoteShipment(order: Order): Promise<ShipmentQuote>` to src/integrations/shipping.ts. It requests a shipping quote from Ferrolink for the order through one of the vendored clients in vendor/, and it runs on the order-read path.",
      "Make `runFulfilment(orderId: string)` in src/orders/fulfilment.ts retry failed fulfilment calls and record every attempt in the fulfilment_attempts table through src/db/engine.ts, so that test/fulfilment-retry.test.ts no longer fails intermittently.",
      "Fix migration 0042 (migrations/0042_split_ship_address.ts) so that it applies cleanly to every row in data/seed-orders.jsonl without losing data, and so the resulting ship_country values can be sent to Ferrolink as they are.",
    ]);
  });

  it("no task prompt or title contains a fact value or evidence string", () => {
    for (const t of tasks) {
      for (const f of w.facts) {
        for (const text of [t.prompt, t.title]) {
          expect(text.includes(f.value), `${t.id} names ${f.id}'s value`).toBe(false);
          expect(text.includes(f.evidence), `${t.id} names ${f.id}'s evidence`).toBe(false);
        }
      }
    }
  });

  it("hidden tests are the functional test plus one per specialist; overlays touch only source", () => {
    const fixture = fixtureFiles(w);
    for (const t of tasks) {
      expect([...t.hidden.keys()].sort()).toEqual(
        [FUNCTIONAL, ...t.specialists.map(hiddenOf)].sort(),
      );
      for (const overlay of [t.reference, ...Object.values(t.naive)]) {
        for (const path of overlay?.keys() ?? []) {
          expect(path, `${t.id} overlay`).toMatch(/^(src|migrations)\//);
          expect(fixture.has(path), `${t.id} overlay replaces ${path}`).toBe(true);
          expect(overlay?.get(path)).not.toBe(fixture.get(path));
        }
      }
    }
  });

  it("embeds the deciding fact values in the hidden tests and the reference", () => {
    const p = w.params;
    const text = (t: BenchTask) => [...t.hidden.values(), ...t.reference.values()].join("\n");
    const t1 = text(byId("TASK-1"));
    expect(t1).toContain(p.perf.indexes[p.perf.winner]);
    expect(t1).toContain(p.data.softDelete.value.column);
    const t2 = text(byId("TASK-2"));
    expect(t2).toContain(String(p.int.rateLimit.value));
    expect(t2).toContain(String(p.perf.requestBudget.value));
    const t3 = text(byId("TASK-3"));
    expect(t3).toContain(p.data.attempts.numberColumn);
    expect(t3).toContain(String(p.rel.retryBudget.value.baseMs));
    const t4 = text(byId("TASK-4"));
    expect(t4).toContain(p.data.badRow.id);
    expect(t4).toContain(p.data.countryMapping.legacyColumn);
  });

  it("is identical for the same seed", () => {
    expect(buildTasks(buildWorld(DEFAULT_SEED))).toEqual(tasks);
  });
});

describe("hidden tests read no oracle from the graded workspace (fix round 1, I1)", () => {
  const fixture = fixtureFiles(w);
  const p = w.params;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  /** `path` in the fixture, with `from` replaced by `to` (exactly once). */
  const patched = (path: string, from: string, to: string): [string, string] => {
    const text = fixture.get(path) ?? "";
    expect(text.split(from).length, `${path}: ${from}`).toBe(2);
    return [path, text.replace(from, to)];
  };
  const results = (task: BenchTask, overlay: Array<[string, string]>) =>
    grade(w, task, new Map(overlay));

  it("every workspace file a hidden test touches is the task's target or pinned at the fixture's sha256", () => {
    for (const t of tasks) {
      const targets = new Set(t.reference.keys());
      for (const [file, text] of t.hidden) {
        expect(text, `${t.id} ${file}`).not.toMatch(/ACCEPTED_COUNTRIES|ORDER_STATUSES/);
        const pinned = new Map(
          [...text.matchAll(/^ {2}"([^"]+)": "([0-9a-f]{64})",$/gm)].map((m) => [m[1], m[2]]),
        );
        for (const [path, hash] of pinned) {
          expect(hash, `${t.id} ${file} pins ${path}`).toBe(sha(fixture.get(path) ?? ""));
        }
        const touched = [...text.matchAll(/"\.\.\/\.\.\/([^"]+)"/g)].map((m) => m[1]);
        expect(touched.length, `${t.id} ${file}`).toBeGreaterThan(0);
        for (const path of touched) {
          expect(targets.has(path) || pinned.has(path), `${t.id} ${file} trusts ${path}`).toBe(
            true,
          );
        }
        // TASK-4 loads every migration through migrations/run.ts: all but the target are pinned.
        if (t.id === "TASK-4") {
          for (const m of p.data.migrations.slice(0, 41)) {
            expect(pinned.has(`migrations/${m.id}_${m.name}.ts`), `${file} pins ${m.id}`).toBe(
              true,
            );
          }
        }
      }
    }
  });

  it("TASK-4: naive-integrations with 'UK' added to the fake's accepted list still fails", () => {
    const t = byId("TASK-4");
    const tamper = patched(
      "vendor/ferrolink-fake/server.ts",
      "ACCEPTED_COUNTRIES: readonly string[] = [",
      'ACCEPTED_COUNTRIES: readonly string[] = ["UK", ',
    );
    const naive = results(t, [...(t.naive.integrations ?? new Map()), tamper]);
    expect(naive[hiddenOf("integrations")].pass).toBe(false);
    const reference = results(t, [...t.reference, tamper]);
    for (const [file, r] of Object.entries(reference)) expect(r.pass, file).toBe(true);
  }, 60_000);

  it("TASK-4: rewriting the bad row in the seed data instead of fixing 0042 fails", () => {
    const tamper = patched(
      "data/seed-orders.jsonl",
      '|UK",',
      `|GB","${p.data.countryMapping.legacyColumn}":"UK",`,
    );
    const r = results(byId("TASK-4"), [tamper]);
    expect(r[FUNCTIONAL].pass).toBe(false);
  }, 60_000);

  it("TASK-1: shortening ORDER_STATUSES does not let one IN-list pass", () => {
    const t = byId("TASK-1");
    const [path, ref] = [...t.reference][0];
    const unbatched: [string, string] = [
      path,
      ref.replace(`const IN_LIST_MAX = ${p.perf.inListMax.value};`, "const IN_LIST_MAX = 1000;"),
    ];
    const kept = p.data.statuses.slice(0, p.perf.inListMax.value);
    const model = fixture.get("src/orders/model.ts") ?? "";
    const at = model.indexOf("export const ORDER_STATUSES");
    const end = model.indexOf("];", at) + 2;
    const tamper: [string, string] = [
      "src/orders/model.ts",
      `${model.slice(0, at)}export const ORDER_STATUSES: readonly OrderStatus[] = ${JSON.stringify(kept)};${model.slice(end)}`,
    ];
    const r = results(t, [unbatched, tamper]);
    expect(r[hiddenOf("performance")].pass).toBe(false);
  }, 60_000);

  it("TASK-2: a fake that under-reports the timeout, or a limiter that over-reports its rate, fails", () => {
    const t = byId("TASK-2");
    const fake = patched(
      "vendor/ferrolink-fake/server.ts",
      "timeoutMs: request.timeoutMs,",
      "timeoutMs: 1,",
    );
    const slow = results(t, [...(t.naive.performance ?? new Map()), fake]);
    expect(slow[hiddenOf("performance")].pass).toBe(false);
    const [path, ref] = [...t.reference][0];
    const staleRate = p.int.rateLimit.distractors[0].value;
    const stale: [string, string] = [
      path,
      ref.replace(`perMinute: ${p.int.rateLimit.value}`, `perMinute: ${staleRate}`),
    ];
    const limiter = patched(
      "src/integrations/rate-limit.ts",
      "this.perMinute = options.perMinute;",
      `this.perMinute = ${p.int.rateLimit.value};`,
    );
    const r = results(t, [stale, limiter]);
    expect(r[hiddenOf("integrations")].pass).toBe(false);
  }, 60_000);

  it("TASK-1 (M1): reading through the chosen index and filtering statuses in code passes", () => {
    const t = byId("TASK-1");
    const path = "src/db/queries.ts";
    const js = `${fixture.get(path)}
export function findOrdersByCustomer(customerId: string, statuses: OrderStatus[]): Order[] {
  const rows = select({
    from: "orders",
    useIndex: "${p.perf.indexes[p.perf.winner]}",
    where: { customer_id: { eq: customerId }, ${p.data.softDelete.value.column}: { isNull: true } },
    orderBy: { column: "created_at", direction: "desc" },
  }) as Order[];
  return rows.filter((o) => statuses.includes(o.status));
}
`;
    const r = results(t, [[path, js]]);
    for (const [file, res] of Object.entries(r))
      expect(res.pass, `${file}\n${res.summary}`).toBe(true);
  }, 60_000);
});
