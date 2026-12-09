import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { indexDbPath } from "../../src/core/paths";
import type { Incarnation } from "../../src/core/types";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";
import { recordLaunch } from "../../src/session/current";
import { makeCard, makeWindow } from "../helpers/windows";

/** Built from the current source before every run by tests/global-setup.ts. */
const SERVER = fileURLToPath(new URL("../../dist/server.js", import.meta.url));
const NODE_ARGS = ["--disable-warning=ExperimentalWarning", SERVER];
const DAY_MS = 24 * 60 * 60_000;

/** The shipped MCP server entry, as Claude Code launches it, on a temporary data home. */
describe("MCP server entry (dist/server.js)", () => {
  let tmp: string;
  let home: string;
  let claudeDir: string;
  let repo: string;
  let db: DatabaseSync;
  let store: IndexStore;
  let client: Client | undefined;

  /** Claude Code's env for the server: its launch session id, and no CLAUDE_PID. */
  const serverEnv = (extra: Record<string, string> = {}) => ({
    ...getDefaultEnvironment(),
    SIBYL_HOME: home,
    CLAUDE_CONFIG_DIR: claudeDir,
    CLAUDE_CODE_SESSION_ID: "launch-1",
    ...extra,
  });

  const connect = async () => {
    client = new Client({ name: "server-entry-test", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: NODE_ARGS, env: serverEnv() }),
    );
    return client;
  };

  /** Calls a tool that must succeed and returns its text. */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client?.callTool({ name, arguments: args })) as CallToolResult;
    const [first] = result.content;
    const text = first?.type === "text" ? first.text : "";
    expect(result.isError, text).toBeFalsy();
    return text;
  };
  const callJson = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.parse(await call(name, args));

  /** What the main session's hooks record for it; the server is this test process's child. */
  const hooksRecord = (sessionId: string) =>
    recordLaunch(home, `pid-${process.pid}`, {
      sessionId,
      transcriptPath: join(claudeDir, "projects", "-work", `${sessionId}.jsonl`),
      cwd: repo,
    });

  const addIncarnation = (handle: string, ownerSessionId: string, lastUsedAt: number) => {
    const incarnation: Incarnation = {
      handle,
      windowId: "win_pay",
      forkSessionId: `fork-${handle}`,
      ownerSessionId,
      cwd: repo,
      status: "open",
      openedAt: lastUsedAt,
      lastUsedAt,
    };
    store.addIncarnation(incarnation);
    const transcript = join(claudeDir, "projects", "-work", `fork-${handle}.jsonl`);
    writeFileSync(transcript, '{"type":"user"}\n');
    return transcript;
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "sibyl-server-"));
    home = join(tmp, "sibyl-home");
    claudeDir = join(tmp, "claude");
    repo = join(tmp, "repo");
    mkdirSync(repo);
    mkdirSync(join(claudeDir, "projects", "-work"), { recursive: true });
    db = openDb(indexDbPath(home));
    store = new IndexStore(db);
    store.addWindow(makeWindow("win_pay", { name: "seller-payouts" }, { cwd: repo }));
  });

  afterEach(async () => {
    await client?.close();
    client = undefined;
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("serves the session the hooks recorded last, read on each call, as /clear changes it", async () => {
    addIncarnation("inc_before", "before-clear", Date.now());
    addIncarnation("inc_after", "after-clear", Date.now());
    hooksRecord("before-clear");
    await connect();

    expect((await callJson("status")).map((i: { handle: string }) => i.handle)).toEqual([
      "inc_before",
    ]);

    hooksRecord("after-clear");
    expect((await callJson("status")).map((i: { handle: string }) => i.handle)).toEqual([
      "inc_after",
    ]);
    await call("record_choice", { window: "seller-payouts", choice: "never_this_session" });
    expect(store.getSessionStates("after-clear").get("win_pay")?.state).toBe("suppressed");
    expect(store.getSessionStates("before-clear").size).toBe(0);
  });

  it("releases idle incarnations and cancels abandoned registrations when it starts", {
    timeout: 20_000,
  }, async () => {
    const idleFork = addIncarnation("inc_idle", "someone", Date.now() - 2 * 60 * 60_000);
    const busyFork = addIncarnation("inc_busy", "someone", Date.now());
    const pendingFork = join(claudeDir, "projects", "-work", "fork-pending.jsonl");
    writeFileSync(pendingFork, '{"type":"user"}\n');
    store.addPending({
      id: "pend_old",
      forkSessionId: "fork-pending",
      sourceSessionId: "src-1",
      cwd: repo,
      card: makeCard(),
      findings: [],
      createdAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
    });
    await connect();

    await expect
      .poll(() => store.getIncarnation("inc_idle")?.status, { timeout: 5000 })
      .toBe("released");
    await expect.poll(() => store.getPending("pend_old"), { timeout: 5000 }).toBeUndefined();
    expect(existsSync(idleFork)).toBe(false);
    expect(existsSync(pendingFork)).toBe(false);
    expect(store.getIncarnation("inc_busy")?.status).toBe("open");
    expect(existsSync(busyFork)).toBe(true);
  });

  it("exits at once inside an incarnation, creating nothing", () => {
    const fresh = join(tmp, "fresh-home");
    const run = spawnSync(process.execPath, NODE_ARGS, {
      env: { ...serverEnv(), SIBYL_HOME: fresh, SIBYL_INCARNATION: "1" },
      input: "",
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(existsSync(fresh)).toBe(false);
  });

  /**
   * A server with a copy mid-turn: its fake `claude` and that one's grandchild both ignore
   * SIGTERM, SIGHUP and SIGINT, and each leads nothing but its own runtime-made process group.
   */
  describe("when it goes, no child outlives it", () => {
    let transport: StdioClientTransport;
    let tmpTmp: string;
    let childFile: string;
    let grandchildFile: string;
    /** The fake claude's pid and its grandchild's, once both have written them. */
    const pids = () =>
      [childFile, grandchildFile]
        .filter((file) => existsSync(file))
        .map((file) => Number(readFileSync(file, "utf8").trim()));

    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const waitFor = async (check: () => boolean, ms: number) => {
      const until = Date.now() + ms;
      while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      return check();
    };

    /** Starts the server, opens a window whose fork never ends, and waits for both processes. */
    async function serverWithChild(): Promise<number> {
      const script = join(tmp, "fake-claude.sh");
      writeFileSync(
        script,
        [
          "#!/bin/sh",
          "trap '' TERM HUP INT",
          `sh -c 'trap "" TERM HUP INT; echo $$ > "$0.tmp" && mv "$0.tmp" "$0"; exec sleep 60' '${grandchildFile}' </dev/null >/dev/null 2>&1 &`,
          `echo $$ > '${childFile}.tmp' && mv '${childFile}.tmp' '${childFile}'`,
          "wait",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      writeFileSync(join(home, "config.json"), JSON.stringify({ claudeBin: script }));
      const transcript = join(claudeDir, "projects", "-work", "fork-win_hang.jsonl");
      writeFileSync(transcript, '{"type":"user"}\n');
      store.addWindow(
        makeWindow(
          "win_hang",
          { name: "hanging-window" },
          { cwd: repo, transcriptPath: transcript },
        ),
      );
      const fakeHome = join(tmp, "home");
      mkdirSync(fakeHome);
      transport = new StdioClientTransport({
        command: process.execPath,
        args: NODE_ARGS,
        // A temp HOME and a short TMPDIR: the run's placeholder net looks only there.
        env: serverEnv({ HOME: fakeHome, TMPDIR: tmpTmp }),
      });
      client = new Client({ name: "server-exit-test", version: "0.0.0" });
      await client.connect(transport);
      client.callTool({ name: "open", arguments: { window: "hanging-window" } }).catch(() => {});
      const ready = await waitFor(() => existsSync(childFile) && existsSync(grandchildFile), 5000);
      expect(ready).toBe(true);
      const server = transport.pid;
      if (server === null) throw new Error("no server pid");
      return server;
    }

    beforeEach(() => {
      tmpTmp = mkdtempSync("/tmp/ss-");
      childFile = join(tmp, "child.pid");
      grandchildFile = join(tmp, "grandchild.pid");
    });

    afterEach(() => {
      // Leave nothing behind, even when a test fails: each pid leads its own group.
      for (const pid of pids()) {
        for (const target of [-pid, pid]) {
          try {
            process.kill(target, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      rmSync(tmpTmp, { recursive: true, force: true });
    });

    it("kills its children's groups and exits when its stdin closes", {
      timeout: 15_000,
    }, async () => {
      const server = await serverWithChild();
      const started = Date.now();
      await client?.close();
      client = undefined;
      // Before the SDK's SIGTERM fallback, 2 s after it ends stdin.
      expect(Date.now() - started).toBeLessThan(2000);
      expect(await waitFor(() => !alive(server), 1000)).toBe(true);
      expect(pids()).toHaveLength(2);
      expect(await waitFor(() => pids().every((pid) => !alive(pid)), 1000)).toBe(true);
    });

    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
      it(`kills its children's groups and exits on ${signal}`, { timeout: 15_000 }, async () => {
        const server = await serverWithChild();
        process.kill(server, signal);
        expect(await waitFor(() => !alive(server), 2000)).toBe(true);
        expect(pids()).toHaveLength(2);
        expect(await waitFor(() => pids().every((pid) => !alive(pid)), 1000)).toBe(true);
      });
    }
  });
});
