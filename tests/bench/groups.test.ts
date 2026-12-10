import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  groupAlive,
  groupFile,
  groupIsOurs,
  reapRecorded,
  recordedGroups,
  stopGroups,
  trackGroups,
} from "../../bench/src/harness/groups";

// I4: the process groups a run's children lead are recorded in files under the run's coord dir,
// stopped at shutdown (SIGTERM, a grace of up to 2 s, then SIGKILL) and, at a start after a
// crash, reaped once verified as the run's own by an env marker. The stand-ins are plain `sh`
// and `sleep` processes, never `claude`.

let tmp: string;
let dir: string;
let marker: string;
const started: ChildProcess[] = [];

/** A detached `sh -c <script>` leading its own group, with `HOME` = `home`. */
function stub(script: string, home: string): ChildProcess {
  const child = spawn("/bin/sh", ["-c", script], {
    detached: true,
    stdio: "ignore",
    env: { PATH: "/usr/bin:/bin", HOME: home },
  });
  started.push(child);
  return child;
}

const exited = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });

/** Waits until `ready` holds, or fails after 5 s. */
async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(ready()).toBe(true);
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "bench-groups-")));
  dir = join(tmp, "coord");
  mkdirSync(dir);
  marker = `HOME=${join(tmp, "live", "home")}`;
});

afterEach(() => {
  for (const child of started.splice(0)) {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("child process groups (I4)", () => {
  it("trackGroups records each running child's group in this process's file, and drops it when it ends", async () => {
    const file = groupFile(dir);
    expect(file).toBe(join(dir, `groups-${process.pid}.json`));
    const tracked = trackGroups(file, (command, args, options) =>
      spawn(command, args, { ...options, detached: true, stdio: "ignore" }),
    );
    const a = tracked("/bin/sh", ["-c", "sleep 30"], { env: { PATH: "/usr/bin:/bin" } });
    const b = tracked("/bin/sh", ["-c", "sleep 30"], { env: { PATH: "/usr/bin:/bin" } });
    started.push(a, b);
    expect(JSON.parse(readFileSync(file, "utf8")).sort()).toEqual([a.pid, b.pid].sort());
    expect(recordedGroups(dir).groups.sort()).toEqual([a.pid, b.pid].sort());
    process.kill(-(a.pid as number), "SIGKILL");
    await exited(a);
    await until(() => JSON.parse(readFileSync(file, "utf8")).length === 1);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([b.pid]);
    process.kill(-(b.pid as number), "SIGKILL");
    await exited(b);
    await until(() => !existsSync(file));
  });

  it("groupIsOurs: only a group with a member whose env holds the run's marker", async () => {
    const ours = stub("sleep 30", join(tmp, "live", "home"));
    const other = stub("sleep 30", join(tmp, "elsewhere"));
    await until(() => groupIsOurs(ours.pid as number, marker));
    expect(groupIsOurs(other.pid as number, marker)).toBe(false);
    expect(groupIsOurs(999_999_999, marker)).toBe(false);
  });

  it("stopGroups: SIGTERM, then SIGKILL after the grace for a group that ignores it; a willing group needs no grace", async () => {
    const willing = stub("sleep 30", join(tmp, "live", "home"));
    await until(() => groupAlive(willing.pid as number));
    let t = Date.now();
    stopGroups([willing.pid as number], 2000);
    expect(Date.now() - t).toBeLessThan(1500);
    expect(groupAlive(willing.pid as number)).toBe(false);

    const stubborn = stub("trap '' TERM; sleep 30", join(tmp, "live", "home"));
    // The trap is set before sleep starts: wait for the sleep.
    await new Promise((r) => setTimeout(r, 300));
    t = Date.now();
    stopGroups([stubborn.pid as number], 600);
    expect(Date.now() - t).toBeGreaterThanOrEqual(550);
    // SIGKILL lands asynchronously: under load the sleep can still read as live for a moment.
    // It ignores TERM, so only the SIGKILL can end it within `until`'s 5 s.
    await until(() => !groupAlive(stubborn.pid as number));
  });

  it("reapRecorded: stops the recorded groups that are verified ours, spares the others, and removes the files", async () => {
    const ours = stub("sleep 30", join(tmp, "live", "home"));
    const other = stub("sleep 30", join(tmp, "elsewhere"));
    await until(() => groupAlive(ours.pid as number) && groupAlive(other.pid as number));
    writeFileSync(
      join(dir, "groups-424242.json"),
      JSON.stringify([ours.pid, other.pid, 999_999_999]),
    );
    writeFileSync(join(dir, "unrelated.json"), "[]");
    const lines: string[] = [];
    const stopped = reapRecorded(dir, marker, (line) => lines.push(line));
    expect(stopped).toEqual([ours.pid]);
    expect(groupAlive(ours.pid as number)).toBe(false);
    expect(groupAlive(other.pid as number)).toBe(true);
    expect(lines.join("\n")).toMatch(new RegExp(`not this run's.*${other.pid}`));
    expect(existsSync(join(dir, "groups-424242.json"))).toBe(false);
    expect(existsSync(join(dir, "unrelated.json"))).toBe(true);
    // Never this process's own group, whatever a file says.
    writeFileSync(join(dir, "groups-1.json"), JSON.stringify([process.pid, 1, 0, -5]));
    expect(reapRecorded(dir, marker, () => {})).toEqual([]);
  });
});
