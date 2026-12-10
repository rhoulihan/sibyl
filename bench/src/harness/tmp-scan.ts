import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { realPath } from "../../../src/isolation/settings";

// The preflight's scan of the temp dirs (ruling F1c): a copy of the answer key there (a corpus a
// tool wrote, a task output that printed it, a grading copy with the hidden tests) is readable by
// every arm, whose deny lists name only what this run made. Found anywhere outside the run root,
// it stops the run before any child.

/** What marks a copy of the answer key. */
export type KeyMarkers = {
  /** Entry names: the registry and the questions. */
  names: string[];
  /** Path ends: the hidden tests, as a grading copy holds them (`test/hidden/<file>`). */
  pathEnds: string[];
  /** Sets of text: a file holding every string of one set is a copy. */
  contents: string[][];
};

/**
 * The answer key's markers, for a corpus whose hidden tests are `hiddenPaths` (fixture-relative).
 * The content markers are JSON keys only the key's files write, built here from bare names, so
 * that no source file of the bench (a cache of it, a diff of it) ever holds a whole set.
 */
export function answerKeyMarkers(hiddenPaths: string[]): KeyMarkers {
  const key = (name: string) => `"${name}":`;
  return {
    names: ["registry.json", "questions.json"],
    pathEnds: [...new Set(hiddenPaths)].map((path) => `/${path}`),
    contents: [["facts", "distractors", "needles"].map(key), ["factIds", "expected"].map(key)],
  };
}

export type ScanOptions = {
  /** Trees passed over: the run root. */
  skip: string[];
  markers: KeyMarkers;
  /** How deep below each root entries are looked at (a root's own entries are depth 1). */
  maxDepth?: number;
  /** Files larger than this are checked by name and path only. */
  maxBytes?: number;
  /** The scan stops after this many entries, and says so (`truncated`). */
  maxEntries?: number;
};

export type ScanResult = { found: string[]; files: number; entries: number; truncated: boolean };

export const SCAN_MAX_DEPTH = 10;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 1_000_000;

/** A regular file's bytes, opened without following a link; undefined if it is anything else. */
function readRegular(path: string, maxBytes: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const buf = Buffer.alloc(st.size);
    let at = 0;
    while (at < buf.length) {
      const n = readSync(fd, buf, at, buf.length - at, at);
      if (n === 0) break;
      at += n;
    }
    return buf.subarray(0, at);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Every entry under `roots` (to `maxDepth`, links never followed: `lstat`, and files opened with
 * `O_NOFOLLOW`) that is a copy of the answer key by `markers`: a name, a path end, or a regular
 * file holding a whole content set. `skip` trees are passed over; so are dirs this process cannot
 * read (no arm of the same user can either) and roots that are missing.
 */
export function scanForAnswerKeys(roots: string[], o: ScanOptions): ScanResult {
  const maxDepth = o.maxDepth ?? SCAN_MAX_DEPTH;
  const maxBytes = o.maxBytes ?? MAX_BYTES;
  const maxEntries = o.maxEntries ?? MAX_ENTRIES;
  const skip = new Set(o.skip.flatMap((dir) => [resolve(dir), realPath(dir)]));
  const sets = o.markers.contents.map((set) => set.map((m) => Buffer.from(m)));
  const result: ScanResult = { found: [], files: 0, entries: 0, truncated: false };
  const stack = roots.map((root) => ({ dir: resolve(root), depth: 0 }));
  while (stack.length > 0) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    if (skip.has(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      result.entries += 1;
      if (result.entries > maxEntries) {
        result.truncated = true;
        return result;
      }
      const path = join(dir, name);
      if (skip.has(path)) continue;
      if (o.markers.names.includes(name) || o.markers.pathEnds.some((end) => path.endsWith(end))) {
        result.found.push(path);
        continue;
      }
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth + 1 < maxDepth) stack.push({ dir: path, depth: depth + 1 });
      } else if (st.isFile()) {
        result.files += 1;
        const bytes = st.size <= maxBytes ? readRegular(path, maxBytes) : undefined;
        if (bytes && sets.some((set) => set.every((m) => bytes.includes(m)))) {
          result.found.push(path);
        }
      }
    }
  }
  return result;
}
