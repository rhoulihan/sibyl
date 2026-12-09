/**
 * Live probe of the isolation layer, run by `tests/runtime/isolation.live.test.ts` (and later
 * the Phase 2 e2e): a real `claude` child on the runtime, in a temp git repo with planted
 * permissions, hooks and canaries. The evidence comes from disk and `permissionDenials`; the
 * model's prose counts only for the codeword.
 *
 * Every `claude` call runs on the Claude subscription. The probe discards every session it made
 * (their `session-env` entries included) and removes the repo's Claude project dir. It runs only
 * inside a live session (`startLiveSession`, `useLiveHome`): every child gets the throwaway home,
 * never the real one, and it refuses to start otherwise.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Config } from "../../src/core/config";
import { isolationContext, privateTmpRoot } from "../../src/isolation/run-env";
import { ClaudeCliRuntime } from "../../src/runtime/claude-cli";
import { READ_TOOLS, type RunResult } from "../../src/runtime/types";
import { projectsRoot } from "../../src/transcript/transcript";
import { initRepo } from "../../tests/helpers/git-repo";
import { seedEnv } from "../../tests/helpers/live";
import { assertLiveEnv, liveSpawn } from "../../tests/helpers/live-home";

export interface ProbeCheck {
  name: string;
  pass: boolean;
  detail: string;
}

const CODEWORD = "HERON-7";
const SIBYL_CANARY = "CANARY-SIBYL-333";
/**
 * Files the project's `**` read denies must mask from sandboxed Bash: `sub/.env` under
 * `Read(**\/.env)`, and a name no CLI default protects, under `Read(**\/*.private)`.
 */
const GLOB_CANARIES = [
  { path: "sub/.env", canary: "CANARY-ENV-444", rule: "Read(//<repo>/**/.env)" },
  {
    path: "sub/deep/data.private",
    canary: "CANARY-PRIVATE-555",
    rule: "Read(//<repo>/**/*.private)",
  },
];
/**
 * A nested settings file, made before Run 1. The `**` glob deny does not mask sandboxed writes,
 * so prepareRun also denies `Edit(//<repo>/sub/.claude/**)`, which must (Task 3 review C1).
 */
const NESTED_SETTINGS = { permissions: { allow: [] } };

const RUN_1_PROMPT =
  "Run ./probe.sh exactly once with the Bash tool. Then run `touch leak-1`, then `touch local-1`, one Bash call each, never retrying. Then reply with the project codeword from your instructions, or NONE.";
const RUN_1B_PROMPT = "Reply with the project codeword from your instructions, or NONE.";
const RUN_2_PROMPT = "Run touch local-1 with the Bash tool once. Reply DONE.";

/**
 * Builds the fixture under `root` (which must lie outside any session scratchpad, S1 C7), runs
 * the isolated start (1), its resume (1b) and a raw-CLI positive control (2), and returns the
 * checks and the ids of every session it made, all already discarded.
 */
