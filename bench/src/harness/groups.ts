import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SpawnFn } from "../../../src/runtime/claude-cli";

// The process groups a run's children lead (fix round I4). Every `claude` child is spawned
// detached, so it leads its own group and nothing kills it when its parent dies. The bench
// process and every bench MCP server record the groups they start in `<coord>/groups-<pid>.json`;
// at shutdown the bench stops them all (SIGTERM, a grace, then SIGKILL), and at a start after a
// crash it reaps whatever a file still names, once a member proves to be the run's own.

const FILE = /^groups-(\d+)\.json$/;

/** This process's group file in `dir`. */
export const groupFile = (dir: string, pid = process.pid) => join(dir, `groups-${pid}.json`);

/** The groups each file holds, shared by every spawn function that writes it. */
const registries = new Map<string, Set<number>>();

function save(file: string, groups: Set<number>): void {
  if (groups.size === 0) {
    rmSync(file, { force: true });
    return;
  }
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify([...groups]), { mode: 0o600 });
  renameSync(temp, file);
}

/**
 * A spawn function that records each child `inner` starts (its pid: a detached child leads its
 * own group) in `file` while it runs, and drops it when the child exits. The file is rewritten
 * atomically at each change, and removed when no child is left.
 */
export function trackGroups(file: string, inner: SpawnFn): SpawnFn {
  let groups = registries.get(file);
  if (!groups) {
    groups = new Set();
    registries.set(file, groups);
  }
  const live = groups;
  return (command, args, options) => {
    const child = inner(command, args, options);
    const pid = child.pid;
    if (pid !== undefined) {
      live.add(pid);
      save(file, live);
      const done = () => {
        if (live.delete(pid)) save(file, live);
      };
      child.once("exit", done);
      child.once("close", done);
    }
    return child;
  };
}

/** The group files in `dir` and every group they name. */
export function recordedGroups(dir: string): { files: string[]; groups: number[] } {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => FILE.test(n));
  } catch {
    // No dir: nothing recorded.
  }
  const groups = new Set<number>();
  for (const name of names) {
    try {
      const ids = JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown;
      if (Array.isArray(ids)) for (const id of ids) if (Number.isInteger(id)) groups.add(id);
    } catch {
      // A torn file names nothing.
    }
  }
  return { files: names.map((n) => join(dir, n)), groups: [...groups] };
}

/** The live (not zombie) members of process group `pgid`, from /proc. */
function members(pgid: number): number[] {
  const out: number[] = [];
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return out;
  }
  for (const pid of pids) {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      continue;
    }
    // `pid (comm) state ppid pgrp …`: comm may hold spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) === pgid && fields[0] !== "Z") out.push(Number(pid));
  }
  return out;
}

/** Whether process group `pgid` still has a live member. */
export function groupAlive(pgid: number): boolean {
  return members(pgid).length > 0;
}

/**
 * Whether group `pgid` is this run's: one of its live members has `marker` (`HOME=<live home>`)
 * in the env it started with.
 */
export function groupIsOurs(pgid: number, marker: string): boolean {
  return members(pgid).some((pid) => {
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(marker);
    } catch {
      return false;
    }
  });
}

/** A group id that may be signalled: a real group, never this process's own or init's. */
const signallable = (g: number) => Number.isInteger(g) && g > 1 && g !== process.pid;

function signal(g: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-g, sig);
  } catch {
    // ESRCH: gone. EPERM: not ours to signal.
  }
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Stops `groups`, synchronously (it runs in exit handlers): SIGTERM to each, a wait of up to
 * `graceMs` until none has a live member, then SIGKILL to the rest.
 */
export function stopGroups(groups: number[], graceMs = 2000): void {
  const targets = [...new Set(groups)].filter(signallable);
  for (const g of targets) signal(g, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && targets.some(groupAlive)) sleep(50);
  for (const g of targets) if (groupAlive(g)) signal(g, "SIGKILL");
}

/**
 * At a start: stops every group the files in `dir` name that is verified as the run's
 * (`groupIsOurs` with `marker`), names the ones that are not, and removes the files. Returns the
 * groups it stopped.
 */
export function reapRecorded(dir: string, marker: string, log: (line: string) => void): number[] {
  const { files, groups } = recordedGroups(dir);
  const live = groups.filter((g) => signallable(g) && groupAlive(g));
  const ours = live.filter((g) => groupIsOurs(g, marker));
  for (const g of live.filter((x) => !ours.includes(x))) {
    log(`a recorded process group is not this run's (no ${marker} in its env); left alone: ${g}`);
  }
  if (ours.length > 0) {
    log(
      `stopping ${ours.length} process group(s) a previous process left running: ${ours.join(", ")}`,
    );
    stopGroups(ours);
  }
  for (const file of files) rmSync(file, { force: true });
  return ours;
}
