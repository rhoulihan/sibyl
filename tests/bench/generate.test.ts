import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCK_PATH, runGen } from "../../bench/gen";
import { estimateTokens } from "../../bench/src/core/tokens";
import { SPECIALISTS } from "../../bench/src/core/types";
import {
  corpusDigest,
  corpusFiles,
  DEFAULT_SEED,
  generate,
  kbTokens,
  loadCorpus,
  writeCorpus,
} from "../../bench/src/generate";
import { scanForSecrets } from "../../src/scrub/scan";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const c = generate(DEFAULT_SEED);
const root = mkdtempSync(join(tmpdir(), "qm-corpus-"));
const dir = join(root, "corpus");
const home = join(root, "home");

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  writeCorpus(c, dir);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Every file under `d`: relative path → text. */
function walk(d: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(d, { recursive: true, withFileTypes: true })) {
    if (e.isFile())
      out.set(
        relative(d, join(e.parentPath, e.name)),
        readFileSync(join(e.parentPath, e.name), "utf8"),
      );
  }
  return out;
}

function run(cmd: string, cwd: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  for (const k of ["QM_RUN", "QM_DEBUG", "NODE_OPTIONS"]) delete env[k];
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8", env, timeout: 120_000 });
  return `${r.stdout}${r.stderr}`;
}

describe("the generated corpus", () => {
  it("same seed, same corpus: the digest equals corpus.lock.json", () => {
    const lock = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
    expect(lock.seed).toBe(DEFAULT_SEED);
    expect(corpusDigest(c)).toBe(lock.digest);
    expect(corpusDigest(generate(DEFAULT_SEED))).toBe(lock.digest);
    expect(corpusDigest(generate("quillmark-2"))).not.toBe(lock.digest);
    expect(lock.kbTokens).toEqual(kbTokens(c));
    expect(Object.keys(lock)).toEqual(["seed", "digest", "kbTokens"]);
  });

  it("writes the pinned layout", () => {
    const files = walk(dir);
    for (const p of ["registry.json", "questions.json", "scripts.json", "manifest.json"]) {
      expect(files.has(p), p).toBe(true);
    }
    expect(files.has("fixture/package.json")).toBe(true);
    for (const s of SPECIALISTS) expect(files.has(`kb/${s}/README.md`), s).toBe(true);
    for (const t of c.tasks) {
      expect(JSON.parse(files.get(`tasks/${t.id}/task.json`) ?? "{}")).toEqual({
        id: t.id,
        title: t.title,
        specialists: t.specialists,
        prompt: t.prompt,
      });
      for (const p of t.hidden.keys()) expect(files.has(`tasks/${t.id}/hidden/${p}`), p).toBe(true);
      for (const p of t.reference.keys())
        expect(files.has(`tasks/${t.id}/reference/${p}`)).toBe(true);
      for (const s of t.specialists) {
        for (const p of t.naive[s]?.keys() ?? []) {
          expect(files.has(`tasks/${t.id}/naive-${s}/${p}`)).toBe(true);
        }
      }
    }
    expect(JSON.parse(files.get("manifest.json") ?? "{}")).toEqual({
      seed: DEFAULT_SEED,
      digest: corpusDigest(c),
      kbTokens: kbTokens(c),
    });
  });

  it("every planted fact is findable: K evidence in its home file, T evidence in its tool's output", () => {
    for (const f of c.registry.facts) {
      if (f.kind === "kb") {
        expect(readFileSync(join(dir, f.home ?? ""), "utf8"), f.id).toContain(f.evidence);
        for (const d of f.distractors) {
          expect(readFileSync(join(dir, d.file), "utf8"), `${f.id} ${d.kind}`).toContain(
            d.evidence,
          );
        }
      } else {
        expect(run(f.tool ?? "", join(dir, "fixture")), f.id).toContain(f.evidence);
      }
    }
  }, 180_000);

  it("no T value or evidence appears in any file an arm can see (fixture, KBs, prompts)", () => {
    const seen: Array<[string, string]> = [
      ...[...c.fixture].map(([p, t]): [string, string] => [`fixture/${p}`, t]),
      ...SPECIALISTS.flatMap((s) =>
        [...c.kb[s]].map(([p, t]): [string, string] => [`kb/${s}/${p}`, t]),
      ),
      ...c.tasks.map((t): [string, string] => [`${t.id} prompt`, `${t.title}\n${t.prompt}`]),
      ...c.questions.map((q): [string, string] => [`${q.id} question`, q.question]),
      ...SPECIALISTS.map((s): [string, string] => [`${s} script`, c.scripts[s].join("\n")]),
    ];
    const tFacts = c.registry.facts.filter((f) => f.kind === "tool");
    expect(tFacts.filter((f) => f.exposure === "exempt").map((f) => f.id)).toEqual([
      "data.t.row-status",
      "int.t.truncating-client",
    ]);
    for (const f of tFacts.filter((x) => x.exposure !== "exempt")) {
      for (const [where, text] of seen) {
        expect(text.includes(f.value), `${f.id} value in ${where}`).toBe(false);
        expect(text.includes(f.evidence), `${f.id} evidence in ${where}`).toBe(false);
      }
    }
  });

  it("each K value is in its home file only, and no K needle is in the fixture", () => {
    const kb = SPECIALISTS.flatMap((s) =>
      [...c.kb[s]].map(([p, t]) => [`kb/${s}/${p}`, t] as const),
    );
    for (const f of c.registry.facts.filter((x) => x.kind === "kb")) {
      const holders = kb.filter(([, t]) => t.includes(f.value)).map(([p]) => p);
      expect(holders, f.id).toEqual([f.home]);
      for (const [p, t] of c.fixture) {
        for (const n of f.needles) expect(t.includes(n), `${f.id}: ${n} in ${p}`).toBe(false);
      }
    }
  });

  it("the secret scan finds nothing in any written file", () => {
    const files = walk(dir);
    expect(files.size).toBe(corpusFiles(c).size + 1);
    for (const [p, t] of files) expect(scanForSecrets(t), p).toEqual([]);
  });

  it("KBs total 1M ± 10% estimated tokens, about 250K each", () => {
    const t = kbTokens(c);
    for (const s of SPECIALISTS) {
      expect(t[s]).toBe([...c.kb[s].values()].reduce((n, x) => n + estimateTokens(x), 0));
      expect(Math.abs(t[s] - 250_000)).toBeLessThanOrEqual(25_000);
    }
    const total = SPECIALISTS.reduce((n, s) => n + t[s], 0);
    expect(Math.abs(total - 1_000_000)).toBeLessThanOrEqual(100_000);
  });

  it("writeCorpus then loadCorpus round-trips", () => {
    const loaded = loadCorpus(dir);
    expect(loaded.dir).toBe(dir);
    expect(loaded.seed).toBe(DEFAULT_SEED);
    expect(loaded.digest).toBe(corpusDigest(c));
    expect(loaded.registry).toEqual(c.registry);
    expect(loaded.questions).toEqual(c.questions);
    expect(loaded.scripts).toEqual(c.scripts);
    expect(loaded.tasks).toEqual(c.tasks);
    expect(loaded.tasks.map((t) => t.id)).toEqual(c.tasks.map((t) => t.id));
    for (const s of SPECIALISTS) {
      expect(loaded.kbFiles[s]).toEqual([...c.kb[s].keys()].map((p) => `kb/${s}/${p}`).sort());
    }
  });

  it("refuses to write over a non-empty dir, and refuses to load a corpus that no longer matches", () => {
    expect(() => writeCorpus(c, dir)).toThrow(/not empty/);
    const copy = join(root, "tampered");
    writeCorpus(c, copy);
    writeFileSync(join(copy, "fixture", "README.md"), "changed\n");
    expect(() => loadCorpus(copy)).toThrow(/does not match/);
  });
});

