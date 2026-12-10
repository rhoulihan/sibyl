import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  compactionCount,
  kbCoverage,
  renderTranscript,
  toolCalls,
  toolUses,
  transcriptUsage,
} from "../../bench/src/run/transcripts";

// Hand-written lines in Claude Code's transcript shapes: a user prompt is a string (or text
// blocks), one assistant message is split over several lines sharing `message.id`, and a tool
// result is a user line holding only `tool_result` blocks.
const user = (text: string, extra: object = {}) => ({
  type: "user",
  message: { role: "user", content: text },
  ...extra,
});
const assistant = (id: string, content: object[], usage?: object, model = "claude-opus-5-5") => ({
  type: "assistant",
  message: { id, role: "assistant", model, content, ...(usage ? { usage } : {}) },
});
const text = (t: string) => ({ type: "text", text: t });
const use = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: unknown, isError = false) => ({
  type: "user",
  message: {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) },
    ],
  },
});
const usage = (input: number, cc: number, cr: number, output: number) => ({
  input_tokens: input,
  cache_creation_input_tokens: cc,
  cache_read_input_tokens: cr,
  output_tokens: output,
});
const boundary = { type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 9 } };

const KB_A = "a".repeat(1200);

/** Rendered blocks as `renderTranscript` joins them. */
const blocksText = (blocks: string[]) => `${blocks.join("\n\n")}\n`;

