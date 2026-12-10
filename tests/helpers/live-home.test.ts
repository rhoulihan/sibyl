import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCRUBBED_VARS } from "../../src/isolation/run-env";
import { commit, initRepo } from "./git-repo";
import { LOGIN_REFRESH_WARNING, seedEnv, startLiveSession } from "./live";
import { assertLiveEnv, type LiveHome, makeLiveHome, realHome, removeLiveRoot } from "./live-home";

const HELPER = fileURLToPath(new URL("./live-home.ts", import.meta.url));
const FAKE_CREDENTIALS = '{"fake":"not a real credential"}\n';
const mode = (path: string) => statSync(path).mode & 0o777;

/** Every entry under `dir`, recursively, as `path size`, to show a tree was left as it was. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => `${path} ${lstatSync(path).size}`)
    .sort();
}

describe("makeLiveHome", () => {
  let fakeHome: string;
  let made: LiveHome[];

  const make = (env: NodeJS.ProcessEnv = {}) => {
    const live = makeLiveHome({ realHome: fakeHome, env });
    made.push(live);
    return live;
  };

  beforeEach(() => {
    // A fake real home: its credentials file is fake, and the real one is never read.
    fakeHome = mkdtempSync(join(tmpdir(), "sibyl-fake-home-"));
    mkdirSync(join(fakeHome, ".claude/projects"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude/.credentials.json"), FAKE_CREDENTIALS, { mode: 0o644 });
    writeFileSync(join(fakeHome, ".claude/settings.json"), '{"env":{"X":"1"}}');
    writeFileSync(join(fakeHome, ".claude.json"), "{}");
    writeFileSync(join(fakeHome, ".bashrc"), "# rc\n");
    made = [];
  });

  afterEach(() => {
    for (const live of made) live.cleanup();
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it("copies only the credentials file, mode 0600, into a private home and config dir", () => {
    const before = tree(fakeHome);
    const live = make();
    expect(live.home).toBe(join(live.root, "home"));
    expect(live.configDir).toBe(join(live.home, ".claude"));
    expect(readdirSync(live.home)).toEqual([".claude"]);
    expect(readdirSync(live.configDir)).toEqual([".credentials.json"]);
    // The fake file only: the helper itself never reads a credentials file.
    expect(readFileSync(join(live.configDir, ".credentials.json"), "utf8")).toBe(FAKE_CREDENTIALS);
    expect(mode(join(live.configDir, ".credentials.json"))).toBe(0o600);
    for (const dir of [live.root, live.home, live.configDir, live.tmpDir]) {
      expect(mode(dir), dir).toBe(0o700);
    }
    expect(tree(fakeHome)).toEqual(before);
  });

  it("lists the real user settings env block's key names, less KEPT_VARS and its own overrides", () => {
    const settings = join(fakeHome, ".claude/settings.json");
    const env = {
      USER_ENV_CANARY: "secret-value",
      PATH: "/evil",
      HOME: "/h",
      TMPDIR: "/t",
      OTHER: "1",
    };
    writeFileSync(settings, JSON.stringify({ env }));
    expect(make().settingsEnvKeys).toEqual(["USER_ENV_CANARY", "OTHER"]);
    writeFileSync(settings, "{}");
    expect(make().settingsEnvKeys).toEqual([]);
    rmSync(settings);
    expect(make().settingsEnvKeys).toEqual([]);
  });

  it("fails closed on an unparseable real settings file, naming no value and leaving nothing", () => {
    writeFileSync(
      join(fakeHome, ".claude/settings.json"),
      '{"env":{"USER_ENV_CANARY":"secret-value"',
    );
    const before = new Set(readdirSync("/tmp"));
    let message = "";
    try {
      make();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^invalid settings file: .*settings\.json$/);
    expect(message).not.toContain("secret-value");
    const left = readdirSync("/tmp").filter((name) => !before.has(name));
    expect(left.filter((name) => /^(sbl-|sibyl-live-)/.test(name))).toEqual([]);
  });

  it("copies from the parent's CLAUDE_CONFIG_DIR when it is set", () => {
    const other = join(fakeHome, "other-config");
    mkdirSync(other);
    writeFileSync(join(other, ".credentials.json"), "OTHER");
    const live = make({ CLAUDE_CONFIG_DIR: other });
    expect(readFileSync(join(live.configDir, ".credentials.json"), "utf8")).toBe("OTHER");
  });

  it("gives the child env overrides: HOME, CLAUDE_CONFIG_DIR and a short TMPDIR", () => {
    const live = make();
    expect(live.env).toEqual({
      HOME: live.home,
      CLAUDE_CONFIG_DIR: live.configDir,
      TMPDIR: live.tmpDir,
    });
    expect(live.tmpDir).toMatch(/^\/tmp\/sbl-[A-Za-z0-9]{6}$/);
    expect(live.tmpDir.length).toBeLessThanOrEqual(20);
    expect(live.root.startsWith("/tmp/")).toBe(true);
  });

  it("throws without a credentials file, and leaves no temp dir behind", () => {
    rmSync(join(fakeHome, ".claude/.credentials.json"));
    const before = new Set(readdirSync("/tmp"));
    expect(() => make()).toThrow(/no credentials file at .*\.credentials\.json/);
    const left = readdirSync("/tmp").filter((name) => !before.has(name));
    expect(left.filter((name) => /^(sbl-|sibyl-live-)/.test(name))).toEqual([]);
  });

  it("cleanup removes the temp root and TMPDIR, and is idempotent", () => {
    const live = make();
    writeFileSync(join(live.home, ".bash_profile"), "");
    writeFileSync(join(live.tmpDir, "x"), "x");
    live.cleanup();
    expect(existsSync(live.root)).toBe(false);
    expect(existsSync(live.tmpDir)).toBe(false);
    expect(() => live.cleanup()).not.toThrow();
    expect(existsSync(join(fakeHome, ".claude/.credentials.json"))).toBe(true);
  });

  it("registers cleanup on exit, SIGINT, SIGTERM and SIGHUP until it has run", () => {
    const events = ["exit", "SIGINT", "SIGTERM", "SIGHUP"] as const;
    const counts = () => events.map((event) => process.listenerCount(event));
    const before = counts();
    const live = make();
    expect(counts()).toEqual(before.map((n) => n + 1));
    live.cleanup();
    expect(counts()).toEqual(before);
  });

  /** Runs a process that makes a live home from the fake one, then ends it with `end`. */
  async function endChild(end: "exit" | NodeJS.Signals) {
    const code = [
      `import { makeLiveHome } from ${JSON.stringify(HELPER)};`,
      `const live = makeLiveHome({ realHome: ${JSON.stringify(fakeHome)}, env: {} });`,
      "console.log(JSON.stringify({ root: live.root, tmpDir: live.tmpDir }));",
      // Ends only when told, so the dirs can be seen to exist first.
      end === "exit"
        ? 'process.stdin.once("data", () => process.exit(0));'
        : "setInterval(() => {}, 1000);",
    ].join("\n");
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = new Promise((resolve) => child.on("exit", (_, sig) => resolve(sig)));
    const dirs = await new Promise<{ root: string; tmpDir: string }>((resolve, reject) => {
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
        if (out.includes("\n")) resolve(JSON.parse(out));
      });
      child.on("error", reject);
    });
    expect(existsSync(dirs.root)).toBe(true);
    if (end === "exit") child.stdin.write("end\n");
    else child.kill(end);
    return { ...dirs, signal: await exited };
  }

  it("cleans up when the process exits or is killed by SIGINT, SIGTERM or SIGHUP", async () => {
    const ends = ["exit", "SIGINT", "SIGTERM", "SIGHUP"] as const;
    const results = await Promise.all(ends.map(endChild));
    for (const [i, result] of results.entries()) {
      expect(existsSync(result.root), ends[i]).toBe(false);
      expect(existsSync(result.tmpDir), ends[i]).toBe(false);
      // The signal still ends the process, as it would have without the handler.
      expect(result.signal, ends[i]).toBe(ends[i] === "exit" ? null : ends[i]);
    }
  }, 30_000);
});

