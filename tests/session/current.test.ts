import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchStatePath } from "../../src/core/paths";
import type { SessionInfo } from "../../src/core/types";
import { currentSession, forgetLaunch, launchKey, recordLaunch } from "../../src/session/current";

const launched: SessionInfo = {
  sessionId: "after-clear-2",
  transcriptPath: "/projects/-repo-b/after-clear-2.jsonl",
  cwd: "/repo/b",
};
/** The Claude Code process's pid: the hooks get it as CLAUDE_PID, the MCP server as its ppid. */
const CLAUDE_PID = 4242;
const modeOf = (path: string) => statSync(path).mode & 0o777;

describe("current session", () => {
  let home: string;
  let claudeDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sibyl-home-"));
    claudeDir = mkdtempSync(join(tmpdir(), "sibyl-claude-"));
    env = {
      CLAUDE_CODE_SESSION_ID: "env-1",
      CLAUDE_PROJECT_DIR: "/repo/a",
      CLAUDE_CONFIG_DIR: claudeDir,
    };
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(claudeDir, { recursive: true, force: true });
  });

  const writeEnvTranscript = () => {
    const path = join(claudeDir, "projects", "-repo-a", "env-1.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    return path;
  };

  describe("launchKey", () => {
    it("keys a hook's launch state by its Claude Code process, which /clear does not change", () => {
      expect(launchKey({ ...env, CLAUDE_PID: `${CLAUDE_PID}` }, "input-1")).toBe(
        `pid-${CLAUDE_PID}`,
      );
    });

    it("falls back to the env session id, then the hook input's", () => {
      expect(launchKey({ ...env, CLAUDE_PID: "../x" }, "input-1")).toBe("env-1");
      expect(launchKey(env, "input-1")).toBe("env-1");
      expect(launchKey({}, "input-1")).toBe("input-1");
    });
  });

  describe("recordLaunch", () => {
    it("writes the session info as JSON under the launch state path", () => {
      recordLaunch(home, "env-1", launched);
      const written: unknown = JSON.parse(readFileSync(launchStatePath(home, "env-1"), "utf8"));
      expect(written).toEqual(launched);
    });

    it("keeps the state readable by this user only", () => {
      chmodSync(home, 0o755);
      recordLaunch(home, "env-1", launched);
      expect(modeOf(launchStatePath(home, "env-1"))).toBe(0o600);
      expect(modeOf(dirname(launchStatePath(home, "env-1")))).toBe(0o700);
      expect(modeOf(home)).toBe(0o700);
    });

    it("refuses a key that is not a plain id", () => {
      expect(() => recordLaunch(home, "../escape", launched)).toThrow("not a plain id: ../escape");
    });

    it("forgetLaunch removes the state, and is a no-op when there is none", () => {
      recordLaunch(home, "env-1", launched);
      forgetLaunch(home, "env-1");
      expect(existsSync(launchStatePath(home, "env-1"))).toBe(false);
      expect(() => forgetLaunch(home, "env-1")).not.toThrow();
    });

    it("replaces earlier state and leaves no temporary files behind", () => {
      recordLaunch(home, "env-1", { ...launched, sessionId: "first" });
      recordLaunch(home, "env-1", launched);
      const statePath = launchStatePath(home, "env-1");
      expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual(launched);
      expect(readdirSync(dirname(statePath))).toEqual(["env-1.json"]);
    });
  });

  describe("currentSession", () => {
    it("reads the state recorded under its parent Claude Code process first", () => {
      // After /clear the hooks see the new session id; the MCP server still has the old one.
      recordLaunch(home, "env-1", { ...launched, sessionId: "env-1" });
      recordLaunch(home, `pid-${CLAUDE_PID}`, launched);
      expect(currentSession(home, env, CLAUDE_PID)).toEqual(launched);
      expect(currentSession(home, { CLAUDE_CONFIG_DIR: claudeDir }, CLAUDE_PID)).toEqual(launched);
    });

    it("prefers the recorded launch state over the environment fallback", () => {
      writeEnvTranscript();
      recordLaunch(home, "env-1", launched);
      expect(currentSession(home, env)).toEqual(launched);
    });

    it("falls back to the environment session and its transcript", () => {
      const transcriptPath = writeEnvTranscript();
      expect(currentSession(home, env)).toEqual({
        sessionId: "env-1",
        transcriptPath,
        cwd: "/repo/a",
      });
    });

    it("falls back to the environment when the launch state is unreadable", () => {
      const transcriptPath = writeEnvTranscript();
      const statePath = launchStatePath(home, "env-1");
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(statePath, "{ not json");
      expect(currentSession(home, env)?.transcriptPath).toBe(transcriptPath);
    });

    it("returns undefined when there is neither launch state nor a transcript", () => {
      expect(currentSession(home, env)).toBeUndefined();
    });

    it("returns undefined without a CLAUDE_CODE_SESSION_ID", () => {
      writeEnvTranscript();
      recordLaunch(home, "env-1", launched);
      expect(currentSession(home, { ...env, CLAUDE_CODE_SESSION_ID: undefined })).toBeUndefined();
    });
  });
});
