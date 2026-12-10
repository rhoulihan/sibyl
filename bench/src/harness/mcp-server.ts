import { constants } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Broker } from "../../../src/broker/broker";
import { indexDbPath } from "../../../src/core/paths";
import { openDb } from "../../../src/index/db";
import { IndexStore } from "../../../src/index/store";
import { privateTmpRoot } from "../../../src/isolation/run-env";
import { createServer } from "../../../src/mcp/server";
import { Registrar } from "../../../src/register/register";
import { ClaudeCliRuntime, killAllChildren, type SpawnFn } from "../../../src/runtime/claude-cli";
import { currentSession } from "../../../src/session/current";
import { assertLiveEnv, liveSpawn, realHome } from "../../../tests/helpers/live-home";
import { type RunLayout, runLayout } from "../run/layout";
import { CliTap } from "./cli-tap";
import { groupFile, trackGroups } from "./groups";
import { fileSink, METER_PHASES, MeteredRuntime, type MeterTag } from "./meter";
import { GitScrubbedRuntime, incarnationConfig } from "./runtimes";

// Arm A's MCP server: `src/bin/server.ts`'s wiring with a metered runtime, so the incarnations a
// coordinator opens are counted in its answer's usage. A library: importing it runs nothing; the
// entry file (mcp-server-main.ts) calls `main()` (ruling P17).

const SWEEP_INTERVAL_MS = 60_000;
const PENDING_MAX_AGE_MS = 24 * 60 * 60_000;

/** The meter tag in `SIBYL_BENCH_METER_TAG`; throws unless it is a tag with a known phase. */
function meterTag(text: string | undefined): MeterTag {
  let tag: unknown;
  try {
    tag = JSON.parse(text ?? "");
  } catch {
    throw new Error("SIBYL_BENCH_METER_TAG is not JSON");
  }
  const phase = (tag as { phase?: unknown } | null)?.phase;
  if (typeof phase !== "string" || !(METER_PHASES as readonly string[]).includes(phase)) {
    throw new Error("SIBYL_BENCH_METER_TAG has no known phase");
  }
  return tag as MeterTag;
}

/** The run's layout from `SIBYL_BENCH_LAYOUT` (`layoutEnv`); throws when it is missing or bad. */
function benchLayout(env: NodeJS.ProcessEnv): RunLayout {
  const text = env.SIBYL_BENCH_LAYOUT;
  if (!text) throw new Error("SIBYL_BENCH_LAYOUT is not set: the server cannot compute its denies");
  let o: {
    runId?: unknown;
    base?: unknown;
    realHome?: unknown;
    repoRoot?: unknown;
    sysTmp?: unknown;
  };
  try {
    o = JSON.parse(text);
  } catch {
    throw new Error("SIBYL_BENCH_LAYOUT is not JSON");
  }
  const { runId, base, realHome: home, repoRoot, sysTmp } = o ?? {};
  if (![runId, base, home, repoRoot, sysTmp].every((v) => typeof v === "string")) {
    throw new Error("SIBYL_BENCH_LAYOUT needs runId, base, realHome, repoRoot and sysTmp");
  }
  return runLayout(runId as string, {
    base: base as string,
    realHome: home as string,
    repoRoot: repoRoot as string,
    sysTmp: sysTmp as string,
  });
}

/**
 * Where the incarnations' run dirs go (m1): `<live TMPDIR>/sibyl-<uid>`, the live session's TMPDIR
 * coming in `SIBYL_BENCH_LIVE_TMP`, beside every other child's, so the session's cleanup and the
 * runner's /tmp leftover check (`sbl-*`) cover them. Throws when it is not set, not absolute, or
 * too long for run dirs (Sibyl would then fall back to `/tmp/sibyl-<uid>`).
 */
function incarnationTmpRoot(env: NodeJS.ProcessEnv, home: string): string {
  const liveTmp = env.SIBYL_BENCH_LIVE_TMP;
  if (!liveTmp || !isAbsolute(liveTmp)) {
    throw new Error(
      "SIBYL_BENCH_LIVE_TMP is not an absolute path: the incarnations' run dirs belong under the live TMPDIR, never /tmp/sibyl-<uid>",
    );
  }
  const root = privateTmpRoot({ env: { ...env, TMPDIR: liveTmp }, homeDir: env.HOME ?? "", home });
  if (!root.startsWith(`${resolve(liveTmp)}/`)) {
    throw new Error(
      `SIBYL_BENCH_LIVE_TMP ${liveTmp} cannot hold the incarnations' run dirs (Sibyl would use ${root})`,
    );
  }
  return root;
}

