import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectSandbox } from "../../src/isolation/sandbox";

describe("detectSandbox", () => {
  let bin: string;

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "sibyl-sandbox-"));
  });

  afterEach(() => {
    rmSync(bin, { recursive: true, force: true });
  });

  function tool(name: string, mode = 0o755): void {
    writeFileSync(join(bin, name), "#!/bin/sh\n");
    chmodSync(join(bin, name), mode);
  }

  it("is available on Linux when bwrap and socat are executable on PATH", () => {
    tool("bwrap");
    tool("socat");
    expect(detectSandbox({ PATH: `/nonexistent:${bin}` }, "linux")).toEqual({
      available: true,
      reason: null,
    });
  });

  it("names the missing tool", () => {
    tool("bwrap");
    expect(detectSandbox({ PATH: bin }, "linux")).toEqual({
      available: false,
      reason: "socat not installed",
    });
    rmSync(join(bin, "bwrap"));
    tool("socat");
    expect(detectSandbox({ PATH: bin }, "linux")).toEqual({
      available: false,
      reason: "bubblewrap not installed",
    });
  });

  it("does not count a file that is not executable", () => {
    tool("bwrap");
    tool("socat", 0o644);
    expect(detectSandbox({ PATH: bin }, "linux").reason).toBe("socat not installed");
  });

  it("finds nothing with no PATH", () => {
    expect(detectSandbox({}, "linux").reason).toBe("bubblewrap not installed");
  });

  it("is available on macOS and unsupported elsewhere", () => {
    expect(detectSandbox({}, "darwin")).toEqual({ available: true, reason: null });
    expect(detectSandbox({}, "win32")).toEqual({
      available: false,
      reason: "sandbox not supported on win32",
    });
  });
});
