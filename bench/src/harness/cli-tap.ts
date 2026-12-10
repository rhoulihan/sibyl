import type { ChildProcess } from "node:child_process";
import type { SpawnFn } from "../../../src/runtime/claude-cli";

// What the CLI printed, beyond what `ClaudeCliRuntime` keeps (no `src/` change): the cache-write
// split by TTL (G6 cost ruling), the CLI's own cost figure, and how a call ended (exit code,
// `is_error`, `subtype`: the preflight records a `--max-turns` stop with them).

/** How one `claude` child ended: its exit, and its `--output-format json` result if it parsed. */
export type CliExit = {
  code: number | null;
  signal: string | null;
  json: Record<string, unknown> | undefined;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Exits kept by session id until taken; more than this means nobody takes them. */
const KEEP = 64;

/**
 * Watches the children a spawn function starts: `wrap` returns a spawn function that reads each
 * child's stdout beside the runtime (it never consumes or changes it) and, when the child closes,
 * keeps its exit by the result's `session_id`. Its close listener is added before the runtime's,
 * so the exit is kept before the runtime's call resolves.
 */
export class CliTap {
  private readonly bySession = new Map<string, CliExit>();

  wrap(inner: SpawnFn): SpawnFn {
    return (command, args, options) => {
      const child = inner(command, args, options);
      this.watch(child);
      return child;
    };
  }

  /**
   * The exit of the call that reported `sessionId`, taken once; undefined for a call that cannot
   * be attributed (a judge reports no session id): its writes then get the unsplit weight (M7).
   */
  take(sessionId: string): CliExit | undefined {
    if (!sessionId) return undefined;
    const exit = this.bySession.get(sessionId);
    this.bySession.delete(sessionId);
    return exit;
  }

  private watch(child: ChildProcess): void {
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      let json: Record<string, unknown> | undefined;
      try {
        json = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        json = undefined;
      }
      const exit: CliExit = { code, signal, json };
      const id = json?.session_id;
      if (typeof id === "string" && id !== "") {
        this.bySession.set(id, exit);
        if (this.bySession.size > KEEP) {
          const oldest = this.bySession.keys().next().value;
          if (oldest !== undefined) this.bySession.delete(oldest);
        }
      }
    });
  }
}

/**
 * The cache writes of a CLI result split by TTL (`usage.cache_creation.ephemeral_5m_input_tokens`
 * and `ephemeral_1h_input_tokens`), or undefined when the result has neither.
 */
export function cacheWriteSplit(
  json: Record<string, unknown> | undefined,
): { cacheCreation5m: number; cacheCreation1h: number } | undefined {
  const split = asRecord(asRecord(json?.usage)?.cache_creation);
  const m5 = split?.ephemeral_5m_input_tokens;
  const h1 = split?.ephemeral_1h_input_tokens;
  if (typeof m5 !== "number" && typeof h1 !== "number") return undefined;
  return {
    cacheCreation5m: typeof m5 === "number" ? m5 : 0,
    cacheCreation1h: typeof h1 === "number" ? h1 : 0,
  };
}

/** The CLI's own cost figure for the call (`total_cost_usd`), if it gave one. */
export function cliCostUsd(json: Record<string, unknown> | undefined): number | undefined {
  const cost = json?.total_cost_usd;
  return typeof cost === "number" ? cost : undefined;
}