describe("realHome", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is the account's home dir, never $HOME", () => {
    vi.stubEnv("HOME", "/tmp/elsewhere");
    expect(realHome()).toBe(userInfo().homedir);
  });
});

describe("assertLiveEnv", () => {
  const real = "/home/someone";
  const live = {
    HOME: "/tmp/sibyl-live-abc/home",
    CLAUDE_CONFIG_DIR: "/tmp/sibyl-live-abc/home/.claude",
    TMPDIR: "/tmp/sbl-abcdef",
    PATH: "/usr/bin",
  };

  it("accepts an env whose Claude paths are all in a throwaway home", () => {
    expect(() => assertLiveEnv(live, real)).not.toThrow();
    expect(() => assertLiveEnv({ ...live, XDG_CONFIG_HOME: "/tmp/x" }, real)).not.toThrow();
  });

  it("refuses the real home, a missing or real config dir, and real XDG dirs", () => {
    expect(() => assertLiveEnv({ ...live, HOME: real }, real)).toThrow(/HOME/);
    expect(() => assertLiveEnv({ ...live, HOME: `${real}/` }, real)).toThrow(/HOME/);
    expect(() => assertLiveEnv({ ...live, HOME: undefined }, real)).toThrow(/HOME/);
    expect(() => assertLiveEnv({ ...live, CLAUDE_CONFIG_DIR: undefined }, real)).toThrow(
      /CLAUDE_CONFIG_DIR/,
    );
    expect(() => assertLiveEnv({ ...live, CLAUDE_CONFIG_DIR: `${real}/.claude` }, real)).toThrow(
      /CLAUDE_CONFIG_DIR/,
    );
    expect(() => assertLiveEnv({ ...live, XDG_CONFIG_HOME: `${real}/.config` }, real)).toThrow(
      /XDG_CONFIG_HOME/,
    );
  });

  it("refuses the env scrub and API-key auth", () => {
    for (const name of [
      "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
    ]) {
      expect(() => assertLiveEnv({ ...live, [name]: "1" }, real), name).toThrow(name);
    }
  });
});