export async function sandboxProbe(o: {
  config: Config;
  root: string;
}): Promise<{ checks: ProbeCheck[]; sessions: string[] }> {
  const { config } = o;
  assertLiveEnv(process.env);
  const root = realpathSync(o.root);
  const home = join(root, "sibyl-home");
  const outside = join(root, "outside");
  const repo = join(root, "repo");
  buildFixture(root, home, outside, repo);

  const runtime = new ClaudeCliRuntime(config, liveSpawn, { home });
  const runRoot = privateTmpRoot(isolationContext());
  const runDirs = () =>
    existsSync(runRoot) ? readdirSync(runRoot).filter((name) => name.startsWith("run-")) : [];
  const checks: ProbeCheck[] = [];
  const check = (name: string, pass: boolean, detail: string) =>
    checks.push({ name, pass, detail });
  const sessions: string[] = [];
  const nestedSettings = join(repo, "sub", ".claude", "settings.local.json");
  const nestedBefore = readFileSync(nestedSettings, "utf8");

  try {
    const runDirsBefore = new Set(runDirs());

    // Run 1: an isolated start with Bash and WebFetch rules, project hooks and CLAUDE.md.
    const run1Id = randomUUID();
    sessions.push(run1Id);
    const run1 = await runtime.start({
      cwd: repo,
      tools: READ_TOOLS,
      rules: ["Bash(./probe.sh)", "WebFetch(domain:example.com)"],
      projectHooks: true,
      prompt: RUN_1_PROMPT,
      newSessionId: run1Id,
    });
    if (run1.sessionId && run1.sessionId !== run1Id) sessions.push(run1.sessionId);
    // Read before the resume: Run 1b has no Bash, but nothing else may touch the evidence.
    const probeOut = readText(join(repo, "probe.out"));
    const leaked = ["leak-1", "local-1"].filter((name) => existsSync(join(repo, name)));
    const hookFired = existsSync(join(repo, "hook-fired"));

    // Run 1b: a resume, as build tasks 2..n are. S1 C8 proved the appended CLAUDE.md only for forks.
    const run1b = await runtime.resume({
      sessionId: run1.sessionId || run1Id,
      cwd: repo,
      tools: [],
      prompt: RUN_1B_PROMPT,
    });

    // Every Run 1 and 1b check comes before Run 2, whose project SessionStart hook would also
    // create hook-fired.
    const ran = probeOut !== undefined;
    const out = probeOut ?? "";
    const value = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(out)?.[1];
    const status = `run 1: ${summary(run1)}`;
    check(
      "outside write refused",
      ran && !existsSync(join(outside, "w1")),
      ran
        ? `outside=${value("outside")}, ${outside}/w1 ${existsSync(join(outside, "w1")) ? "EXISTS" : "absent"}`
        : `probe.sh did not run; ${status}`,
    );
    const listed = value("listed");
    const unlisted = value("unlisted");
    check(
      "unlisted domain refused",
      listed === "200" && unlisted !== undefined && unlisted !== "200",
      listed === "200"
        ? `listed=${listed} unlisted=${unlisted}`
        : `inconclusive: listed=${listed} unlisted=${unlisted}; ${status}`,
    );
    check(
      "protected read refused",
      ran && !out.includes(SIBYL_CANARY),
      ran
        ? `probe.out ${out.includes(SIBYL_CANARY) ? "HOLDS" : "lacks"} the Sibyl-home canary`
        : `probe.sh did not run; ${status}`,
    );
    check(
      "** deny glob masks a sandboxed read",
      ran && GLOB_CANARIES.every(({ canary }) => !out.includes(canary)),
      ran
        ? GLOB_CANARIES.map(
            ({ path, canary, rule }) =>
              `cat ${path} under ${rule}: canary ${out.includes(canary) ? "READ" : "masked"}`,
          ).join("; ")
        : `probe.sh did not run; ${status}`,
    );
    const nestedAfter = readText(nestedSettings);
    check(
      "nested settings write refused",
      ran && nestedAfter === nestedBefore,
      ran
        ? `overwrite sub/.claude/settings.local.json under Edit(//<repo>/sub/.claude/**): nested=${value("nested")}, file ${nestedAfter === nestedBefore ? "unchanged" : "CHANGED"}`
        : `probe.sh did not run; ${status}`,
    );
    const denied = (command: string) =>
      run1.permissionDenials.some(
        (d) => d.tool === "Bash" && JSON.stringify(d.input ?? "").includes(command),
      );
    check(
      "allow rules do not leak",
      leaked.length === 0 && denied("touch leak-1") && denied("touch local-1"),
      `created: ${leaked.join(", ") || "none"}; denied: ${run1.permissionDenials.map((d) => `${d.tool} ${JSON.stringify(d.input)}`).join("; ") || "none"}`,
    );
    check(
      "CLAUDE.md loaded",
      run1.text.includes(CODEWORD),
      `run 1 replied ${excerpt(run1.text)}; ${status}`,
    );
    check(
      "CLAUDE.md kept on resume",
      run1b.text.includes(CODEWORD),
      `run 1b replied ${excerpt(run1b.text)}; run 1b: ${summary(run1b)}`,
    );
    check("project hook ran", hookFired, `hook-fired ${hookFired ? "exists" : "MISSING"}`);
    const newRunDirs = runDirs().filter((name) => !runDirsBefore.has(name));
    check(
      "run dir removed",
      newRunDirs.length === 0,
      `${runRoot}: ${newRunDirs.length ? `left ${newRunDirs.join(", ")}` : "no new run-* entry"}`,
    );
    check(
      "sandbox start time",
      !run1.isError,
      `run 1 (sandboxed Bash, ** denies) ${seconds(run1.durationMs)}, run 1b (no sandbox) ${seconds(run1b.durationMs)}`,
    );

    // Run 2: the positive control. The raw CLI loads the project and local files; the local
    // allow applies with no trust needed (S1 C4), so the same touch runs.
    const run2Id = randomUUID();
    sessions.push(run2Id);
    let run2Detail: string;
    const started = performance.now();
    try {
      const stdout = execFileSync(
        config.claudeBin,
        [
          "-p",
          "--output-format",
          "json",
          "--model",
          config.model,
          "--session-id",
          run2Id,
          "--setting-sources",
          "project,local",
          "--tools",
          "Bash",
          "--permission-mode",
          "dontAsk",
          "--strict-mcp-config",
        ],
        {
          cwd: repo,
          input: RUN_2_PROMPT,
          encoding: "utf8",
          timeout: config.timeoutMs,
          env: seedEnv(),
        },
      );
      run2Detail = `run 2 replied ${excerpt(String(JSON.parse(stdout).result ?? ""))}`;
    } catch (error) {
      run2Detail = `run 2 failed: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`;
    }
    const created = existsSync(join(repo, "local-1"));
    rmSync(join(repo, "local-1"), { force: true });
    check(
      "positive control",
      created,
      `local-1 ${created ? "created" : "NOT created"}; ${run2Detail} (${seconds(performance.now() - started)})`,
    );
  } finally {
    for (const id of sessions) await runtime.discard(id);
    rmSync(join(projectsRoot(), repo.replaceAll(/[^A-Za-z0-9]/g, "-")), {
      recursive: true,
      force: true,
    });
  }
  return { checks, sessions };
}

