import { join, resolve } from "node:path";
import { type Config, DEFAULT_CONFIG } from "../../../src/core/config";
import type { IsolationContext } from "../../../src/isolation/run-env";
import { realPath } from "../../../src/isolation/settings";
import { ClaudeCliRuntime, type SpawnFn } from "../../../src/runtime/claude-cli";
import {
  type IncarnationRuntime,
  type JudgeOptions,
  READ_TOOLS,
  type RunOptions,
  type RunResult,
  type StartOptions,
} from "../../../src/runtime/types";
import { assertLiveEnv, liveSpawn } from "../../../tests/helpers/live-home";
import { armDenies, type Role, type RunLayout } from "../run/layout";
import type { Scope } from "../run/scope";
import { removeGitEntries, restoreAccess } from "../run/workspace";
import { CliTap } from "./cli-tap";
import { groupFile, trackGroups } from "./groups";
import { fileSink, MeteredRuntime, type MeterTag } from "./meter";
import { benchSpawn } from "./spawn";

/** Every child's model (global constraints). */
export const MODEL = "claude-opus-5-5";

/** Every child's effort, pinned against CLI default drift (ruling Q4). */
export const EFFORT = "medium";

const MINUTE = 60_000;

/**
 * Per-turn limits by role; hitting one is a recorded error. From the rulings table, with ruling
 * P19: every question arm (B, C, D and the coordinator) gets the same 30 minutes and 40 turns.
 */
export const LIMITS: Record<Role, { maxTurns: number | null; timeoutMs: number }> = {
  specialist: { maxTurns: 60, timeoutMs: 30 * MINUTE },
  generalist: { maxTurns: 60, timeoutMs: 30 * MINUTE },
  register: { maxTurns: null, timeoutMs: 20 * MINUTE },
  incarnation: { maxTurns: 40, timeoutMs: 20 * MINUTE },
  coordinator: { maxTurns: 40, timeoutMs: 30 * MINUTE },
  "answer-B": { maxTurns: 40, timeoutMs: 30 * MINUTE },
  "answer-C": { maxTurns: 40, timeoutMs: 30 * MINUTE },
  "answer-D": { maxTurns: 40, timeoutMs: 30 * MINUTE },
  "task-A": { maxTurns: 80, timeoutMs: 45 * MINUTE },
  "task-B": { maxTurns: 80, timeoutMs: 45 * MINUTE },
  "task-C": { maxTurns: 80, timeoutMs: 45 * MINUTE },
  "task-D": { maxTurns: 80, timeoutMs: 45 * MINUTE },
  judge: { maxTurns: null, timeoutMs: 5 * MINUTE },
  extract: { maxTurns: null, timeoutMs: 20 * MINUTE },
};

/** Question tools for arms A, B, C and D: read, search, and sandboxed Bash. */
export const QUESTION_TOOLS = [...READ_TOOLS, "Bash"];
export const QUESTION_RULES = ["Bash"];
/** Task and specialist tools: the question tools plus edits inside the cwd. */
export const TASK_TOOLS = [...READ_TOOLS, "Bash", "Edit", "Write"];
export const TASK_RULES = ["Bash", "Edit(./**)"];

/** The Sibyl tools arm A's coordinator may call without asking; never the register tools. */
export const COORDINATOR_ALLOW = ["find", "list", "status", "open", "ask", "release"].map(
  (tool) => `mcp__sibyl__${tool}`,
);

/** The bench MCP server's entry file, relative to the repository (ruling P17). */
export const MCP_SERVER_ENTRY = "bench/src/harness/mcp-server-main.ts";

/**
 * The config of a `role` child running in `cwd`: Sibyl's defaults with the pinned model and
 * effort, the role's limits, and the role's deny list (`armDenies`) as `extraProtectedPaths`.
 * `o.maxTurns` replaces the role's turn cap (the preflight's turn-cap probe).
 */
export function roleConfig(
  l: RunLayout,
  role: Role,
  cwd: string,
  o: { maxTurns?: number } = {},
): Config {
  const { timeoutMs } = LIMITS[role];
  const maxTurns = o.maxTurns ?? LIMITS[role].maxTurns;
  return {
    ...DEFAULT_CONFIG,
    model: MODEL,
    timeoutMs,
    idleMinutes: 600,
    extraArgs: [
      "--effort",
      EFFORT,
      ...(maxTurns === null ? [] : ["--max-turns", String(maxTurns)]),
    ],
    extraProtectedPaths: armDenies(l, role, cwd),
  };
}