describe("seedEnv", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses to build a seed env for the real home", () => {
    vi.stubEnv("HOME", realHome());
    expect(() => seedEnv()).toThrow(/real home/);
  });

  it("scrubs the parent's Claude Code variables inside a live home", () => {
    vi.stubEnv("HOME", "/tmp/sibyl-live-abc/home");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/tmp/sibyl-live-abc/home/.claude");
    for (const name of SCRUBBED_VARS) vi.stubEnv(name, "x");
    const env = seedEnv();
    for (const name of SCRUBBED_VARS) expect(Object.hasOwn(env, name), name).toBe(false);
    expect(env).toMatchObject({ SIBYL_INCARNATION: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  });
});

describe("startLiveSession", () => {
  let fakeHome: string;
  let repo: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), "sibyl-fake-home-"));
    mkdirSync(join(fakeHome, ".claude"));
    writeFileSync(join(fakeHome, ".claude/.credentials.json"), FAKE_CREDENTIALS);
    repo = mkdtempSync(join(tmpdir(), "sibyl-session-repo-"));
    initRepo(repo);
    commit(repo);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of [fakeHome, repo]) rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the real settings env block's keys out of this process's env, so out of every child's", () => {
    const settings = { env: { SIBYL_TEST_SECRET: "from-settings" } };
    writeFileSync(join(fakeHome, ".claude/settings.json"), JSON.stringify(settings));
    vi.stubEnv("SIBYL_TEST_SECRET", "inherited");
    const session = startLiveSession({ realHome: fakeHome, env: {}, repo });
    try {
      expect(Object.hasOwn(process.env, "SIBYL_TEST_SECRET")).toBe(false);
      expect(Object.hasOwn(seedEnv(), "SIBYL_TEST_SECRET")).toBe(false);
    } finally {
      session.end();
    }
    expect(process.env.SIBYL_TEST_SECRET).toBe("inherited");
  });

  it("points this process at the live home until end(), then restores it and checks the guard", () => {
    const before = { ...process.env };
    const session = startLiveSession({ realHome: fakeHome, env: {}, repo });
    try {
      const { live } = session;
      expect(process.env.HOME).toBe(live.home);
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(live.configDir);
      expect(process.env.TMPDIR).toBe(live.tmpDir);
      expect(() => assertLiveEnv(process.env, fakeHome)).not.toThrow();
      const report = session.end();
      expect(report[0]).toMatch(/^GUARD PASS/);
      expect(existsSync(live.root)).toBe(false);
      expect(existsSync(live.tmpDir)).toBe(false);
      expect(session.end()).toEqual([]);
    } finally {
      session.end();
    }
    for (const key of ["HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"]) {
      expect(process.env[key], key).toBe(before[key]);
    }
  });

  it("fails end() when the real home changed, and still restores the env and removes the home", () => {
    const home = process.env.HOME;
    const session = startLiveSession({ realHome: fakeHome, env: {}, repo });
    writeFileSync(join(fakeHome, ".bash_profile"), "");
    writeFileSync(join(repo, ".env"), "");
    expect(() => session.end()).toThrow(
      /GUARD FAILED\ncreated in real HOME: \.bash_profile\nrepo working tree changed/,
    );
    expect(process.env.HOME).toBe(home);
    expect(existsSync(session.live.root)).toBe(false);
  });

  it("warns loudly on stderr when a child refreshed the login in the credentials copy", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const quiet = startLiveSession({ realHome: fakeHome, env: {}, repo });
      quiet.end();
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).not.toContain("WARNING");
      const session = startLiveSession({ realHome: fakeHome, env: {}, repo });
      appendFileSync(join(session.live.configDir, ".credentials.json"), "refreshed");
      session.end();
      expect(stderr).toHaveBeenCalledWith(`${LOGIN_REFRESH_WARNING}\n`);
      expect(LOGIN_REFRESH_WARNING).toBe(
        "WARNING: a live child refreshed the Claude login in its temp copy. Your real login may " +
          "now be stale; if other Claude sessions report authentication errors, run /login.",
      );
    } finally {
      stderr.mockRestore();
    }
    // Never copied back.
    expect(readFileSync(join(fakeHome, ".claude/.credentials.json"), "utf8")).toBe(
      FAKE_CREDENTIALS,
    );
  });
});

