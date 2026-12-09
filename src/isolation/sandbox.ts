import { statSync } from "node:fs";
import { join } from "node:path";
import type { SandboxStatus } from "./rules";

/**
 * Whether Claude Code's sandbox can run here. On Linux it needs bubblewrap and socat (S1 C10):
 * each must be an executable file in some `PATH` dir. Only `stat` is used; nothing is spawned.
 * macOS uses the built-in Seatbelt.
 */
export function detectSandbox(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SandboxStatus {
  if (platform === "darwin") return { available: true, reason: null };
  if (platform !== "linux") {
    return { available: false, reason: `sandbox not supported on ${platform}` };
  }
  if (!onPath("bwrap", env)) return { available: false, reason: "bubblewrap not installed" };
  if (!onPath("socat", env)) return { available: false, reason: "socat not installed" };
  return { available: true, reason: null };
}

function onPath(name: string, env: NodeJS.ProcessEnv): boolean {
  // An empty entry means the current dir to a shell; it is not a place to trust here.
  const dirs = (env.PATH ?? "").split(":").filter(Boolean);
  return dirs.some((dir) => {
    try {
      const stat = statSync(join(dir, name));
      return stat.isFile() && (stat.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  });
}
