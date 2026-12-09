/**
 * MCP server entry: `node dist/server.js`, launched by Claude Code for one session and speaking
 * MCP over stdio. At start and once a minute it also releases idle incarnations and cancels
 * abandoned registrations.
 */

import { constants } from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Broker } from "../broker/broker";
import { loadConfig } from "../core/config";
import { indexDbPath, sibylHome } from "../core/paths";
import { openDb } from "../index/db";
import { IndexStore } from "../index/store";
import { createServer } from "../mcp/server";
import { Registrar } from "../register/register";
import { ClaudeCliRuntime, killAllChildren } from "../runtime/claude-cli";
import { currentSession } from "../session/current";

const SWEEP_INTERVAL_MS = 60_000;

/** A registration neither confirmed nor cancelled within a day is abandoned: its fork goes. */
const PENDING_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Every child leads its own process group, so none dies with this process by itself: on exit,
 * on SIGTERM, SIGHUP or SIGINT, and when Claude Code closes stdin, the server kills each child's
 * whole group, then exits.
 */
function killChildrenOnExit(): void {
  const shutdown = (code: number) => {
    killAllChildren();
    process.exit(code);
  };
  process.on("exit", killAllChildren);
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.on(signal, () => shutdown(128 + constants.signals[signal]));
  }
  process.stdin.on("close", () => shutdown(0));
}

async function main(): Promise<void> {
  // Incarnations run with no MCP servers; should one start this server anyway, it does nothing.
  if (process.env.SIBYL_INCARNATION === "1") process.exit(0);
  killChildrenOnExit();

  const home = sibylHome();
  const config = loadConfig(home);
  const store = new IndexStore(openDb(indexDbPath(home)));
  const runtime = new ClaudeCliRuntime(config);
  // Claude Code always sets CLAUDE_CODE_SESSION_ID; a server started by hand gets an id of its
  // own, so it still works without claiming another session's incarnations.
  const fallbackSessionId = process.env.CLAUDE_CODE_SESSION_ID || `standalone-${process.pid}`;
  // Read on each call, since the session's id changes after /clear. The hooks record it under
  // this server's parent, the Claude Code process.
  const currentSessionId = () => currentSession(home)?.sessionId ?? fallbackSessionId;
  const broker = new Broker({ store, runtime, config, home, ownerSessionId: currentSessionId });
  const registrar = new Registrar({
    store,
    runtime,
    config,
    home,
    currentSession: () => currentSession(home),
  });

  // A failed sweep is retried by the next one; it must not take the server down.
  const sweep = () =>
    Promise.all([broker.sweep(), registrar.sweepPending(PENDING_MAX_AGE_MS)]).catch(() => {});
  sweep();
  // Unreferenced, so it never keeps the process alive by itself.
  setInterval(sweep, SWEEP_INTERVAL_MS).unref();

  const server = createServer({ store, broker, registrar, config, currentSessionId });
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  process.stderr.write(`sibyl: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