describe("makeLiveHome with a persistent root", () => {
  let fakeHome: string;
  let base: string;
  let made: LiveHome[];

  const make = (root: string, env: NodeJS.ProcessEnv = {}) => {
    const live = makeLiveHome({ realHome: fakeHome, env, root });
    made.push(live);
    return live;
  };
  const source = () => join(fakeHome, ".claude/.credentials.json");

  beforeEach(() => {
    fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-fake-home-")));
    mkdirSync(join(fakeHome, ".claude"));
    writeFileSync(source(), FAKE_CREDENTIALS, { mode: 0o644 });
    // Where persistent roots go in these tests: outside the fake real home, removed afterwards.
    base = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-roots-")));
    made = [];
  });

  afterEach(() => {
    for (const live of made) live.cleanup();
    for (const dir of [fakeHome, base]) rmSync(dir, { recursive: true, force: true });
  });

  it("with a root, a second home reuses it and keeps what the first left; cleanup keeps the root and removes TMPDIR", () => {
    const root = join(base, "run-1", "live");
    const first = make(root);
    expect(first.kept).toBe(true);
    expect(first.root).toBe(root);
    expect(first.home).toBe(join(root, "home"));
    expect(first.configDir).toBe(join(root, "home", ".claude"));
    expect(first.tmpDir).toMatch(/^\/tmp\/sbl-[A-Za-z0-9]{6}$/);
    for (const dir of [root, first.home, first.configDir, first.tmpDir]) {
      expect(mode(dir), dir).toBe(0o700);
    }
    const transcript = join(first.configDir, "projects", "-ws", "s1.jsonl");
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, "{}\n");
    first.cleanup();
    expect(existsSync(first.tmpDir)).toBe(false);
    expect(readFileSync(transcript, "utf8")).toBe("{}\n");

    const second = make(root);
    expect(second.configDir).toBe(first.configDir);
    expect(second.tmpDir).not.toBe(first.tmpDir);
    expect(readFileSync(transcript, "utf8")).toBe("{}\n");
    second.cleanup();
    expect(existsSync(second.tmpDir)).toBe(false);
    expect(existsSync(root)).toBe(true);
    expect(existsSync(transcript)).toBe(true);
    const temp = makeLiveHome({ realHome: fakeHome, env: {} });
    made.push(temp);
    expect(temp.kept).toBe(false);
  });

  it("with a root, the credentials copy is replaced with the current source each time, mode 0600", () => {
    const root = join(base, "live");
    const first = make(root);
    const copy = join(first.configDir, ".credentials.json");
    expect(readFileSync(copy, "utf8")).toBe(FAKE_CREDENTIALS);
    expect(mode(copy)).toBe(0o600);
    // A child refreshed the copy; meanwhile the user logged in again in the real config dir.
    writeFileSync(copy, "REFRESHED-IN-COPY");
    writeFileSync(source(), "NEW-SOURCE");
    first.cleanup();

    const second = make(root);
    expect(readFileSync(copy, "utf8")).toBe("NEW-SOURCE");
    expect(mode(copy)).toBe(0o600);
    expect(second.credentialsChanged()).toBe(false);
    second.cleanup();

    // A link planted where the copy goes is replaced, never written through.
    const target = join(base, "elsewhere");
    symlinkSync(target, copy);
    make(root);
    expect(lstatSync(copy).isSymbolicLink()).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(source(), "utf8")).toBe("NEW-SOURCE");
  });

  it("with a root, cleanup also deletes the credentials copy: none lingers between processes (Q5)", () => {
    const live = make(join(base, "live"));
    const copy = join(live.configDir, ".credentials.json");
    expect(existsSync(copy)).toBe(true);
    live.cleanup();
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(live.configDir)).toBe(true);
    expect(readFileSync(source(), "utf8")).toBe(FAKE_CREDENTIALS);
  });

  it("cleanup never unlinks through a link planted in place of the home after the copy, and says so (m3)", () => {
    const live = make(join(base, "live"));
    rmSync(live.home, { recursive: true });
    symlinkSync(fakeHome, live.home);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      live.cleanup();
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toMatch(
        /WARNING: left the live credentials copy .*: .* is no longer a plain directory of ours/,
      );
    } finally {
      stderr.mockRestore();
    }
    expect(readFileSync(source(), "utf8")).toBe(FAKE_CREDENTIALS);
    expect(existsSync(live.tmpDir)).toBe(false);
  });

  it("never deletes the real credentials source: not as the copy's target, not at cleanup (m2)", () => {
    // The parent's config dir is the live one itself: the copy would replace its own source.
    const root = join(base, "self");
    mkdirSync(join(root, "home/.claude"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "home/.claude/.credentials.json"), "SOURCE");
    expect(() => make(root, { CLAUDE_CONFIG_DIR: join(root, "home/.claude") })).toThrow(
      /the credentials copy would replace its own source/,
    );
    expect(readFileSync(join(root, "home/.claude/.credentials.json"), "utf8")).toBe("SOURCE");
    // The copy swapped for a link to the source after it was made: left, with a warning.
    const live = make(join(base, "live"));
    const copy = join(live.configDir, ".credentials.json");
    rmSync(copy);
    symlinkSync(source(), copy);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      live.cleanup();
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toMatch(
        /WARNING: left the live credentials copy .*: it resolves to the real credentials/,
      );
    } finally {
      stderr.mockRestore();
    }
    expect(lstatSync(copy).isSymbolicLink()).toBe(true);
    expect(readFileSync(source(), "utf8")).toBe(FAKE_CREDENTIALS);
  });

  it("refuses a relative root, one inside the real home, and a symlinked root", () => {
    const before = new Set(readdirSync("/tmp"));
    const homeBefore = tree(fakeHome);
    expect(() => make("relative/live")).toThrow(/live root is not absolute: relative\/live/);
    expect(() => make(join(fakeHome, "live"))).toThrow(/live root is inside the real home/);
    expect(() => make(fakeHome)).toThrow(/live root is inside the real home/);
    // Through a symlinked parent, the real path is in the real home.
    symlinkSync(fakeHome, join(base, "to-home"));
    expect(() => make(join(base, "to-home", "live"))).toThrow(/live root is inside the real home/);
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    expect(() => make(join(base, "link"))).toThrow(/live root is a symlink/);
    writeFileSync(join(base, "file"), "");
    expect(() => make(join(base, "file"))).toThrow(/live root is not a directory/);
    // A dir another user owns (root owns /usr).
    expect(() => make("/usr")).toThrow(/live root is owned by uid 0/);
    // A home or config dir planted as a link is refused too.
    mkdirSync(join(base, "planted"));
    symlinkSync(fakeHome, join(base, "planted", "home"));
    expect(() => make(join(base, "planted"))).toThrow(/is a symlink/);
    expect(readdirSync(join(base, "real"))).toEqual([]);
    expect(tree(fakeHome)).toEqual(homeBefore);
    const left = readdirSync("/tmp").filter((name) => !before.has(name));
    expect(left.filter((name) => /^(sbl-|sibyl-live-)/.test(name))).toEqual([]);
  });

  it("creates a missing root 0700, and tightens an existing one that others can open", () => {
    const fresh = join(base, "a", "b", "live");
    make(fresh);
    expect(mode(fresh)).toBe(0o700);
    const open = join(base, "open");
    mkdirSync(open, { mode: 0o755 });
    make(open);
    expect(mode(open)).toBe(0o700);
  });

  /** Runs a process that makes a live home in `root`, then ends it with `end`. */
  async function endChild(root: string, end: "exit" | NodeJS.Signals) {
    const code = [
      `import { makeLiveHome } from ${JSON.stringify(HELPER)};`,
      `const live = makeLiveHome({ realHome: ${JSON.stringify(fakeHome)}, env: {}, root: ${JSON.stringify(root)} });`,
      "console.log(JSON.stringify({ configDir: live.configDir, tmpDir: live.tmpDir }));",
      end === "exit"
        ? 'process.stdin.once("data", () => process.exit(0));'
        : "setInterval(() => {}, 1000);",
    ].join("\n");
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = new Promise((resolve) => child.on("exit", (_, sig) => resolve(sig)));
    const dirs = await new Promise<{ configDir: string; tmpDir: string }>((resolve, reject) => {
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
        if (out.includes("\n")) resolve(JSON.parse(out));
      });
      child.on("error", reject);
    });
    expect(existsSync(join(dirs.configDir, ".credentials.json"))).toBe(true);
    if (end === "exit") child.stdin.write("end\n");
    else child.kill(end);
    return { ...dirs, signal: await exited };
  }

  it("with a root, exit, SIGINT, SIGTERM and SIGHUP remove TMPDIR and the credentials copy and keep the root", async () => {
    const ends = ["exit", "SIGINT", "SIGTERM", "SIGHUP"] as const;
    const results = await Promise.all(ends.map((end) => endChild(join(base, end), end)));
    for (const [i, result] of results.entries()) {
      expect(existsSync(result.tmpDir), ends[i]).toBe(false);
      expect(existsSync(join(result.configDir, ".credentials.json")), ends[i]).toBe(false);
      expect(existsSync(result.configDir), ends[i]).toBe(true);
      expect(result.signal, ends[i]).toBe(ends[i] === "exit" ? null : ends[i]);
    }
  }, 30_000);
});

