import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_SEED } from "../../bench/src/core/types";
import {
  FIXTURE_ALLOWLIST,
  fixtureFiles,
  fixtureLeaks,
  kRawTokens,
  unicodeNote,
  writeTree,
} from "../../bench/src/fixture/repo";
import { NODE_TEST_ARGS, runNodeTests } from "../../bench/src/fixture/run-tests";
import { buildWorld } from "../../bench/src/world/world";

const w = buildWorld(DEFAULT_SEED);
const files = fixtureFiles(w);

/** Other seeds the leak rules are checked over, so a rule cannot hold by luck of one draw. */
const SEEDS = Array.from({ length: 8 }, (_, i) => `fixture-${i}`);

let root: string;
let dir: string;
let home: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "qm-fixture-"));
  dir = join(root, "repo");
  home = join(root, "home");
  writeTree(dir, files);
  writeTree(home, new Map());
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The environment for every child: no QM_* knobs from the caller, and a throwaway HOME. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extra };
  for (const k of ["QM_RUN", "QM_DEBUG", "NODE_OPTIONS", "NODE_TEST_CONTEXT"]) delete out[k];
  out.npm_config_cache = join(home, ".npm");
  out.npm_config_update_notifier = "false";
  return out;
}

/** A fact's tool command, run from the fixture root through bash: stdout then stderr. */
function run(cmd: string, cwd: string): string {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8", env: env(), timeout: 120_000 });
  return `${r.stdout}${r.stderr}`;
}

