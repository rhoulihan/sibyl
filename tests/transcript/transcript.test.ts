import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeTranscript, findTranscript, projectsRoot } from "../../src/transcript/transcript";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/transcripts/${name}`, import.meta.url));

const assistantLine = (usage: Record<string, number>, model = "claude-opus-5-5") =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", model, usage } });

const compactBoundary = (preTokens: number) =>
  JSON.stringify({ type: "system", subtype: "compact_boundary", compactMetadata: { preTokens } });

describe("analyzeTranscript", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sibyl-transcript-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const writeTranscript = (lines: string[]) => {
    const path = join(dir, "t.jsonl");
    writeFileSync(path, `${lines.join("\n")}\n`);
    return path;
  };

  it("sums the last assistant usage, takes the last cwd and skips invalid lines", () => {
    expect(analyzeTranscript(fixture("plain.jsonl"))).toEqual({
      contextTokens: 193324,
      compacted: false,
      preCompactionTokens: null,
      cwd: "/repo/a",
    });
  });

  it("flags a compacted transcript and records its pre-compaction size", () => {
    expect(analyzeTranscript(fixture("compacted.jsonl"))).toEqual({
      contextTokens: 193324,
      compacted: true,
      preCompactionTokens: 212541,
      cwd: "/repo/a",
    });
  });

  it("keeps the largest pre-compaction size when the session compacted more than once", () => {
    const path = writeTranscript([compactBoundary(240000), compactBoundary(150000)]);
    expect(analyzeTranscript(path).preCompactionTokens).toBe(240000);
  });

  it("keeps the last cwd that is not null", () => {
    const path = writeTranscript([
      JSON.stringify({ type: "user", cwd: "/repo/a" }),
      JSON.stringify({ type: "system", cwd: null }),
    ]);
    expect(analyzeTranscript(path).cwd).toBe("/repo/a");
  });

  it("ignores synthetic assistant lines, which carry zero usage", () => {
    const path = writeTranscript([
      assistantLine({ input_tokens: 10, cache_read_input_tokens: 5000, output_tokens: 90 }),
      assistantLine(
        {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 0,
        },
        "<synthetic>",
      ),
    ]);
    expect(analyzeTranscript(path).contextTokens).toBe(5100);
  });

  it("reports an empty transcript as zero tokens with no cwd", () => {
    expect(analyzeTranscript(writeTranscript([]))).toEqual({
      contextTokens: 0,
      compacted: false,
      preCompactionTokens: null,
      cwd: null,
    });
  });
});

describe("findTranscript", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sibyl-projects-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds <root>/<project>/<sessionId>.jsonl", () => {
    mkdirSync(join(root, "-x"));
    mkdirSync(join(root, "-y"));
    const path = join(root, "-x", "sess-1.jsonl");
    writeFileSync(path, "");
    expect(findTranscript("sess-1", root)).toBe(path);
  });

  it("returns undefined for an unknown session id", () => {
    mkdirSync(join(root, "-x"));
    writeFileSync(join(root, "-x", "sess-1.jsonl"), "");
    expect(findTranscript("sess-2", root)).toBeUndefined();
  });

  it("returns undefined when the projects root does not exist", () => {
    expect(findTranscript("sess-1", join(root, "missing"))).toBeUndefined();
  });

  it("returns undefined for an id that is not a plain session id", () => {
    mkdirSync(join(root, "-x"));
    writeFileSync(join(root, "-x", "sess-1.jsonl"), "");
    writeFileSync(join(root, "secret.jsonl"), "");
    expect(findTranscript("../secret", root)).toBeUndefined();
    expect(findTranscript("", root)).toBeUndefined();
  });
});

describe("projectsRoot", () => {
  it("defaults to ~/.claude/projects", () => {
    expect(projectsRoot({})).toBe(join(homedir(), ".claude", "projects"));
  });

  it("follows CLAUDE_CONFIG_DIR when it is set", () => {
    expect(projectsRoot({ CLAUDE_CONFIG_DIR: "/cfg" })).toBe(join("/cfg", "projects"));
  });
});