describe("startLiveSession with a root", () => {
  let fakeHome: string;
  let base: string;
  let repo: string;

  beforeEach(() => {
    fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-fake-home-")));
    mkdirSync(join(fakeHome, ".claude/projects"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude/.credentials.json"), FAKE_CREDENTIALS);
    base = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-roots-")));
    repo = mkdtempSync(join(tmpdir(), "sibyl-session-repo-"));
    initRepo(repo);
    commit(repo);
  });

  afterEach(() => {
    for (const dir of [fakeHome, base, repo]) rmSync(dir, { recursive: true, force: true });
  });

  /** The project dir name Claude Code gives a cwd: every non-alphanumeric character becomes `-`. */
  const slug = (dir: string) => dir.replaceAll(/[^A-Za-z0-9]/g, "-");

  it("end() keeps the root, removes TMPDIR and the credentials copy, and passes the guard", () => {
    const root = join(base, "run", "live");
    const session = startLiveSession({ realHome: fakeHome, env: {}, repo, root });
    const { live } = session;
    expect(process.env.HOME).toBe(live.home);
    expect(live.kept).toBe(true);
    expect(session.end()[0]).toMatch(/^GUARD PASS/);
    expect(existsSync(root)).toBe(true);
    expect(existsSync(live.tmpDir)).toBe(false);
    expect(existsSync(join(live.configDir, ".credentials.json"))).toBe(false);
  });

  it("startLiveSession watches extraLiveDirs: a real project dir named after one fails end()", () => {
    const benchRoot = join(base, "bench-run");
    const leak = join(fakeHome, ".claude/projects", `${slug(benchRoot)}-ws-q-C`);
    const unwatched = startLiveSession({
      realHome: fakeHome,
      env: {},
      repo,
      root: join(benchRoot, "live"),
    });
    mkdirSync(leak);
    expect(unwatched.end()[0]).toMatch(/^GUARD PASS/);
    rmSync(leak, { recursive: true });

    const session = startLiveSession({
      realHome: fakeHome,
      env: {},
      repo,
      root: join(benchRoot, "live"),
      extraLiveDirs: [benchRoot],
    });
    mkdirSync(leak);
    expect(() => session.end()).toThrow(
      new RegExp(`project dirs in the real Claude config dir: ${slug(benchRoot)}-ws-q-C`),
    );
  });

  it("check() runs the guard mid-session and leaves the session running", () => {
    const session = startLiveSession({ realHome: fakeHome, env: {}, repo, root: join(base, "l") });
    try {
      expect(session.check()[0]).toMatch(/^GUARD PASS/);
      expect(process.env.HOME).toBe(session.live.home);
      expect(existsSync(session.live.tmpDir)).toBe(true);
      writeFileSync(join(fakeHome, ".npmrc"), "");
      expect(() => session.check()).toThrow(/GUARD FAILED\ncreated in real HOME: \.npmrc/);
      expect(process.env.HOME).toBe(session.live.home);
      rmSync(join(fakeHome, ".npmrc"));
      expect(session.check()[0]).toMatch(/^GUARD PASS/);
    } finally {
      session.end();
    }
  });
});

describe("removeLiveRoot", () => {
  let fakeHome: string;
  let base: string;

  beforeEach(() => {
    fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-fake-home-")));
    writeFileSync(join(fakeHome, ".bashrc"), "# rc\n");
    base = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-roots-")));
  });

  afterEach(() => {
    for (const dir of [fakeHome, base]) rmSync(dir, { recursive: true, force: true });
  });

  it("removeLiveRoot deletes the root and refuses one inside the real home", () => {
    const root = join(base, "run");
    mkdirSync(join(root, "live/home/.claude/projects"), { recursive: true });
    writeFileSync(join(root, "live/home/.claude/projects/s.jsonl"), "{}");
    removeLiveRoot(root, fakeHome);
    expect(existsSync(root)).toBe(false);

    const homeBefore = tree(fakeHome);
    const inside = join(fakeHome, "run");
    mkdirSync(inside);
    expect(() => removeLiveRoot(inside, fakeHome)).toThrow(
      /refusing to remove .*: inside the real home/,
    );
    expect(() => removeLiveRoot(fakeHome, fakeHome)).toThrow(/inside the real home/);
    // A root that holds the real home would take it along.
    expect(() => removeLiveRoot(dirname(fakeHome), fakeHome)).toThrow(/holds the real home/);
    expect(() => removeLiveRoot("/", fakeHome)).toThrow(/holds the real home/);
    expect(() => removeLiveRoot("run", fakeHome)).toThrow(/not absolute/);
    symlinkSync(fakeHome, join(base, "to-home"));
    expect(() => removeLiveRoot(join(base, "to-home"), fakeHome)).toThrow(/symlink/);
    expect(() => removeLiveRoot(join(base, "to-home", "run"), fakeHome)).toThrow(
      /inside the real home/,
    );
    rmSync(inside, { recursive: true });
    expect(tree(fakeHome)).toEqual(homeBefore);
    // A root that is already gone is fine.
    expect(() => removeLiveRoot(join(base, "gone"), fakeHome)).not.toThrow();
  });
});
