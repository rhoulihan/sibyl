import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";

/** A real `claude -p --output-format json` result (tests/fixtures/cli/result.json). */
export const fixtureStdout = readFileSync(
  new URL("../fixtures/cli/result.json", import.meta.url),
  "utf8",
);

/** Stands in for the `claude` child process: the test decides what it prints and how it exits. */
export class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  stdinText = "";
  /** Every signal `kill` was called with, in order. */
  readonly signals: (NodeJS.Signals | number | undefined)[] = [];
  /** Whether a kill closes the child, as it does a real one that does not ignore it. */
  closesOnKill = true;

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.stdinText += chunk;
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (this.closesOnKill) setImmediate(() => this.emit("close", null, signal));
    return true;
  }

  /** Prints, then closes like a real child: `close` comes after both output streams end. */
  async exit(code: number | null, stdout = "", stderr = ""): Promise<void> {
    this.stdout.end(stdout);
    this.stderr.end(stderr);
    await Promise.all([finished(this.stdout), finished(this.stderr)]);
    this.emit("close", code, null);
  }
}

export interface SpawnCall {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
  child: FakeChild;
}

/** A spawn function whose children run `behave`; unless told otherwise they print the fixture. */
export function fakeSpawn(
  behave: (child: FakeChild, call: SpawnCall) => void = (child) => child.exit(0, fixtureStdout),
) {
  const calls: SpawnCall[] = [];
  const spawnFn = (command: string, args: readonly string[], options: SpawnOptions) => {
    const child = new FakeChild();
    const call = { command, args, options, child };
    calls.push(call);
    setImmediate(() => behave(child, call));
    return child as unknown as ChildProcess;
  };
  return { calls, spawnFn };
}