let dir: string;
const write = (name: string, lines: object[]) => {
  const path = join(dir, name);
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{"type":"user","torn`);
  return path;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "bench-transcripts-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("transcript tools", () => {
  it("transcriptUsage counts each message.id once", () => {
    const path = write("usage.jsonl", [
      user("Hi"),
      // One message over three lines: its usage is repeated, and the last line's counts.
      assistant("m1", [{ type: "thinking", thinking: "…" }], usage(3, 100, 1000, 10)),
      assistant("m1", [text("Reading.")], usage(3, 100, 1000, 40)),
      assistant("m1", [use("t1", "Read", { file_path: "/ws/a.md" })], usage(3, 100, 1000, 50)),
      result("t1", "x"),
      assistant("m2", [text("Done.")], usage(2, 0, 1100, 20)),
      // A synthetic line (an API error) carries zeros; a line with no usage adds nothing.
      assistant("m3", [text("API Error")], usage(0, 0, 0, 0), "<synthetic>"),
      assistant("m4", [text("no usage")]),
    ]);
    expect(transcriptUsage(path)).toEqual({
      input: 5,
      cacheCreation: 100,
      cacheRead: 2100,
      output: 70,
    });
  });

  it("kbCoverage: a Read with offset or limit does not count", () => {
    const cwd = "/ws/specialists/performance";
    const kb = (f: string) => `${cwd}/kb/performance/${f}`;
    const path = write("coverage.jsonl", [
      user("Read the KB."),
      assistant("m1", [
        use("r1", "Read", { file_path: kb("a.md") }),
        use("r2", "Read", { file_path: kb("b.md"), offset: 10 }),
        use("r3", "Read", { file_path: kb("c.md"), limit: 50 }),
        use("r4", "Read", { file_path: kb("d.md") }),
        use("r5", "Read", { file_path: kb("e.md") }),
        use("g1", "Grep", { pattern: "x", path: kb("f.md") }),
      ]),
      result("r1", KB_A),
      result("r2", "part"),
      result("r3", "part"),
      // A Read that failed read nothing.
      result("r4", "File content exceeds maximum allowed tokens", true),
      result("r5", [{ type: "text", text: "e" }]),
    ]);
    const files = ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"].map(
      (f) => `kb/performance/${f}`,
    );
    const coverage = kbCoverage(path, cwd, files);
    expect(coverage.unread).toEqual(
      ["b.md", "c.md", "d.md", "f.md"].map((f) => `kb/performance/${f}`),
    );
    expect(coverage.ratio).toBeCloseTo(2 / 6);
    expect(kbCoverage(path, cwd, [])).toEqual({ unread: [], ratio: 1 });
  });

  it("kbCoverage matches a Read by real path when the cwd is spelled through a link", () => {
    const real = join(dir, "real-ws");
    mkdirSync(join(real, "kb/performance"), { recursive: true });
    writeFileSync(join(real, "kb/performance/a.md"), "a");
    symlinkSync(real, join(dir, "link-ws"));
    // The CLI recorded the real path; the caller knows the workspace by its link.
    const path = write("linked.jsonl", [
      assistant("m1", [use("r1", "Read", { file_path: join(real, "kb/performance/a.md") })]),
      result("r1", "a"),
    ]);
    expect(kbCoverage(path, join(dir, "link-ws"), ["kb/performance/a.md"]).ratio).toBe(1);
  });

  it("compactionCount counts compact_boundary lines; toolUses returns the inputs in order", () => {
    const path = write("tools.jsonl", [
      user("Go."),
      assistant("m1", [use("b1", "Bash", { command: "node --version" })]),
      result("b1", "v22.18.0"),
      boundary,
      assistant("m2", [use("o1", "mcp__sibyl__open", { window: "performance-specialist" })]),
      result("o1", '{"handle":"h1"}'),
      boundary,
      assistant("m3", [
        use("b2", "Bash", { command: "bash bench/query.sh --strategy partial" }),
        use("o2", "mcp__sibyl__open", { window: "data-specialist" }),
      ]),
      result("b2", "exit 1", true),
    ]);
    expect(compactionCount(path)).toBe(2);
    expect(compactionCount(write("none.jsonl", [user("x")]))).toBe(0);
    expect(toolUses(path, "Bash")).toEqual([
      { command: "node --version" },
      { command: "bash bench/query.sh --strategy partial" },
    ]);
    expect(toolUses(path, "mcp__sibyl__open").map((i) => i.window)).toEqual([
      "performance-specialist",
      "data-specialist",
    ]);
    expect(toolUses(path, "Write")).toEqual([]);
    expect(toolCalls(path, "Bash")).toEqual([
      { id: "b1", input: { command: "node --version" }, result: "v22.18.0", isError: false },
      {
        id: "b2",
        input: { command: "bash bench/query.sh --strategy partial" },
        result: "exit 1",
        isError: true,
      },
    ]);
  });

  it("renderTranscript elides Read results and cuts a segment between two prompts", () => {
    const path = write("render.jsonl", [
      user("Caveat: meta", { isMeta: true }),
      user("Open performance."),
      assistant("m1", [{ type: "thinking", thinking: "hidden" }, text("Reading the ADR.")]),
      assistant("m1", [use("r1", "Read", { file_path: "/ws/kb/a.md" })]),
      result("r1", KB_A),
      assistant("m2", [text("ADR-1 says 40 ms.")]),
      user("Open reliability."),
      assistant("m3", [use("b1", "Bash", { command: "ls" })]),
      result("b1", [{ type: "text", text: "a.md" }]),
      boundary,
      user("Open data."),
      assistant("m4", [text("Data.")]),
    ]);
    const full = renderTranscript(path);
    expect(full).toBe(
      blocksText([
        "### [1] user\nOpen performance.",
        "### [2] assistant\nReading the ADR.",
        '### [3] tool_use Read {"file_path":"/ws/kb/a.md"}',
        `### [4] tool_result\n${KB_A}`,
        "### [5] assistant\nADR-1 says 40 ms.",
        "### [6] user\nOpen reliability.",
        '### [7] tool_use Bash {"command":"ls"}',
        "### [8] tool_result\na.md",
        "### [9] user\nOpen data.",
        "### [10] assistant\nData.",
      ]),
    );
    expect(renderTranscript(path, { elideReads: true })).toContain(
      "### [4] tool_result\n[read /ws/kb/a.md: 1200 chars]",
    );
    expect(renderTranscript(path, { elideReads: true })).not.toContain("aaaa");
    const segment = renderTranscript(path, { from: "Open reliability.", to: "Open data." });
    expect(segment).toBe(
      blocksText([
        "### [1] user\nOpen reliability.",
        '### [2] tool_use Bash {"command":"ls"}',
        "### [3] tool_result\na.md",
      ]),
    );
    expect(renderTranscript(path, { from: "Open data." })).toBe(
      "### [1] user\nOpen data.\n\n### [2] assistant\nData.\n",
    );
    expect(() => renderTranscript(path, { from: "Open integrations." })).toThrow(
      /no user prompt equal to "Open integrations\."/,
    );
  });
});