/** The bench `SIBYL_HOME`: set, absolute and outside the real home, else this throws. */
function benchHome(env: NodeJS.ProcessEnv): string {
  const home = env.SIBYL_HOME;
  if (!home) throw new Error("SIBYL_HOME is not set: the bench server never uses ~/.sibyl");
  if (!isAbsolute(home)) throw new Error(`SIBYL_HOME is not absolute: ${home}`);
  const real = resolve(realHome());
  const path = resolve(home);
  if (path === real || path.startsWith(`${real}/`)) {
    throw new Error(`SIBYL_HOME is in the real home: ${home}`);
  }
  return home;
}

function wire(env: NodeJS.ProcessEnv, spawn: SpawnFn) {
  const home = benchHome(env);
  const log = env.SIBYL_BENCH_METER_LOG;
  if (!log) throw new Error("SIBYL_BENCH_METER_LOG is not set");
  const tag = meterTag(env.SIBYL_BENCH_METER_TAG);
  const l = benchLayout(env);
  // The run's own home, or the preflight's, which holds only its probe window (m2).
  if (resolve(home) !== l.sibylHome && resolve(home) !== l.preflightSibylHome) {
    throw new Error(`SIBYL_HOME ${home} is not the run's (${l.sibylHome})`);
  }
  // Computed from the layout, never read from a file that could be stale or missing (I1); it
  // throws when a required deny path is missing.
  const config = incarnationConfig(l);
  for (const path of [l.gen, l.results]) {
    if (!config.extraProtectedPaths.includes(path)) {
      throw new Error(`the incarnation deny list lacks ${path}: refusing to serve`);
    }
  }
  const tmpRoot = incarnationTmpRoot(env, home);
  const store = new IndexStore(openDb(indexDbPath(home)));
  const tap = new CliTap();
  const runtime = new MeteredRuntime(
    new GitScrubbedRuntime(
      // Its incarnations' groups go in coord/groups-<pid>.json: if this server is killed, the
      // bench stops them at shutdown or at its next start (I4).
      new ClaudeCliRuntime(config, tap.wrap(trackGroups(groupFile(l.coord), spawn)), {
        env,
        ...(env.HOME ? { homeDir: env.HOME } : {}),
        tmpRoot,
      }),
      l.root,
    ),
    fileSink(log),
    tag,
    tap,
  );
  const fallbackSessionId = env.CLAUDE_CODE_SESSION_ID || `standalone-${process.pid}`;
  const currentSessionId = () => currentSession(home, env)?.sessionId ?? fallbackSessionId;
  const broker = new Broker({ store, runtime, config, home, ownerSessionId: currentSessionId });
  const registrar = new Registrar({
    store,
    runtime,
    config,
    home,
    env,
    currentSession: () => currentSession(home, env),
  });
  const server = createServer({ store, broker, registrar, config, currentSessionId });
  return { server, broker, registrar };
}

/**
 * The bench MCP server for the env `env`: Sibyl's tools over the bench `SIBYL_HOME`, its runtime
 * a `ClaudeCliRuntime` on `spawn` with the incarnation config computed from the run layout in
 * `SIBYL_BENCH_LAYOUT`, metered to `SIBYL_BENCH_METER_LOG` under the tag in
 * `SIBYL_BENCH_METER_TAG`, its incarnations' run dirs under the live TMPDIR in
 * `SIBYL_BENCH_LIVE_TMP` (m1). Throws when `SIBYL_HOME` is missing, in the real home or not the
 * run's; when the layout is missing or bad, or a required deny path is missing; when the meter log
 * is not set, or the tag does not parse; when the live TMPDIR is missing or cannot hold run dirs.
 */
export function wireBenchServer(env: NodeJS.ProcessEnv, spawn: SpawnFn = liveSpawn): McpServer {
  return wire(env, spawn).server;
}

/**
 * The server process: exits 0 at once under `SIBYL_INCARNATION=1`; refuses to run outside a live
 * home (`assertLiveEnv`); kills every child's process group on exit, on SIGTERM, SIGHUP and
 * SIGINT, and when stdin closes; sweeps idle incarnations as Sibyl's server does; then serves on
 * stdio.
 */
export async function main(): Promise<void> {
  if (process.env.SIBYL_INCARNATION === "1") process.exit(0);
  assertLiveEnv(process.env);
  const layoutHome = benchLayout(process.env).realHome;
  if (resolve(layoutHome) !== resolve(realHome())) {
    throw new Error(`the run layout's real home ${layoutHome} is not this account's`);
  }
  const shutdown = (code: number) => {
    killAllChildren();
    process.exit(code);
  };
  process.on("exit", killAllChildren);
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.on(signal, () => shutdown(128 + constants.signals[signal]));
  }
  process.stdin.on("close", () => shutdown(0));
  const { server, broker, registrar } = wire(process.env, liveSpawn);
  const sweep = () =>
    Promise.all([broker.sweep(), registrar.sweepPending(PENDING_MAX_AGE_MS)]).catch(() => {});
  sweep();
  setInterval(sweep, SWEEP_INTERVAL_MS).unref();
  await server.connect(new StdioServerTransport());
}
