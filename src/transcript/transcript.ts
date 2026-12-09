import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isPlainId } from "../core/paths";

export interface TranscriptAnalysis {
  /** The context size at the last turn: the last assistant line's input, cache and output tokens. */
  contextTokens: number;
  /** True when the session was compacted at least once. */
  compacted: boolean;
  /** The largest context size recorded before a compaction, or null if never compacted. */
  preCompactionTokens: number | null;
  /** The session's last working directory, or null if no line records one. */
  cwd: string | null;
}

/** Claude Code's transcript root: `<CLAUDE_CONFIG_DIR or ~/.claude>/projects`. */
export function projectsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
}

/** The first `<root>/<project>/<sessionId>.jsonl` that exists, or undefined (also for an id that is not plain). */
export function findTranscript(sessionId: string, root = projectsRoot()): string | undefined {
  if (!isPlainId(sessionId)) return undefined;
  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    return undefined;
  }
  return projects
    .map((project) => join(root, project, `${sessionId}.jsonl`))
    .find((path) => existsSync(path));
}

/** Reads a session transcript; lines that are not JSON objects are skipped. */
export function analyzeTranscript(path: string): TranscriptAnalysis {
  const analysis: TranscriptAnalysis = {
    contextTokens: 0,
    compacted: false,
    preCompactionTokens: null,
    cwd: null,
  };
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const entry = parseLine(line);
    if (!entry) continue;
    if (typeof entry.cwd === "string") analysis.cwd = entry.cwd;
    const usage = realUsage(entry);
    if (usage) analysis.contextTokens = contextSize(usage);
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      analysis.compacted = true;
      const preTokens = asRecord(entry.compactMetadata)?.preTokens;
      if (typeof preTokens === "number") {
        analysis.preCompactionTokens = Math.max(analysis.preCompactionTokens ?? 0, preTokens);
      }
    }
  }
  return analysis;
}

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The usage of an assistant line from a real model call. Claude Code also writes `<synthetic>`
 * assistant lines (API errors, interruptions) whose usage is all zeros; they say nothing about
 * the context size, so they are skipped.
 */
function realUsage(entry: Record<string, unknown>): Record<string, unknown> | undefined {
  if (entry.type !== "assistant") return undefined;
  const message = asRecord(entry.message);
  if (!message || message.model === "<synthetic>") return undefined;
  return asRecord(message.usage);
}

function contextSize(usage: Record<string, unknown>): number {
  const tokens = (key: string) => (typeof usage[key] === "number" ? usage[key] : 0);
  return (
    tokens("input_tokens") +
    tokens("cache_creation_input_tokens") +
    tokens("cache_read_input_tokens") +
    tokens("output_tokens")
  );
}
