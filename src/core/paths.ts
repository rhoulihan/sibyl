import { homedir } from "node:os";
import { join } from "node:path";

/** The data home: `SIBYL_HOME` when set and non-empty, else `~/.sibyl`. */
export function sibylHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.SIBYL_HOME || join(homedir(), ".sibyl");
}

export function indexDbPath(home: string): string {
  return join(home, "index.db");
}

export function windowDir(home: string, id: string): string {
  return join(home, "windows", id);
}

/**
 * Whether `id` is a plain id: letters, digits, `_` and `-` only. Claude Code session ids are
 * UUIDs; an id with a dot, slash or shell character could reach outside a directory or into a
 * shell command, so such ids are refused wherever an id becomes part of a path or command.
 */
export function isPlainId(id: string): boolean {
  return /^[\w-]+$/.test(id);
}

/** Where a Claude Code process's current session is recorded; `key` is from `launchKey`. */
export function launchStatePath(home: string, key: string): string {
  if (!isPlainId(key)) throw new Error(`not a plain id: ${key}`);
  return join(home, "state", "launch", `${key}.json`);
}
