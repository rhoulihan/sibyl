import { readFileSync, writeFileSync } from "node:fs";
import type { SpawnFn } from "../../../src/runtime/claude-cli";
import { liveSpawn } from "../../../tests/helpers/live-home";

/** The env keys a bench child may lose: the incarnation marker and the compaction switch. */
const DROP_KEYS = ["SIBYL_INCARNATION", "DISABLE_COMPACT"] as const;

/** The env keys a bench child may gain. Billing and scrub keys are never among them. */
const SET_KEYS = [
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "SIBYL_HOME",
  "MCP_TOOL_TIMEOUT",
  "SIBYL_BENCH_METER_LOG",
  "SIBYL_BENCH_METER_TAG",
] as const;

/** Flags that would move billing off the subscription or drop every permission check. */
const REFUSED_FLAGS = [
  "--bare",
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
];

export type BenchSpawnOptions = {
  /** Patched into the run's generated settings file (`--settings`). */
  settings?: { autoCompactEnabled?: true; allow?: string[] };
  dropEnv?: Array<(typeof DROP_KEYS)[number]>;
  setEnv?: Partial<Record<(typeof SET_KEYS)[number], string>>;
  /** Appended as `--mcp-config <path>`; the runtime's `--strict-mcp-config` keeps only it. */
  mcpConfig?: string;
};

/** The value of `--settings` in `args`, as `--settings <path>` or `--settings=<path>`. */
function settingsPath(args: readonly string[]): string | undefined {
  for (const [i, arg] of args.entries()) {
    if (arg === "--settings") return args[i + 1];
    if (arg.startsWith("--settings=")) return arg.slice("--settings=".length);
  }
  return undefined;
}

/**
 * A spawn function for bench-only child behaviour on top of `ClaudeCliRuntime`, which it leaves
 * unchanged (ruling: no `src/` changes): before calling `inner` (by default `liveSpawn`, which
 * refuses any env that points at the real home), it
 * - patches the run's generated settings file: `autoCompactEnabled`, extra allow rules;
 * - drops and sets env keys from typed allowlists;
 * - appends `--mcp-config`.
 *
 * Throws when built with an env key outside the allowlists, and on a call whose args hold
 * `--bare` or a permission-skipping flag, or that has no `--settings` file to patch when a patch
 * is asked for (it would otherwise silently do nothing).
 */
export function benchSpawn(o: BenchSpawnOptions, inner: SpawnFn = liveSpawn): SpawnFn {
  for (const key of o.dropEnv ?? []) {
    if (!(DROP_KEYS as readonly string[]).includes(key)) {
      throw new Error(`benchSpawn: env key ${key} is not allowed`);
    }
  }
  for (const [key, value] of Object.entries(o.setEnv ?? {})) {
    if (!(SET_KEYS as readonly string[]).includes(key)) {
      throw new Error(`benchSpawn: env key ${key} is not allowed`);
    }
    if (typeof value !== "string") throw new Error(`benchSpawn: env ${key} is not a string`);
  }
  return (command, args, options) => {
    for (const arg of args) {
      const name = arg.split("=")[0];
      if (REFUSED_FLAGS.includes(name)) throw new Error(`benchSpawn: refusing ${name}`);
    }
    if (o.settings) {
      const path = settingsPath(args);
      if (!path) throw new Error("benchSpawn: no --settings file to patch");
      const settings = JSON.parse(readFileSync(path, "utf8"));
      if (o.settings.autoCompactEnabled) settings.autoCompactEnabled = true;
      if (o.settings.allow) {
        settings.permissions ??= {};
        const allow: string[] = settings.permissions.allow ?? [];
        settings.permissions.allow = [...new Set([...allow, ...o.settings.allow])];
      }
      writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    }
    const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
    for (const key of o.dropEnv ?? []) delete env[key];
    Object.assign(env, o.setEnv ?? {});
    const finalArgs = o.mcpConfig ? [...args, "--mcp-config", o.mcpConfig] : [...args];
    return inner(command, finalArgs, { ...options, env });
  };
}
