import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commit, initRepo } from "./git-repo";
import { GUARD_ALLOWLIST, guardAllowlist, startGuard } from "./live-guard";

describe("startGuard", () => {
  let tmp: string;
  let home: string;
  let repo: string;
  let worktree: string;

  const guard = (liveDirs: string[] = []) =>
    startGuard({ realHome: home, repo, realConfigDir: join(home, ".claude"), liveDirs });

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-guard-")));
    // A fake real home and a repository with a second worktree: nothing real is watched.
    home = join(tmp, "home");
    mkdirSync(join(home, ".claude/projects"), { recursive: true });
    mkdirSync(join(home, "docs"));
    writeFileSync(join(home, "notes.txt"), "a");
    writeFileSync(join(home, ".bash_history"), "ls\n");
    repo = join(tmp, "repo");
    mkdirSync(repo);
    initRepo(repo);
    writeFileSync(join(repo, ".gitignore"), "ignored/\n");
    commit(repo);
    worktree = join(tmp, "wt");
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "wt", worktree], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "pipe",
    });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("passes when nothing changed, and says what it watched", () => {
    const lines = guard().check();
    expect(lines[0]).toMatch(/^GUARD PASS/);
    expect(lines.join("\n")).toContain("2 worktrees");
  });

  it("fails on an entry created in the real home", () => {
    const g = guard();
    writeFileSync(join(home, ".bash_profile"), "");
    expect(() => g.check()).toThrow(/created in real HOME: \.bash_profile/);
  });

  it("fails on an entry removed from the real home", () => {
    const g = guard();
    rmSync(join(home, "notes.txt"));
    expect(() => g.check()).toThrow(/removed from real HOME: notes\.txt/);
  });

  it("fails on a changed regular file outside the allowlist", () => {
    const g = guard();
    appendFileSync(join(home, "notes.txt"), "more");
    expect(() => g.check()).toThrow(/changed in real HOME: notes\.txt/);
  });

  it("only notes a changed directory outside the allowlist: tools change their state dirs", () => {
    const g = guard();
    writeFileSync(join(home, "docs/cache-entry"), "x");
    const lines = g.check();
    expect(lines[0]).toMatch(/^GUARD PASS/);
    expect(lines).toContain("note: changed directories in real HOME (contents not watched): docs");
  });

  it("fails when an allowlisted entry changes type (m4)", () => {
    const g = guard();
    rmSync(join(home, ".bash_history"));
    mkdirSync(join(home, ".bash_history"));
    expect(() => g.check()).toThrow(/changed in real HOME: \.bash_history/);
  });

  it("fails when an entry changes type, a directory included", () => {
    const g = guard();
    rmSync(join(home, "notes.txt"));
    mkdirSync(join(home, "notes.txt"));
    rmSync(join(home, "docs"), { recursive: true });
    writeFileSync(join(home, "docs"), "");
    expect(() => g.check()).toThrow(/changed in real HOME: docs, notes\.txt/);
  });

  it("only notes a changed allowlisted entry", () => {
    expect(GUARD_ALLOWLIST).toEqual([
      ".claude",
      ".claude.json",
      ".claude.json.backup",
      ".bash_history",
      ".sibyl",
      ".lesshst",
      ".viminfo",
    ]);
    const g = guard();
    appendFileSync(join(home, ".bash_history"), "pwd\n");
    mkdirSync(join(home, ".claude/session-env"));
    const lines = g.check();
    expect(lines[0]).toMatch(/^GUARD PASS/);
    expect(lines).toContain(
      "note: changed by other live sessions (allowlisted): .bash_history, .claude",
    );
  });

  it("also only notes a changed file named in SIBYL_GUARD_ALLOW", () => {
    writeFileSync(join(home, ".toolstate"), "a");
    vi.stubEnv("SIBYL_GUARD_ALLOW", " .toolstate , nested/dir,,");
    try {
      expect(guardAllowlist()).toEqual([...GUARD_ALLOWLIST, ".toolstate"]);
      const g = guard();
      appendFileSync(join(home, ".toolstate"), "b");
      expect(g.check()).toContain("note: changed by other live sessions (allowlisted): .toolstate");
    } finally {
      vi.unstubAllEnvs();
    }
    const strict = guard();
    appendFileSync(join(home, ".toolstate"), "c");
    expect(() => strict.check()).toThrow(/changed in real HOME: \.toolstate/);
  });

  it("fails on a change in any worktree of the repository, but not under node_modules", () => {
    const quiet = guard();
    mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules/.bin/tool"), "");
    mkdirSync(join(worktree, "sub/node_modules"), { recursive: true });
    writeFileSync(join(worktree, "sub/node_modules/x"), "");
    expect(quiet.check()[0]).toMatch(/^GUARD PASS/);
    const g = guard();
    writeFileSync(join(worktree, ".env"), "");
    expect(() => g.check()).toThrow(/repo working tree changed: .*\/wt\n\s+\+ \?\? \.env/);
    const h = guard();
    mkdirSync(join(repo, "ignored"));
    writeFileSync(join(repo, "ignored/x"), "");
    expect(() => h.check()).toThrow(/\+ !! ignored\/x/);
  });

  it("ignores the controller's .superpowers/ scratch dir at a worktree's top, and nothing else (m8)", () => {
    // Ignored or not, a ledger the controller writes during a run is not the run's change.
    writeFileSync(join(repo, ".gitignore"), "ignored/\n.superpowers/\n");
    commit(repo);
    const quiet = guard();
    mkdirSync(join(repo, ".superpowers/sdd/run"), { recursive: true });
    writeFileSync(join(repo, ".superpowers/sdd/run/progress.md"), "ledger\n");
    mkdirSync(join(worktree, ".superpowers"), { recursive: true });
    writeFileSync(join(worktree, ".superpowers/notes.md"), "untracked, not ignored there\n");
    expect(quiet.check()[0]).toMatch(/^GUARD PASS/);
    // Only at the top: the same name deeper down, or a look-alike at the top, still fails.
    const deeper = guard();
    mkdirSync(join(worktree, "sub/.superpowers"), { recursive: true });
    writeFileSync(join(worktree, "sub/.superpowers/x"), "");
    expect(() => deeper.check()).toThrow(/\+ \?\? sub\/\.superpowers\/x/);
    const alike = guard();
    writeFileSync(join(worktree, ".superpowers-x"), "");
    expect(() => alike.check()).toThrow(/\+ \?\? \.superpowers-x/);
  });

  it("refuses to start when a worktree's git status fails: it would watch nothing", () => {
    writeFileSync(join(repo, ".git/index"), "not an index");
    expect(() => guard()).toThrow(/guard cannot start: git status failed in .*\/repo/);
  });

  it("fails when a worktree's git status that worked at the start fails at the check", () => {
    const g = guard();
    writeFileSync(join(repo, ".git/index"), "not an index");
    expect(() => g.check()).toThrow(/GUARD FAILED\ngit status failed in .*\/repo/);
  });

  it("skips a worktree whose dir is gone, and says so", () => {
    rmSync(worktree, { recursive: true });
    const lines = guard().check();
    expect(lines[0]).toMatch(/^GUARD PASS: .* 1 worktrees unchanged/);
    expect(lines[0]).toContain(`skipped 1 missing worktree(s): ${worktree}`);
    const g = guard();
    writeFileSync(join(repo, "x"), "");
    expect(() => g.check()).toThrow(`skipped 1 missing worktree(s): ${worktree}`);
  });

  it("fails when a live dir's Claude project dir appears in the real config dir", () => {
    const live = "/tmp/sbl-abc123";
    const g = guard([live]);
    mkdirSync(join(home, ".claude/projects/-tmp-sbl-abc123-sibyl-live-x"));
    expect(() => g.check()).toThrow(/project dirs in the real Claude config dir: -tmp-sbl-abc123/);
  });

  it("reports every failure at once", () => {
    const g = guard();
    writeFileSync(join(home, ".profile"), "");
    appendFileSync(join(home, "notes.txt"), "b");
    writeFileSync(join(repo, "package.json"), "");
    let message = "";
    try {
      g.check();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^GUARD FAILED/);
    expect(message).toContain("created in real HOME: .profile");
    expect(message).toContain("changed in real HOME: notes.txt");
    expect(message).toContain("+ ?? package.json");
  });
});
