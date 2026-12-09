import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitsSince, gitHead, gitToplevel } from "../../src/core/git";
import { commit, initRepo } from "../helpers/git-repo";

describe("git", () => {
  let tmp: string;
  let repo: string;
  let outside: string;

  beforeEach(() => {
    // realpath: git reports resolved paths, and some temp dirs sit behind a symlink.
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-git-")));
    repo = join(tmp, "repo");
    outside = join(tmp, "outside");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(outside);
    initRepo(repo);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("gitToplevel finds the repository root from a subdirectory", () => {
    expect(gitToplevel(join(repo, "src"))).toBe(repo);
  });

  it("gitHead returns the commit HEAD points at", () => {
    commit(repo);
    const head = commit(repo);
    expect(gitHead(repo)).toBe(head);
  });

  it("gitHead is null for a repository with no commits", () => {
    expect(gitHead(repo)).toBeNull();
  });

  it("commitsSince counts the commits made after the given one", () => {
    const first = commit(repo);
    commit(repo);
    const head = commit(repo);
    expect(commitsSince(repo, first)).toBe(2);
    expect(commitsSince(repo, head)).toBe(0);
  });

  it("commitsSince is null for a commit the repository does not have", () => {
    commit(repo);
    expect(commitsSince(repo, "0123456789abcdef0123456789abcdef01234567")).toBeNull();
  });

  it("commitsSince never reads a commit as an option", () => {
    commit(repo);
    // Read as an option, this would make git write the file `written..HEAD`.
    const output = join(tmp, "written");
    expect(commitsSince(repo, `--output=${output}`)).toBeNull();
    expect(existsSync(`${output}..HEAD`)).toBe(false);
  });

  it("returns null outside a repository and for a missing directory", () => {
    const missing = join(tmp, "missing");
    for (const dir of [outside, missing]) {
      expect(gitToplevel(dir)).toBeNull();
      expect(gitHead(dir)).toBeNull();
      expect(commitsSince(dir, "0123456789abcdef0123456789abcdef01234567")).toBeNull();
    }
  });
});
