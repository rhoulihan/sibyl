import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { makeRng } from "./core/rng";
import { estimateTokens } from "./core/tokens";
import {
  type BenchTask,
  type Corpus,
  DEFAULT_SEED,
  type Question,
  type Registry,
  SPECIALISTS,
  type Specialist,
  type TaskId,
} from "./core/types";
import { fixtureFiles, fixtureLeaks, writeTree } from "./fixture/repo";
import { buildTasks, TASK_IDS } from "./fixture/tasks";
import { KB_BUILDERS } from "./kb/index";
import { buildQuestions } from "./questions";
import { buildScripts } from "./scripts";
import { buildWorld } from "./world/world";

export { DEFAULT_SEED };

/**
 * A corpus read back from disk. `kbFiles` are workspace-relative KB paths
 * (`kb/data/dictionary/orders.md`), sorted; `digest` is the digest of the files as read, which
 * `loadCorpus` checks against the manifest.
 */
export type LoadedCorpus = {
  dir: string;
  seed: string;
  digest: string;
  registry: Registry;
  questions: Question[];
  scripts: Record<Specialist, string[]>;
  tasks: BenchTask[];
  kbFiles: Record<Specialist, string[]>;
};

export type Manifest = { seed: string; digest: string; kbTokens: Record<Specialist, number> };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const byPath = ([a]: [string, string], [b]: [string, string]) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The whole corpus for `seed`. Pure: the same seed gives the same corpus, byte for byte. Throws if
 * the world breaks an invariant (`buildWorld`), a KB plants a forbidden string (`composeDoc`), or
 * the fixture gives away an answer (`fixtureLeaks`).
 */
export function generate(seed: string): Corpus {
  const world = buildWorld(seed);
  const kb = Object.fromEntries(
    SPECIALISTS.map((s) => [s, KB_BUILDERS[s](world, makeRng(seed).fork(`kb/${s}`))]),
  ) as Record<Specialist, Map<string, string>>;
  const fixture = fixtureFiles(world);
  const leaks = fixtureLeaks(world, fixture);
  if (leaks.length > 0) {
    throw new Error(`corpus ${seed}: the fixture gives away answers: ${leaks.join("; ")}`);
  }
  return {
    seed,
    fixture,
    kb,
    registry: { version: 1, seed, facts: world.facts, bridges: world.bridges },
    questions: buildQuestions(world),
    scripts: buildScripts(world, kb),
    tasks: buildTasks(world),
  };
}

/** Every file of the corpus except `manifest.json`: corpus-relative path → content. */
export function corpusFiles(c: Corpus): Map<string, string> {
  const files = new Map<string, string>();
  for (const [p, t] of c.fixture) files.set(`fixture/${p}`, t);
  for (const s of SPECIALISTS) for (const [p, t] of c.kb[s]) files.set(`kb/${s}/${p}`, t);
  files.set("registry.json", json(c.registry));
  files.set("questions.json", json(c.questions));
  files.set("scripts.json", json(c.scripts));
  for (const t of c.tasks) {
    const at = `tasks/${t.id}`;
    files.set(
      `${at}/task.json`,
      json({ id: t.id, title: t.title, specialists: t.specialists, prompt: t.prompt }),
    );
    for (const [p, text] of t.hidden) files.set(`${at}/hidden/${p}`, text);
    for (const [p, text] of t.reference) files.set(`${at}/reference/${p}`, text);
    for (const s of t.specialists) {
      for (const [p, text] of t.naive[s] ?? new Map()) files.set(`${at}/naive-${s}/${p}`, text);
    }
  }
  return files;
}

/** sha256 over the sorted lines `path\0sha256(content)\n`. */
function digestOf(files: Map<string, string>): string {
  return sha256(
    [...files]
      .sort(byPath)
      .map(([p, t]) => `${p}\0${sha256(t)}\n`)
      .join(""),
  );
}

export function corpusDigest(c: Corpus): string {
  return digestOf(corpusFiles(c));
}

/** Estimated tokens of each specialist's KB. */
export function kbTokens(c: Corpus): Record<Specialist, number> {
  return Object.fromEntries(
    SPECIALISTS.map((s) => [s, [...c.kb[s].values()].reduce((n, t) => n + estimateTokens(t), 0)]),
  ) as Record<Specialist, number>;
}

/**
 * Writes `c` under `dir` in the pinned layout, plus `manifest.json` ({seed, digest, kbTokens}).
 * `dir` must not exist yet or be empty.
 */
export function writeCorpus(c: Corpus, dir: string): void {
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    throw new Error(`writeCorpus: ${dir} is not empty`);
  }
  writeTree(dir, corpusFiles(c));
  const manifest: Manifest = { seed: c.seed, digest: corpusDigest(c), kbTokens: kbTokens(c) };
  writeFileSync(join(dir, "manifest.json"), json(manifest));
}

/** Every file under `dir`, `manifest.json` left out: relative path → text. */
function readAll(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = relative(dir, join(e.parentPath, e.name));
    if (path !== "manifest.json") files.set(path, readFileSync(join(dir, path), "utf8"));
  }
  return files;
}

/** The files under `prefix`, keyed by the rest of their path. */
function overlay(files: Map<string, string>, prefix: string): Map<string, string> {
  return new Map(
    [...files]
      .filter(([p]) => p.startsWith(prefix))
      .sort(byPath)
      .map(([p, t]) => [p.slice(prefix.length), t]),
  );
}

/**
 * Reads a corpus written by `writeCorpus`. Throws if any file differs from what the manifest's
 * digest pins (an edited, added or missing file).
 */
export function loadCorpus(dir: string): LoadedCorpus {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  const files = readAll(dir);
  const digest = digestOf(files);
  if (digest !== manifest.digest) {
    throw new Error(
      `loadCorpus: ${dir} does not match its manifest (digest ${digest}, manifest ${manifest.digest})`,
    );
  }
  const read = <T>(path: string): T => {
    const text = files.get(path);
    if (text === undefined) throw new Error(`loadCorpus: ${dir} has no ${path}`);
    return JSON.parse(text) as T;
  };
  const tasks = TASK_IDS.filter((id) => files.has(`tasks/${id}/task.json`)).map((id) => {
    const at = `tasks/${id}`;
    const t = read<{
      id: TaskId;
      title: string;
      specialists: [Specialist, Specialist];
      prompt: string;
    }>(`${at}/task.json`);
    return {
      ...t,
      hidden: overlay(files, `${at}/hidden/`),
      reference: overlay(files, `${at}/reference/`),
      naive: Object.fromEntries(t.specialists.map((s) => [s, overlay(files, `${at}/naive-${s}/`)])),
    } satisfies BenchTask;
  });
  return {
    dir,
    seed: manifest.seed,
    digest,
    registry: read<Registry>("registry.json"),
    questions: read<Question[]>("questions.json"),
    scripts: read<Record<Specialist, string[]>>("scripts.json"),
    tasks,
    kbFiles: Object.fromEntries(
      SPECIALISTS.map((s) => [s, [...files.keys()].filter((p) => p.startsWith(`kb/${s}/`)).sort()]),
    ) as Record<Specialist, string[]>,
  };
}
