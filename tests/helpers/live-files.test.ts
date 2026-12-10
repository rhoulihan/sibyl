import {
  type Dirent,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Regression guard for the 2026-12-09 incident (tasks/lessons.md, S1 C18): a `claude` child run
 * against the real home left zero-byte dotfiles there. A source-text scan, no live call:
 *
 * - Scanned: every `tests/**\/*.live.test.ts`, every `scripts/**\/*.ts` and every `bench/**\/*.ts`.
 * - A file launches `claude` when, outside comments, it constructs or extends
 *   `ClaudeCliRuntime`, names `claudeBin`, or passes a literal `"claude"` to `spawn`,
 *   `spawnSync`, `exec`, `execSync`, `execFile` or `execFileSync`.
 * - Such a file must, outside comments, use `liveSpawn` or call `seedEnv()` (each refuses a child
 *   env that points at the real home), and call `useLiveHome()`, `startLiveSession()` or
 *   `assertLiveEnv()` (the throwaway home and the guard around the run).
 *
 * It checks that the harness is used, not that it is used on every path; the harness's own
 * tests (live-home, live-guard) check what it does.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const LAUNCHES = [
  /\bnew\s+ClaudeCliRuntime\b/,
  /\bextends\s+ClaudeCliRuntime\b/,
  /\bclaudeBin\b/,
  /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\(\s*["'`]claude["'`\s]/,
];
const SAFE_SPAWN = /\bliveSpawn\b|\bseedEnv\s*\(/;
const LIVE_HOME = /\b(?:useLiveHome|startLiveSession|assertLiveEnv)\s*\(/;

/** `source` without block comments and whole-line `//` comments, so a mention never counts. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** Why a file that launches `claude` is not on the live harness; null when it is, or launches none. */
function violation(source: string): string | null {
  const text = code(source);
  if (!LAUNCHES.some((pattern) => pattern.test(text))) return null;
  const missing = [
    ...(SAFE_SPAWN.test(text) ? [] : ["liveSpawn or seedEnv()"]),
    ...(LIVE_HOME.test(text) ? [] : ["useLiveHome(), startLiveSession() or assertLiveEnv()"]),
  ];
  return missing.length > 0 ? `launches claude without ${missing.join(" and ")}` : null;
}

/** The files the guard scans, relative to `root` (default: this repo). A missing dir has none. */
function scanned(root = ROOT): string[] {
  const under = (dir: string, keep: (name: string) => boolean) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, dir), { recursive: true, withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isFile() && keep(entry.name))
      .map((entry) => relative(root, join(entry.parentPath, entry.name)))
      .filter((path) => !path.split("/").includes("node_modules"));
  };
  return [
    ...under("tests", (name) => name.endsWith(".live.test.ts")),
    ...under("scripts", (name) => name.endsWith(".ts")),
    ...under("bench", (name) => name.endsWith(".ts")),
  ].sort();
}

describe("every live test and script runs claude on the live harness", () => {
  const files = scanned();
  const launching = files.filter((file) => {
    const text = code(readFileSync(join(ROOT, file), "utf8"));
    return LAUNCHES.some((pattern) => pattern.test(text));
  });

  it("scans the bench sources", () => {
    expect(files).toEqual(expect.arrayContaining(["bench/gen.ts", "bench/src/generate.ts"]));
  });

  it("reports a bench source that launches claude without the harness", () => {
    const root = mkdtempSync(join(tmpdir(), "sibyl-scan-"));
    try {
      mkdirSync(join(root, "bench/src/steps"), { recursive: true });
      const source = [
        'import { ClaudeCliRuntime } from "../../../src/runtime/claude-cli";',
        "export const rt = new ClaudeCliRuntime(config);",
      ].join("\n");
      writeFileSync(join(root, "bench/src/steps/x.ts"), source);
      writeFileSync(join(root, "bench/notes.md"), "new ClaudeCliRuntime(config)");
      expect(scanned(root)).toEqual(["bench/src/steps/x.ts"]);
      expect(violation(readFileSync(join(root, "bench/src/steps/x.ts"), "utf8"))).toMatch(
        /^launches claude without liveSpawn/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the live files that launch claude", () => {
    // Not an allowlist: a sanity check that the scan sees the files it guards.
    expect(launching).toEqual(
      expect.arrayContaining([
        "bench/run-live.ts",
        "bench/src/harness/mcp-server.ts",
        "bench/src/harness/runtimes.ts",
        "scripts/e2e-live.ts",
        "scripts/e2e/sandbox-probe.ts",
        "tests/broker/broker.live.test.ts",
        "tests/runtime/claude-cli.live.test.ts",
        "tests/runtime/isolation.live.test.ts",
        "tests/verify/judge.live.test.ts",
      ]),
    );
  });

  it.each(files)("%s", (file) => {
    expect(violation(readFileSync(join(ROOT, file), "utf8"))).toBeNull();
  });

  describe("the check itself", () => {
    it("flags a runtime or a raw claude spawn with no harness", () => {
      for (const source of [
        "const runtime = new ClaudeCliRuntime(config);",
        "class R extends ClaudeCliRuntime {}",
        'execFileSync(config.claudeBin, ["-p"]);',
        "spawn('claude', ['-p']);",
        'spawnSync("claude -p", { shell: true });',
      ]) {
        expect(violation(source), source).toMatch(/^launches claude without liveSpawn/);
      }
    });

    it("needs both halves: a safe spawn and a live home", () => {
      expect(violation("new ClaudeCliRuntime(config, liveSpawn);")).toBe(
        "launches claude without useLiveHome(), startLiveSession() or assertLiveEnv()",
      );
      expect(violation("useLiveHome(); new ClaudeCliRuntime(config);")).toBe(
        "launches claude without liveSpawn or seedEnv()",
      );
      expect(violation("useLiveHome(); new ClaudeCliRuntime(config, liveSpawn);")).toBeNull();
      expect(
        violation("startLiveSession(); execFileSync(c.claudeBin, a, { env: seedEnv() });"),
      ).toBeNull();
    });

    it("ignores mentions in comments, and files that launch nothing", () => {
      const commented = [
        "/** Uses liveSpawn and useLiveHome(), see live-home.ts. */",
        "// startLiveSession() and seedEnv() go here",
        "const runtime = new ClaudeCliRuntime(config);",
      ].join("\n");
      expect(violation(commented)).toMatch(/^launches claude without liveSpawn/);
      expect(violation("// new ClaudeCliRuntime(config)\nexport const x = 1;")).toBeNull();
      expect(violation('const name = "claude";')).toBeNull();
    });
  });
});
