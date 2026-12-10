import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { realPath } from "../../../src/isolation/settings";
import type { Usage } from "../core/types";

// Tools over Claude Code session transcripts (JSONL). The line shapes, as in the Phase 2 fixtures:
// a user prompt is a user line whose `message.content` is a string or text blocks; one assistant
// message is split over several lines that share `message.id`, each holding one content block
// (`thinking`, `text`, `tool_use`) and the message's usage; a tool result is a user line holding
// `tool_result` blocks; a compaction is a `system` line with subtype `compact_boundary`. Lines that
// are not JSON objects (a torn last line) are skipped.

type Line = Record<string, unknown>;

/** One tool call: its input, and its result's text and error flag once a result line follows. */
export type ToolCall = {
  id: string;
  input: Record<string, unknown>;
  result: string | null;
  isError: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function lines(path: string): Line[] {
  const out: Line[] = [];
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    if (raw.trim() === "") continue;
    try {
      const line = asRecord(JSON.parse(raw));
      if (line) out.push(line);
    } catch {
      // A torn or foreign line: not part of the conversation.
    }
  }
  return out;
}

/** The content blocks of a line's message; a string content is one text block. */
function blocks(line: Line): Record<string, unknown>[] {
  const content = asRecord(line.message)?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((b): Record<string, unknown>[] => {
    const block = asRecord(b);
    return block ? [block] : [];
  });
}

/** A tool result's text: a string, or its text blocks joined; images become `[image]`. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((item) => {
      const block = asRecord(item);
      if (block?.type === "text" && typeof block.text === "string") return [block.text];
      return block?.type === "image" ? ["[image]"] : [];
    })
    .join("\n");
}

/** Every tool call in the transcript, in order, each once, with its result when one came. */
function allToolCalls(all: Line[]): Array<ToolCall & { name: string }> {
  const calls = new Map<string, ToolCall & { name: string }>();
  for (const line of all) {
    for (const block of blocks(line)) {
      if (line.type === "assistant" && block.type === "tool_use" && typeof block.id === "string") {
        if (calls.has(block.id)) continue;
        calls.set(block.id, {
          id: block.id,
          name: typeof block.name === "string" ? block.name : "",
          input: asRecord(block.input) ?? {},
          result: null,
          isError: false,
        });
      } else if (line.type === "user" && block.type === "tool_result") {
        const call = calls.get(String(block.tool_use_id));
        if (call) {
          call.result = resultText(block.content);
          call.isError = block.is_error === true;
        }
      }
    }
  }
  return [...calls.values()];
}

/** The calls of tool `name`, in order: id, input, result text and whether it was an error. */
export function toolCalls(path: string, name: string): ToolCall[] {
  return allToolCalls(lines(path))
    .filter((call) => call.name === name)
    .map(({ name: _, ...call }) => call);
}

/** The inputs of every call of tool `name`, in order. */
export function toolUses(path: string, name: string): Record<string, unknown>[] {
  return toolCalls(path, name).map((call) => call.input);
}

/**
 * How many model turns (distinct assistant messages) the session took after the last user prompt
 * equal to `prompt` (trimmed); 0 when there is no such prompt.
 */
export function turnsSince(path: string, prompt: string): number {
  const all = lines(path);
  let start = -1;
  for (const [i, line] of all.entries()) {
    if (line.type !== "user") continue;
    const text = blocks(line)
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n");
    if (text.trim() !== "" && text.trim() === prompt.trim()) start = i;
  }
  if (start === -1) return 0;
  const ids = new Set<unknown>();
  for (const [i, line] of all.slice(start + 1).entries()) {
    if (line.type !== "assistant") continue;
    const id = asRecord(line.message)?.id;
    ids.add(typeof id === "string" ? id : `line-${i}`);
  }
  return ids.size;
}

/** How many times the session was compacted: its `compact_boundary` lines. */
export function compactionCount(path: string): number {
  return lines(path).filter((l) => l.type === "system" && l.subtype === "compact_boundary").length;
}

/**
 * The assistant usage of the session, each message counted once: a message split over several
 * lines repeats its usage on each, and the last line's counts are taken. A line with no
 * `message.id` counts on its own.
 */