/**
 * The incarnation role's config, for A0's broker and arm A's MCP server, which computes it itself
 * from the run layout and never reads `config.json` (I1). Incarnations fork in the specialist
 * workspaces, which it leaves open.
 */
export function incarnationConfig(l: RunLayout): Config {
  return roleConfig(l, "incarnation", join(l.root, "ws", "specialists"));
}

/**
 * What the bench MCP server needs to rebuild this run's layout, and so compute its own
 * incarnation config (I1): the run id, the base, the real home, the repository and the system
 * temp dir (F1a).
 */
export function layoutEnv(l: RunLayout): string {
  return JSON.stringify({
    runId: l.runId,
    base: l.base,
    realHome: l.realHome,
    repoRoot: l.repoRoot,
    sysTmp: l.sysTmp,
  });
}

/**
 * Arm A's MCP config for one answer: the bench server, run with the repository's `tsx`, metering
 * its incarnations' usage to `usage.jsonl` under `tag`, with the run's layout and the live
 * session's `TMPDIR` (`o.liveTmp`, by default this process's, which during a live session is the
 * live home's): the incarnations' run dirs go under it (m1), as every other child's do. Its
 * `SIBYL_HOME` is the run's, or `o.sibylHome` (the preflight's own: m2).
 */
export function mcpConfigJson(
  l: RunLayout,
  tag: MeterTag,
  o: { liveTmp?: string; sibylHome?: string } = {},
) {
  const liveTmp = o.liveTmp ?? process.env.TMPDIR ?? "";
  return {
    mcpServers: {
      sibyl: {
        command: join(l.repoRoot, "node_modules", ".bin", "tsx"),
        args: [join(l.repoRoot, MCP_SERVER_ENTRY)],
        env: {
          SIBYL_HOME: o.sibylHome ?? l.sibylHome,
          SIBYL_BENCH_METER_LOG: l.files.usage,
          SIBYL_BENCH_METER_TAG: JSON.stringify(tag),
          SIBYL_BENCH_LAYOUT: layoutEnv(l),
          SIBYL_BENCH_LIVE_TMP: liveTmp,
        },
      },
    },
  };
}

/**
 * Before every fork, resume or start, empties the turn's cwd of `.git` entries (ruling R2): the
 * owner's access to every dir in it is restored, then every `.git` file, dir or link at any depth
 * is removed, never following a link. Sibyl's runtime runs an unsandboxed `git rev-parse` in the
 * cwd before each turn, and a cwd a model wrote may hold a repository the model made. Only a cwd
 * inside `root` (the run root) is touched; a turn anywhere else throws before anything runs.
 */
export class GitScrubbedRuntime implements IncarnationRuntime {
  constructor(
    private readonly inner: IncarnationRuntime,
    private readonly root: string,
    /** Where each removal is named; by default stderr. */
    private readonly log: (line: string) => void = (line) => {
      process.stderr.write(`${line}\n`);
    },
  ) {}

  fork(o: RunOptions): Promise<RunResult> {
    return this.scrubbed(o.cwd, () => this.inner.fork(o));
  }

  resume(o: RunOptions): Promise<RunResult> {
    return this.scrubbed(o.cwd, () => this.inner.resume(o));
  }

  start(o: StartOptions): Promise<RunResult> {
    return this.scrubbed(o.cwd, () => this.inner.start(o));
  }

  judge(o: JudgeOptions): Promise<RunResult> {
    return this.inner.judge(o);
  }

  discard(sessionId: string): Promise<void> {
    return this.inner.discard(sessionId);
  }

  attachCommand(sessionId: string, cwd: string): string {
    return this.inner.attachCommand(sessionId, cwd);
  }

  private async scrubbed(cwd: string, turn: () => Promise<RunResult>): Promise<RunResult> {
    const inside = (path: string, dir: string) => path.startsWith(`${dir}/`);
    const [root, path] = [resolve(this.root), resolve(cwd)];
    if (!inside(path, root) || !inside(realPath(path), realPath(root))) {
      throw new Error(`refusing a turn outside the run root ${this.root}: ${cwd}`);
    }
    restoreAccess(path);
    for (const removed of removeGitEntries(path)) {
      this.log(`sibyl-bench: removed a .git before a turn: ${removed}`);
    }
    return turn();
  }
}

