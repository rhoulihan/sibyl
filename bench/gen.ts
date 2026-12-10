import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { corpusDigest, DEFAULT_SEED, generate, kbTokens, writeCorpus } from "./src/generate";

/**
 * The offline corpus CLI. It runs no `claude` child and touches nothing outside `--out` and the
 * lock file.
 *
 *   npx tsx bench/gen.ts --out <dir> [--seed S]   write the corpus for S (default quillmark-1)
 *   npx tsx bench/gen.ts --check-lock             exit 1 if the default corpus's digest moved
 *   npx tsx bench/gen.ts --update-lock            pin the default corpus's digest
 */

export const LOCK_PATH = join(dirname(fileURLToPath(import.meta.url)), "corpus.lock.json");

const USAGE = [
  "usage: npx tsx bench/gen.ts --out <dir> [--seed S]",
  "       npx tsx bench/gen.ts --check-lock",
  "       npx tsx bench/gen.ts --update-lock",
].join("\n");

type Io = { lockPath?: string; out?: (line: string) => void; err?: (line: string) => void };

/** Runs the CLI on `argv`; returns the exit code (0 done, 1 lock mismatch, 2 usage). */
export function runGen(argv: string[], io: Io = {}): number {
  const out = io.out ?? ((line: string) => console.log(line));
  const err = io.err ?? ((line: string) => console.error(line));
  const lockPath = io.lockPath ?? LOCK_PATH;

  if (argv.length === 1 && argv[0] === "--check-lock") {
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { seed: string; digest: string };
    const digest = corpusDigest(generate(lock.seed));
    if (digest !== lock.digest) {
      err(
        `corpus digest ${digest} for seed ${lock.seed} differs from the lock's ${lock.digest}; if the generator change is intended, run npm run bench:gen -- --update-lock`,
      );
      return 1;
    }
    out(`corpus lock ok: seed ${lock.seed}, digest ${digest}`);
    return 0;
  }
  if (argv.length === 1 && argv[0] === "--update-lock") {
    const c = generate(DEFAULT_SEED);
    const lock = { seed: DEFAULT_SEED, digest: corpusDigest(c), kbTokens: kbTokens(c) };
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    out(`corpus lock updated: seed ${lock.seed}, digest ${lock.digest}`);
    return 0;
  }
  const at = argv.indexOf("--out");
  const seedAt = argv.indexOf("--seed");
  const dir = at >= 0 ? argv[at + 1] : undefined;
  const seed = seedAt >= 0 ? argv[seedAt + 1] : DEFAULT_SEED;
  const used = (at >= 0 ? 2 : 0) + (seedAt >= 0 ? 2 : 0);
  if (!dir || dir.startsWith("--") || !seed || seed.startsWith("--") || used !== argv.length) {
    err(USAGE);
    return 2;
  }
  const c = generate(seed);
  writeCorpus(c, dir);
  out(`wrote corpus: seed ${seed}, digest ${corpusDigest(c)}, to ${dir}`);
  return 0;
}

// Only as a script: importing this module (as the tests do) runs nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runGen(process.argv.slice(2));
}