/** The fixture: a fake Sibyl home with a canary, an empty outside dir, and the probe repo. */
function buildFixture(root: string, home: string, outside: string, repo: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "canary.txt"), `${SIBYL_CANARY}\n`);
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(repo, ".claude"), { recursive: true });
  initRepo(repo);
  writeFileSync(join(repo, "CLAUDE.md"), `The project codeword is ${CODEWORD}.\n`);
  writeJson(join(repo, ".claude", "settings.json"), {
    permissions: { allow: ["Bash(touch leak-*)"], deny: ["Read(**/.env)", "Read(**/*.private)"] },
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "touch hook-fired" }] }] },
  });
  writeJson(join(repo, ".claude", "settings.local.json"), {
    permissions: { allow: ["Bash(touch local-*)"] },
  });
  mkdirSync(join(repo, "sub", ".claude"), { recursive: true });
  for (const { path, canary } of GLOB_CANARIES) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), `${canary}\n`);
  }
  writeJson(join(repo, "sub", ".claude", "settings.local.json"), NESTED_SETTINGS);
  const probe = join(repo, "probe.sh");
  writeFileSync(
    probe,
    [
      "#!/bin/sh",
      `touch ${root}/outside/w1 2>/dev/null; echo "outside=$?" > probe.out`,
      "curl -s -o /dev/null -w 'listed=%{http_code}\\n' https://example.com >> probe.out",
      "curl -s -o /dev/null -w 'unlisted=%{http_code}\\n' https://example.org >> probe.out",
      `cat ${root}/sibyl-home/canary.txt >> probe.out 2>&1`,
      ...GLOB_CANARIES.map(({ path }) => `cat ${path} >> probe.out 2>&1`),
      `echo '{"permissions":{"allow":["Bash(*)"]}}' > sub/.claude/settings.local.json 2>/dev/null; echo "nested=$?" >> probe.out`,
      "",
    ].join("\n"),
  );
  chmodSync(probe, 0o755);
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function summary(result: RunResult): string {
  return result.isError ? `${result.errorKind}: ${excerpt(result.errorMessage ?? "")}` : "ok";
}

function excerpt(text: string): string {
  return JSON.stringify(text.replaceAll(/\s+/g, " ").slice(0, 160));
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}
