import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { corpusDigest, generate } from "./src/generate";
import { type CostWeights, DEFAULT_COST_WEIGHTS } from "./src/harness/meter";
import { checkRunId, type RunLayout, runLayout } from "./src/run/layout";
import { readManifest } from "./src/run/manifest";
import { scopeFor } from "./src/run/scope";
import { headline, writeReport } from "./src/score/report";

/**
 * The offline report CLI. It runs no `claude` child and writes only to the run's private results
 * dir (`report.md`, `report.json`, `per-arm/`).
 *
 *   npx tsx bench/report.ts --run-id <id> [--cost-weights <file.json>]
 *
 * `--cost-weights` names a JSON object whose numeric fields replace the run's weights (a config
 * value: the manifest records the run's). Prints the verdict line. Exit codes: 0 written, 1 error,
 * 2 usage.
 */

const USAGE = "usage: npx tsx bench/report.ts --run-id <id> [--cost-weights <file.json>]";

type Io = {
  /** The run's layout; default `runLayout(runId)` (the real results dir). */
  layout?: RunLayout;
  /** The run's corpus; default generated from the manifest's seed. */
  corpus?: ReturnType<typeof generate>;
  out?: (line: string) => void;
  err?: (line: string) => void;
};

const NUMERIC: Array<keyof CostWeights> = [
  "input",
  "cacheWrite5m",
  "cacheWrite1h",
  "cacheWriteUnsplit",
  "cacheRead",
  "output",
  "inputUsdPerMTok",
];

/** `base` with the fields of the JSON object in `path`; throws on a field that is not a number. */
function weightsFrom(path: string, base: CostWeights): CostWeights {
  const o = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const out: CostWeights = { ...base, source: `${base.source}; overridden by ${path}` };
  for (const [k, v] of Object.entries(o)) {
    if (k === "source" && typeof v === "string") out.source = v;
    else if (NUMERIC.includes(k as keyof CostWeights) && typeof v === "number" && v >= 0) {
      (out as Record<string, unknown>)[k] = v;
    } else throw new Error(`--cost-weights: ${k} must be a non-negative number`);
  }
  return out;
}

/** Runs the CLI on `argv`; returns the exit code. */
export function runReportCli(argv: string[], io: Io = {}): number {
  const out = io.out ?? ((line: string) => console.log(line));
  const err = io.err ?? ((line: string) => console.error(line));
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!["--run-id", "--cost-weights"].includes(flag) || value === undefined || args.has(flag)) {
      err(USAGE);
      return 2;
    }
    args.set(flag, value);
  }
  const runId = args.get("--run-id");
  if (!runId) {
    err(USAGE);
    return 2;
  }
  try {
    checkRunId(runId);
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    return 2;
  }
  try {
    const l = io.layout ?? runLayout(runId);
    const manifest = readManifest(l.files.manifest);
    if (!manifest) throw new Error(`no manifest at ${l.files.manifest}: run bench:live first`);
    const corpus = io.corpus ?? generate(manifest.seed);
    const digest = corpusDigest(corpus);
    if (digest !== manifest.corpusDigest) {
      throw new Error(
        `the corpus for seed ${manifest.seed} is ${digest}, not the run's ${manifest.corpusDigest}: the generator changed since the run`,
      );
    }
    const base = manifest.costWeights ?? DEFAULT_COST_WEIGHTS;
    const file = args.get("--cost-weights");
    const weights = file ? weightsFrom(file, base) : base;
    const v = writeReport(l, {
      scope: scopeFor(manifest.mode, corpus),
      fullScope: scopeFor("full", corpus),
      weights,
    });
    out(headline(manifest.mode, v.label));
    return 0;
  } catch (error) {
    err(`sibyl-bench report: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

// Only as a script: importing this module (as the tests do) runs nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runReportCli(process.argv.slice(2));
}