export function transcriptUsage(path: string): Usage {
  const byMessage = new Map<unknown, Record<string, unknown>>();
  for (const [i, line] of lines(path).entries()) {
    if (line.type !== "assistant") continue;
    const message = asRecord(line.message);
    const usage = asRecord(message?.usage);
    if (!usage) continue;
    byMessage.set(typeof message?.id === "string" ? message.id : `line-${i}`, usage);
  }
  const total: Usage = { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 };
  const n = (u: Record<string, unknown>, key: string) => (typeof u[key] === "number" ? u[key] : 0);
  for (const u of byMessage.values()) {
    total.input += n(u, "input_tokens");
    total.cacheRead += n(u, "cache_read_input_tokens");
    total.cacheCreation += n(u, "cache_creation_input_tokens");
    total.output += n(u, "output_tokens");
  }
  return total;
}

/**
 * Which of `kbFiles` (relative to `cwd`) the session read whole: a file counts when a `Read`
 * call names it, by its path or its real path, with no `offset` and no `limit`, and its result is
 * not an error (a refused or oversized read showed nothing). `ratio` is the share read; 1 when
 * there are no files.
 */
export function kbCoverage(
  path: string,
  cwd: string,
  kbFiles: string[],
): { unread: string[]; ratio: number } {
  const read = new Set<string>();
  for (const call of toolCalls(path, "Read")) {
    const { file_path: file, offset, limit } = call.input;
    if (typeof file !== "string" || call.isError) continue;
    if ((offset !== undefined && offset !== null) || (limit !== undefined && limit !== null)) {
      continue;
    }
    // As spelled, and by real paths: the CLI may record a path the caller spells another way.
    read.add(relative(cwd, resolve(cwd, file)));
    read.add(relative(realPath(cwd), realPath(resolve(cwd, file))));
  }
  const unread = kbFiles.filter((file) => !read.has(file));
  return {
    unread,
    ratio: kbFiles.length === 0 ? 1 : (kbFiles.length - unread.length) / kbFiles.length,
  };
}

type Block = {
  kind: "user" | "assistant" | "tool_use" | "tool_result";
  head: string;
  body: string;
};

/**
 * The session as text, one block per prompt, reply, tool call and tool result, numbered from 1:
 * `### [n] user`, `### [n] assistant`, `### [n] tool_use <name> <input JSON>` (no body) and
 * `### [n] tool_result`. Thinking, meta lines and compaction markers are left out.
 * - `elideReads`: each `Read` result becomes `[read <path>: <n> chars]`.
 * - `from`: start at the first user prompt equal to it (trimmed); throws if there is none.
 * - `to`: stop before the first user prompt after that equal to it; else run to the end.
 */
export function renderTranscript(
  path: string,
  o: { elideReads?: boolean; from?: string; to?: string } = {},
): string {
  const all = lines(path);
  const calls = new Map(allToolCalls(all).map((call) => [call.id, call]));
  const out: Block[] = [];
  for (const line of all) {
    if (line.isMeta === true || (line.type !== "user" && line.type !== "assistant")) continue;
    for (const block of blocks(line)) {
      if (block.type === "text" && typeof block.text === "string") {
        const kind = line.type === "user" ? "user" : "assistant";
        out.push({ kind, head: kind, body: block.text });
      } else if (line.type === "assistant" && block.type === "tool_use") {
        const name = typeof block.name === "string" ? block.name : "";
        out.push({
          kind: "tool_use",
          head: `tool_use ${name} ${JSON.stringify(block.input ?? {})}`,
          body: "",
        });
      } else if (line.type === "user" && block.type === "tool_result") {
        const call = calls.get(String(block.tool_use_id));
        const text = resultText(block.content);
        const elide = o.elideReads && call?.name === "Read";
        const body = elide ? `[read ${String(call.input.file_path)}: ${text.length} chars]` : text;
        out.push({ kind: "tool_result", head: "tool_result", body });
      }
    }
  }
  const isPrompt = (b: Block, text: string) => b.kind === "user" && b.body.trim() === text.trim();
  let start = 0;
  if (o.from !== undefined) {
    const from = o.from;
    start = out.findIndex((b) => isPrompt(b, from));
    if (start === -1) throw new Error(`renderTranscript: no user prompt equal to "${from}"`);
  }
  let end = out.length;
  if (o.to !== undefined) {
    const to = o.to;
    const at = out.findIndex((b, i) => i > start && isPrompt(b, to));
    if (at !== -1) end = at;
  }
  const rendered = out
    .slice(start, end)
    .map((b, i) => `### [${i + 1}] ${b.head}${b.kind === "tool_use" ? "" : `\n${b.body}`}`);
  return rendered.length === 0 ? "" : `${rendered.join("\n\n")}\n`;
}