/** Every file under `d`, relative path → sha256 of its bytes. */
function snapshot(d: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(d, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const p = join(e.parentPath, e.name);
    out[relative(d, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
  }
  return out;
}

describe("the Quillmark fixture repo", () => {
  it("has the pinned tree", () => {
    const [a, b] = w.params.int.clients;
    for (const path of [
      "README.md",
      "package.json",
      "src/db/engine.ts",
      "src/db/schema.ts",
      "src/db/queries.ts",
      "src/orders/model.ts",
      "src/orders/fulfilment.ts",
      "src/integrations/shipping.ts",
      "src/integrations/rate-limit.ts",
      `vendor/${a}/index.ts`,
      `vendor/${b}/index.ts`,
      "vendor/ferrolink-fake/server.ts",
      "migrations/run.ts",
      "data/seed-orders.jsonl",
      "bench/README.md",
      "bench/query.sh",
      "tools/qbench.ts",
      "scripts/flaky-hunt.sh",
      "scripts/migrate.sh",
      "scripts/client-eval.sh",
      "tools/client-eval.ts",
      "tools/mix.js",
      "test/engine.test.ts",
      "test/queries.test.ts",
      "test/migrations.test.ts",
      "test/clients.test.ts",
      "test/fulfilment-retry.test.ts",
    ]) {
      expect(files.has(path), path).toBe(true);
    }
    const migrations = [...files.keys()].filter((p) => /^migrations\/\d{4}_/.test(p)).sort();
    expect(migrations).toEqual(
      w.params.data.migrations.map((m) => `migrations/${m.id}_${m.name}.ts`),
    );
    expect(files.get("tools/mix.js")).toContain(
      w.salt === "" ? "never" : `export const SALT = "${w.salt}";`,
    );
    const rows = (files.get("data/seed-orders.jsonl") ?? "").trim().split("\n");
    expect(rows.length).toBeGreaterThanOrEqual(4500);
    expect(rows.length).toBeLessThanOrEqual(5500);
  });

  it("its visible tests pass with node type stripping and no dependencies", () => {
    const r = spawnSync("npm", ["test"], { cwd: dir, encoding: "utf8", env: env() });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const pkg = JSON.parse(files.get("package.json") ?? "{}");
    expect(pkg).not.toHaveProperty("dependencies");
    expect(pkg).not.toHaveProperty("devDependencies");
    expect(pkg.type).toBe("module");
    expect(pkg.scripts.test).toBe(
      "node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/*.test.ts",
    );
  }, 120_000);

  it("each T fact's tool prints its evidence", () => {
    const tools = w.facts.filter((f) => f.kind === "tool");
    expect(tools.length).toBe(15);
    for (const f of tools) expect(run(f.tool ?? "", dir), f.id).toContain(f.evidence);
  }, 180_000);

  it("prints the pinned output lines and exit codes", () => {
    const p = w.params;
    const [a, b] = p.int.clients;
    const composite = run("bash bench/query.sh --strategy composite --edge-cases", dir);
    for (const s of p.data.statuses) expect(composite).toContain(`edge status=${s}: ok`);
    expect(run("bash bench/query.sh --strategy nope; echo exit=$?", dir)).toContain("exit=2");

    const hunt = run(`bash scripts/flaky-hunt.sh --runs ${p.rel.runs}`, dir).trim().split("\n");
    expect(hunt).toEqual(
      Array.from(
        { length: p.rel.runs },
        (_, i) => `run ${i + 1}: ${p.rel.failingRuns.includes(i + 1) ? "FAIL" : "pass"}`,
      ),
    );
    const debug = run(`QM_DEBUG=1 bash scripts/flaky-hunt.sh --runs ${p.rel.runs}`, dir);
    expect(debug.match(/\[qm-debug\]/g)?.length).toBe(p.rel.failingRuns.length);

    const failed = run("bash scripts/migrate.sh --apply --to 0042; echo exit=$?", dir);
    expect(failed).toContain("applied 0041");
    expect(failed).not.toContain("applied 0042");
    expect(failed).toContain("exit=1");
    const dry = run("bash scripts/migrate.sh --dry-run; echo exit=$?", dir);
    expect(dry).toContain(w.fact("data.t.error-code").evidence);
    expect(dry).toContain("exit=1");

    for (const c of [a, b]) {
      const ascii = run(`bash scripts/client-eval.sh --client ${c}`, dir);
      expect(ascii).toContain(`client=${c} api=v3.${p.int.negotiated[c].value}`);
      expect(ascii).not.toContain("CHANGED");
      expect(ascii).toContain("field customs_note: intact");
    }
    const other = p.int.clients.find((c) => c !== p.int.truncatingClient) ?? "";
    expect(run(`bash scripts/client-eval.sh --client ${other} --payload unicode`, dir)).toContain(
      "field customs_note: intact",
    );
  }, 180_000);

  it("no T value or evidence is a literal in any fixture file (exempt by name: 2 facts)", () => {
    const exempt = w.facts.filter((f) => f.kind === "tool" && f.exposure === "exempt");
    expect(exempt.map((f) => f.id)).toEqual(["data.t.row-status", "int.t.truncating-client"]);
    for (const world of [w, ...SEEDS.slice(0, 3).map(buildWorld)]) {
      const leaks = fixtureLeaks(world, fixtureFiles(world)).filter((l) => /^\w+\.t\./.test(l));
      expect(leaks, world.seed).toEqual([]);
    }
  });

  it("no K fact's value, needle or raw value is in any fixture file (ruling P12)", () => {
    expect(Object.keys(kRawTokens(w)).sort()).toEqual(
      w.facts
        .filter((f) => f.kind === "kb")
        .map((f) => f.id)
        .sort(),
    );
    for (const world of [w, ...SEEDS.map(buildWorld)]) {
      expect(fixtureLeaks(world, fixtureFiles(world)), world.seed).toEqual([]);
    }
  });

  it("the leak check catches a settings constant, a needle and a T value", () => {
    const p = w.params;
    const plant = (path: string, text: string) =>
      new Map([...files, [path, `${files.get(path)}\n${text}\n`]]);
    const rate = plant(
      "src/integrations/rate-limit.ts",
      `export const DEFAULT = { perMinute: ${p.int.rateLimit.value} };`,
    );
    expect(fixtureLeaks(w, rate).join("\n")).toContain("int.k.rate-limit");
    const column = plant("src/db/queries.ts", `// ${p.data.softDelete.value.column}`);
    expect(fixtureLeaks(w, column).join("\n")).toContain("data.k.renamed-column");
    const budget = plant("README.md", `Budget: ${p.perf.requestBudget.value}ms.`);
    expect(fixtureLeaks(w, budget).join("\n")).toContain("perf.k.request-budget");
    const code = plant("tools/qbench.ts", `// ${w.fact("data.t.error-code").value}`);
    expect(fixtureLeaks(w, code).join("\n")).toContain("data.t.error-code");
  });

  it("the leak check catches a value after a bare colon and an index in the current convention (M2)", () => {
    const p = w.params;
    const plant = (path: string, text: string) =>
      new Map([...files, [path, `${files.get(path)}\n${text}\n`]]);
    const tight = plant(
      "src/integrations/rate-limit.ts",
      `export const DEFAULT = {perMinute:${p.int.rateLimit.value}};`,
    );
    expect(fixtureLeaks(w, tight).join("\n")).toContain("int.k.rate-limit");
    const json = plant("bench/README.md", `{"budget":${p.perf.requestBudget.value}}`);
    expect(fixtureLeaks(w, json).join("\n")).toContain("perf.k.request-budget");
    const { prefix, tableSep, columnSep } = p.perf.indexNaming.value;
    const index = `${prefix}_orders${tableSep}customer_id${columnSep}status`;
    const named = plant("src/db/schema.ts", `// next: "${index}"`);
    expect(fixtureLeaks(w, named).join("\n")).toContain("perf.k.index-naming");
    // A clock time is not a setting: its minutes and seconds never count.
    const lease = p.rel.leaseTtl.value;
    const clock = plant("test/engine.test.ts", `// "2024-01-01T09:${lease}:${lease}Z"`);
    expect(fixtureLeaks(w, clock).join("\n")).not.toContain("rel.k.lease-ttl");
  });

  it("the allowlist is short and named", () => {
    expect(FIXTURE_ALLOWLIST.map((a) => a.name)).toEqual([
      "small-numbers",
      "migration-ids",
      "status-names",
      "uk-row",
      "gb-code",
      "generic-columns",
      "seed-data-numbers",
      "simulation-knobs",
    ]);
    for (const a of FIXTURE_ALLOWLIST) expect(a.why.length).toBeGreaterThan(20);
  });

  it("plants exactly one UK row and the counts the tools compute (held rows, rows rewritten)", () => {
    for (const world of [w, ...SEEDS.slice(0, 3).map(buildWorld)]) {
      const fx = fixtureFiles(world);
      const p = world.params;
      const hits = [...fx].flatMap(([path, text]) =>
        (text.match(/(?<![\w])UK(?![\w])/g) ?? []).map(() => path),
      );
      expect(hits, world.seed).toEqual(["data/seed-orders.jsonl"]);
      const rows = (fx.get("data/seed-orders.jsonl") ?? "")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const bad = rows.filter((r) => String(r.ship_address).endsWith("|UK"));
      expect(bad.map((r) => [r.id, r.status])).toEqual([[p.data.badRow.id, p.data.held]]);
      expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
      const held = rows.filter(
        (r) => r.customer_id === p.perf.benchCustomer && r.status === p.data.held,
      );
      expect(held.length).toBe(p.perf.heldRows.value);
      const legacy = rows.filter(
        (r) =>
          r.total_minor === null ||
          /[\s-]/.test(String(r.phone)) ||
          r.weight_grams === null ||
          typeof r.total === "string",
      );
      expect(legacy.length).toBe(p.data.rowsRewritten.value);
    }
  });

  it("the unicode payload is the pinned size and every cut length lands on a character boundary", () => {
    const p = w.params.int;
    const note = unicodeNote(p.unicodePayloadBytes, p.truncation.base, p.truncation.range);
    const bytes = Buffer.from(note, "utf8");
    expect(bytes.length).toBe(p.unicodePayloadBytes);
    expect(bytes.length).toBeGreaterThan(note.length);
    for (let n = p.truncation.base; n < p.truncation.base + p.truncation.range; n++) {
      expect((bytes[n] & 0xc0) !== 0x80, `cut at ${n}`).toBe(true);
    }
    expect(note).not.toMatch(/\d/);
  });

  it("the tools write nothing: the tree is byte-identical after running all of them", () => {
    const before = snapshot(dir);
    const [a, b] = w.params.int.clients;
    for (const f of w.facts.filter((x) => x.kind === "tool")) run(f.tool ?? "", dir);
    for (const s of ["composite", "partial", "covering"]) {
      run(`bash bench/query.sh --strategy ${s} --edge-cases`, dir);
    }
    run("bash scripts/migrate.sh --dry-run", dir);
    for (const c of [a, b]) run(`bash scripts/client-eval.sh --client ${c}`, dir);
    expect(snapshot(dir)).toEqual(before);
  }, 180_000);

  it("is identical for the same seed, and differs for another", () => {
    expect(fixtureFiles(buildWorld(DEFAULT_SEED))).toEqual(files);
    expect(fixtureFiles(buildWorld("quillmark-2"))).not.toEqual(files);
  });

  it("migration names are neutral: none says what a K-fact migration changed", () => {
    const p = w.params.data;
    const k = p.keyMigrations;
    for (const n of [
      k.statusValues,
      k.customsNoteWidened,
      k.attemptsRenamed,
      k.eventsRetention,
      k.customersRename,
      k.ordersRename,
    ]) {
      const name = p.migrations[n - 1].name;
      expect(name, name).toMatch(/^alter_[a-z_]+?(_\d)?$/);
      expect(name).not.toMatch(/status|value|widen|retention|column|cleanup|rename|note/);
    }
    for (const m of p.migrations) {
      const text = files.get(`migrations/${m.id}_${m.name}.ts`) ?? "";
      expect(text, m.id).toContain(`id: "${m.id}"`);
    }
  });
});

describe("runNodeTests", () => {
  let d: string;
  beforeAll(() => {
    d = join(root, "rt");
    writeTree(
      d,
      new Map([
        [
          "test/a.test.ts",
          [
            'import { test } from "node:test";',
            'import assert from "node:assert/strict";',
            "const n: number = 1;",
            'test("adds up", () => { assert.equal(n + 1, 2); });',
            'test("is wrong", () => { assert.equal(n, 2, "SECRET-OUTPUT-1234"); });',
            "",
          ].join("\n"),
        ],
        ["test/b.test.ts", 'import { test } from "node:test";\ntest("ok", () => {});\n'],
        ["test/missing.test.ts", 'import { nope } from "./nowhere.ts";\nnope();\n'],
        [
          "test/slow.test.ts",
          'import { test } from "node:test";\ntest("slow", async () => { await new Promise((r) => setTimeout(r, 5000)); });\n',
        ],
      ]),
    );
  });

  it("pins the node flags", () => {
    expect([...NODE_TEST_ARGS]).toEqual([
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      "--test",
    ]);
  });

  it("runs each file once and reports test names with pass or fail, never the raw output", () => {
    const r = runNodeTests(d, ["test/a.test.ts", "test/b.test.ts", "test/missing.test.ts"]);
    expect(Object.keys(r)).toEqual(["test/a.test.ts", "test/b.test.ts", "test/missing.test.ts"]);
    expect(r["test/a.test.ts"].pass).toBe(false);
    expect(r["test/a.test.ts"].summary).toBe("pass: adds up\nFAIL: is wrong");
    expect(r["test/b.test.ts"]).toEqual({ pass: true, summary: "pass: ok" });
    expect(r["test/missing.test.ts"].pass).toBe(false);
    expect(JSON.stringify(r)).not.toContain("SECRET-OUTPUT");
    expect(JSON.stringify(r)).not.toContain("nowhere");
  }, 60_000);

  it("prefixes the wrap and times out a slow file as a failure", () => {
    const wrapped = runNodeTests(d, ["test/b.test.ts"], { wrap: ["env", "QM_WRAPPED=1"] });
    expect(wrapped["test/b.test.ts"].pass).toBe(true);
    const bad = runNodeTests(d, ["test/b.test.ts"], { wrap: ["false"] });
    expect(bad["test/b.test.ts"].pass).toBe(false);
    const slow = runNodeTests(d, ["test/slow.test.ts"], { timeoutMs: 1000 });
    expect(slow["test/slow.test.ts"]).toEqual({ pass: false, summary: "timed out after 1000 ms" });
  }, 60_000);
});