export type BenchRuntimes = {
  /**
   * A metered runtime for `role` in `cwd`; the coordinator and `task-A` need `mcpConfig`. The
   * compacting roles (the generalist and arm B) compact at `compactWindow`, by default the scope's.
   */
  forRole(
    role: Role,
    cwd: string,
    o?: { mcpConfig?: string; tag?: MeterTag; compactWindow?: number; maxTurns?: number },
  ): MeteredRuntime;
};

/** The meter phase of a role's calls when no tag is given. */
const PHASE: Record<Role, MeterTag["phase"]> = {
  specialist: "build",
  generalist: "build",
  register: "register",
  incarnation: "answer",
  coordinator: "answer",
  "answer-B": "answer",
  "answer-C": "answer",
  "answer-D": "answer",
  "task-A": "task",
  "task-B": "task",
  "task-C": "task",
  "task-D": "task",
  judge: "judge",
  extract: "extract",
};

const COMPACTING: Role[] = ["generalist", "answer-B", "task-B"];
const WITH_MCP: Role[] = ["coordinator", "task-A"];

/**
 * The run's runtimes. Without `o.spawn` it first refuses (`assertLiveEnv`) unless this process is
 * in a live home; every child is then spawned by `liveSpawn`, which checks each child's env too.
 * - the generalist and arm B compact, at the window the caller gives (arm B's, fixed when the
 *   generalist starts: ruling P19), else the scope's (`benchSpawn`);
 * - the coordinator and `task-A` get the bench MCP server, Sibyl's read tools allowed, and keep
 *   no `SIBYL_INCARNATION` (else the server would exit at once);
 * - every other role runs on `liveSpawn` as `ClaudeCliRuntime` sets it up.
 * Every turn's cwd is emptied of `.git` entries first (`GitScrubbedRuntime`, ruling R2). All meter
 * to `usage.jsonl`, each entry with the CLI's cache-write split when it gave one (`CliTap`). `o.iso` overrides the isolation context (tests: a temp home).
 */
export function benchRuntimes(
  l: RunLayout,
  scope: Scope,
  o: { spawn?: SpawnFn; iso?: Partial<IsolationContext> } = {},
): BenchRuntimes {
  if (!o.spawn) assertLiveEnv(process.env);
  const base = o.spawn ?? liveSpawn;
  const sink = fileSink(l.files.usage);
  return {
    forRole(role, cwd, ro = {}) {
      let spawn = base;
      if (ro.maxTurns !== undefined && (!Number.isInteger(ro.maxTurns) || ro.maxTurns < 1)) {
        throw new Error(`forRole: bad turn cap ${ro.maxTurns}`);
      }
      if (ro.compactWindow !== undefined && !COMPACTING.includes(role)) {
        throw new Error(`forRole: ${role} does not compact`);
      }
      if (COMPACTING.includes(role)) {
        const window = ro.compactWindow ?? scope.autoCompactWindow;
        if (!Number.isInteger(window) || window <= 0) {
          throw new Error(`forRole: bad compaction window ${window}`);
        }
        spawn = benchSpawn(
          {
            settings: { autoCompactEnabled: true },
            dropEnv: ["DISABLE_COMPACT"],
            setEnv: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) },
          },
          base,
        );
      } else if (WITH_MCP.includes(role)) {
        if (!ro.mcpConfig) throw new Error(`forRole: ${role} needs an MCP config`);
        spawn = benchSpawn(
          {
            settings: { allow: COORDINATOR_ALLOW },
            dropEnv: ["SIBYL_INCARNATION"],
            setEnv: { SIBYL_HOME: l.sibylHome, MCP_TOOL_TIMEOUT: "1800000" },
            mcpConfig: ro.mcpConfig,
          },
          base,
        );
      }
      // The tap reads each child's own JSON result for what the runtime drops: the cache-write
      // split by TTL and the CLI's cost figure (G6 cost ruling), and how the child exited.
      const tap = new CliTap();
      const runtime = new GitScrubbedRuntime(
        new ClaudeCliRuntime(
          roleConfig(l, role, cwd, { maxTurns: ro.maxTurns }),
          // Each child's group is recorded under coord/, so a shutdown or a restart can stop it.
          tap.wrap(trackGroups(groupFile(l.coord), spawn)),
          o.iso,
        ),
        l.root,
      );
      return new MeteredRuntime(runtime, sink, ro.tag ?? { phase: PHASE[role], role }, tap);
    },
  };
}
