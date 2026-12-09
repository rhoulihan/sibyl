import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { indexDbPath } from "../../src/core/paths";
import { openDb } from "../../src/index/db";

const modeOf = (path: string) => statSync(path).mode & 0o777;

describe("openDb", () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "sibyl-db-"));
    home = join(tmp, "sibyl-home");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("creates the data home and the index readable by this user only", () => {
    const db = openDb(indexDbPath(home));
    db.exec("INSERT INTO pending (id, json, created_at) VALUES ('p', '{}', 'now')");

    expect(modeOf(home)).toBe(0o700);
    for (const file of ["index.db", "index.db-wal", "index.db-shm"]) {
      const path = join(home, file);
      expect(existsSync(path), file).toBe(true);
      expect(modeOf(path), file).toBe(0o600);
    }
    db.close();
  });

  it("tightens a data home and an index that others can read", () => {
    mkdirSync(home, { mode: 0o755 });
    chmodSync(home, 0o755);
    openDb(indexDbPath(home)).close();
    chmodSync(indexDbPath(home), 0o644);

    const db = openDb(indexDbPath(home));

    expect(modeOf(home)).toBe(0o700);
    expect(modeOf(indexDbPath(home))).toBe(0o600);
    db.close();
  });
});