describe("bench/gen.ts", () => {
  const quiet = () => {
    const lines: string[] = [];
    return { lines, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  };

  it("--update-lock writes the lock and --check-lock accepts it; a stale lock fails naming both digests", () => {
    const lockPath = join(root, "lock.json");
    const a = quiet();
    expect(runGen(["--update-lock"], { lockPath, ...a })).toBe(0);
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    expect(lock).toEqual({ seed: DEFAULT_SEED, digest: corpusDigest(c), kbTokens: kbTokens(c) });
    expect(runGen(["--check-lock"], { lockPath, ...quiet() })).toBe(0);
    writeFileSync(lockPath, JSON.stringify({ ...lock, digest: "0".repeat(64) }));
    const b = quiet();
    expect(runGen(["--check-lock"], { lockPath, ...b })).toBe(1);
    expect(b.lines.join("\n")).toContain(corpusDigest(c));
    expect(b.lines.join("\n")).toContain("0".repeat(64));
  });

  it("--out writes a corpus for --seed; bad usage exits 2", () => {
    const out = join(root, "cli-out");
    expect(runGen(["--out", out, "--seed", "quillmark-2"], quiet())).toBe(0);
    expect(loadCorpus(out).seed).toBe("quillmark-2");
    expect(runGen([], quiet())).toBe(2);
    expect(runGen(["--check-lock", "--update-lock"], quiet())).toBe(2);
    expect(runGen(["--seed", "x"], quiet())).toBe(2);
  });

  it("runs as a script: tsx bench/gen.ts --check-lock passes on the committed lock", () => {
    const r = spawnSync(join(REPO, "node_modules/.bin/tsx"), ["bench/gen.ts", "--check-lock"], {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: 120_000,
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout).toContain(corpusDigest(c));
  }, 120_000);
});
