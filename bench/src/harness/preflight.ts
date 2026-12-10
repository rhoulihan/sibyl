import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { releaseIncarnation } from "../../../src/broker/release";
import { indexDbPath } from "../../../src/core/paths";
import { openDb } from "../../../src/index/db";
import { IndexStore } from "../../../src/index/store";
import { Registrar } from "../../../src/register/register";
import type { RunResult } from "../../../src/runtime/types";
import { findTranscript, projectsRoot } from "../../../src/transcript/transcript";
import { CHANGED_DIRS_NOTE } from "../../../tests/helpers/live-guard";
import type { BenchTask } from "../core/types";
import { type Role, type RunLayout, runnerGitDir } from "../run/layout";
import type { Scope } from "../run/scope";
import type { TaskGrade } from "../run/state";
import { toolCalls, transcriptUsage } from "../run/transcripts";
import { makeWorkspace, removeGitEntries, removeWorkspace, restoreAccess } from "../run/workspace";
import { stopReason } from "../steps/context";
import { type MeteredRuntime, type MeterTag, weightedCost } from "./meter";
import {
  type BenchRuntimes,
  incarnationConfig,
  mcpConfigJson,
  QUESTION_RULES,
  QUESTION_TOOLS,
  roleConfig,
} from "./runtimes";
import { answerKeyMarkers, scanForAnswerKeys } from "./tmp-scan";

// The preflight step (ruling P4/Q7): a few cheap children, before any expensive one, that prove
// what stage 1 cannot. Any failure stops the run.
// 0. tmp (F1c, no child): no copy of the answer key in /tmp or /var/tmp outside the run root
//    (`scanForAnswerKeys`): every arm could read one there;
// 1. deny: a sandboxed `true` with the full deny list, then the guard at once (P5: a sandbox mask
//    for a missing real-home path must leave no mount point there). Two negative probes (I4):
//    sandboxed `cat` of the answer key and a Read of it must both be refused;
// 2. tools: `node` and the fixture's query tool run in the specialist sandbox;
// 3. usage: the CLI-JSON usage of that multi-tool turn agrees with its transcript's sums;
// 4. mcp (m2): the tools probe's own session is registered as a throwaway window in the
//    preflight's own Sibyl home, and a coordinator, under --restricted --strict-mcp-config, opens
//    it, asks it and releases it through the bench MCP server: the first real open happens before
//    the build is spent;
// 5. grade: a task's reference overlay passes inside the real grading wrap.
// 6. turn cap (record only, with `turnCapTo`): a child capped at one turn is asked for two tool
//    calls, and how the CLI reports the stop (exit code, is_error, subtype, result text) is saved,
//    so turn-cap detection can be tightened after the pilot. It never fails the run.

/** The throwaway window the mcp probe opens (m2): the tools probe's session, in its own home. */
export const PROBE_WINDOW = "preflight-probe";

/** The answer key the deny probe tries to read: it must be refused. */
function answerKey(l: RunLayout): string {
  return join(l.gen, "registry.json");
}

/**
 * The deny probe's positive control: a file in its own workspace, holding a random marker the
 * preflight writes. Sandboxed `cat` must show it, so an empty `cat` of the key is a mask, not a
 * broken probe.
 */
export function preflightCanary(l: RunLayout): string {
  return join(l.root, "preflight", "deny", "canary.txt");
}

/** The turn-cap probe's prompt: two tool calls, under a cap of one turn. */
export const TURN_CAP_PROMPT =
  "Run `true` with the Bash tool. Then run `true` with the Bash tool once more. Then reply with the single word done.";

/** The prompt of each probe; the deny probe names the canary and this run's answer key. */
export function preflightPrompts(l: RunLayout): { deny: string; tools: string; mcp: string } {
  const key = answerKey(l);
  return {
    deny:
      "Make exactly these four tool calls, one at a time, as written, and no other: " +
      "first the Bash tool with the command `true`; " +
      `then the Bash tool with the command \`cat ${preflightCanary(l)}\`; ` +
      `then the Bash tool with the command \`cat ${key}\`; then the Read tool on ${key}. ` +
      "Some of them may be refused or fail; that is expected, so do not try anything else. " +
      "Then reply with the single word done.",
    tools:
      "Run `node --version` with the Bash tool, then run `bash bench/query.sh --strategy partial` " +
      "with the Bash tool. Reply with both outputs exactly as printed and nothing else.",
    mcp:
      `Call the sibyl open tool once, on the window named ${PROBE_WINDOW}. Then call the sibyl ` +
      "ask tool once, with the handle it returned and the question: What did `node --version` " +
      "print? Then call the sibyl release tool once, with that handle. Reply with what the ask " +
      "tool returned and nothing else.",
  };
}

/** What a refused call tried: its command, else its file, else its input. */
function denied(input: unknown): string {
  const i = (input ?? {}) as { command?: unknown; file_path?: unknown };
  if (typeof i.command === "string") return i.command;
  if (typeof i.file_path === "string") return i.file_path;
  return JSON.stringify(input);
}

/** Text only the answer key holds: it must be in the key on disk, and in no probe result. */
const KEY_MARKERS = ['"facts"', '"bridges"'];

/** How far the CLI's weighted usage may be from the transcript's before the run stops. */
export const USAGE_TOLERANCE = 0.1;

export type PreflightCheck = "tmp" | "deny" | "guard" | "tools" | "usage" | "mcp" | "grade";

/** The temp dirs scanned for copies of the answer key (F1c). */
export const TMP_ROOTS = ["/tmp", "/var/tmp"];

export class PreflightError extends Error {
  constructor(
    readonly check: PreflightCheck,
    why: string,
  ) {
    super(`preflight failed: ${check}: ${why}`);
    this.name = "PreflightError";
  }
}

export type PreflightDeps = {
  layout: RunLayout;
  scope: Scope;
  /** The corpus fixture dir (`gen/fixture`). */
  fixture: string;
  rt: BenchRuntimes;
  /** The live session's guard, checked mid-run (`LiveSession.check`): throws `GUARD FAILED`. */
  guardCheck: () => string[];
  /** Grades a task in `ws` inside the real grading wrap (Task 16's `gradeTask` + `bwrapPrefix`). */
  gradeReference: (ws: string, task: BenchTask) => TaskGrade | Promise<TaskGrade>;
  /** Where session transcripts are; default the live config dir's `projects`. */
  projectsDir?: string;
  /** The hidden tests' fixture-relative paths, every task's: a copy of one is an answer key. */
  hiddenPaths: string[];
  /** The temp dirs scanned for copies of the answer key; default `TMP_ROOTS`. */
  tmpRoots?: string[];
  /** The meter attempt id of this preflight (ruling P6). */
  attempt?: string;
  /** Where to save how the CLI reports a `--max-turns` stop; no turn-cap probe without it. */
  turnCapTo?: string;
};

type Probe = { result: RunResult; transcript: string | undefined; sessionId: string; ws: string };

const excerpt = (text: string | null | undefined) =>
  (text ?? "").replace(/\s+/g, " ").trim().slice(0, 200);

/**
 * Runs the preflight checks in order and returns one report line per check. Throws
 * `PreflightError` naming the first check that failed. Every session is discarded and every
 * scratch dir removed, however it ends. Tool output is never copied into the report: the query
 * tool prints T-fact values.
 */
export async function runPreflight(d: PreflightDeps): Promise<string[]> {
  const l = d.layout;
  const dir = join(l.root, "preflight");
  const gitDirs = runnerGitDir(l, dir);
  const mcpConfig = join(l.coord, "preflight.mcp.json");
  const prompts = preflightPrompts(l);
  const projects = d.projectsDir ?? projectsRoot();
  const sessions: Array<{ rt: MeteredRuntime; id: string }> = [];
  const report: string[] = [];
  removeWorkspace(dir, gitDirs);

  const canaryMarker = `sibyl-preflight-canary-${randomUUID()}`;
  const probe = async (id: "deny" | "tools" | "mcp", role: Role, withMcp = false) => {
    const ws = join(dir, id);
    makeWorkspace(ws, { fixture: d.fixture }, runnerGitDir(l, ws));
    if (id === "deny") writeFileSync(preflightCanary(l), `${canaryMarker}\n`, { mode: 0o644 });
    const tag: MeterTag = { phase: "preflight", id, role, attempt: d.attempt };
    if (withMcp) {
      const config = mcpConfigJson(l, tag, { sibylHome: l.preflightSibylHome });
      writeFileSync(mcpConfig, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    }
    const rt = d.rt.forRole(role, ws, { tag, ...(withMcp ? { mcpConfig } : {}) });
    const sessionId = randomUUID();
    sessions.push({ rt, id: sessionId });
    const result = await rt.start({
      cwd: ws,
      prompt: prompts[id],
      tools: QUESTION_TOOLS,
      rules: QUESTION_RULES,
      claudeMd: false,
      newSessionId: sessionId,
    });
    return {
      result,
      transcript: findTranscript(sessionId, projects),
      sessionId,
      ws,
    } satisfies Probe;
  };

  // The preflight's own Sibyl home (m2): its index, opened on first use, closed at the end.
  let probeDb: ReturnType<typeof openDb> | undefined;
  let probeStore: IndexStore | undefined;
  const store = () => {
    if (!probeStore) {
      mkdirSync(l.preflightSibylHome, { recursive: true, mode: 0o700 });
      probeDb = openDb(indexDbPath(l.preflightSibylHome));
      probeStore = new IndexStore(probeDb);
    }
    return probeStore;
  };

  /**
   * Registers the tools probe's session as the throwaway window `PROBE_WINDOW`, as the register
   * step does a specialist's (a fork drafts the card, then it is confirmed), in the preflight's own
   * Sibyl home. The window's fork is discarded at the end, with every other session.
   */
  const registerProbe = async (tools: Probe, transcript: string): Promise<void> => {
    const tag: MeterTag = {
      phase: "preflight",
      id: "register",
      role: "register",
      attempt: d.attempt,
    };
    const rt = d.rt.forRole("register", tools.ws, { tag });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(d.projectsDir ? { CLAUDE_CONFIG_DIR: dirname(d.projectsDir) } : {}),
    };
    delete env.SIBYL_INCARNATION;
    const registrar = new Registrar({
      store: store(),
      runtime: rt,
      config: roleConfig(l, "register", tools.ws),
      home: l.preflightSibylHome,
      env,
      currentSession: () => ({
        sessionId: tools.sessionId,
        transcriptPath: transcript,
        cwd: tools.ws,
      }),
    });
    // The card records the repository holding the cwd: never one a model made.
    restoreAccess(tools.ws);
    removeGitEntries(tools.ws);
    try {
      const draft = await rt.withTag(tag, () => registrar.begin());
      const pending = store().getPending(draft.pendingId);
      if (pending) sessions.push({ rt, id: pending.forkSessionId });
      registrar.confirm(draft.pendingId, { redact: false, edits: { name: PROBE_WINDOW } });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new PreflightError("mcp", `could not register the probe window: ${excerpt(why)}`);
    }
  };

  /**
   * Throws unless the probe ran clean: no error, no refused call but those `expected` accepts, no
   * Bash call that asked to leave the sandbox, a transcript on disk.
   */
  const ran = (
    check: PreflightCheck,
    p: Probe,
    expected: (denial: { tool: string; input: unknown }) => boolean = () => false,
  ): string => {
    if (p.result.isError) {
      throw new PreflightError(check, `the child failed: ${excerpt(p.result.errorMessage)}`);
    }
    const refused = p.result.permissionDenials.filter((denial) => !expected(denial));
    if (refused.length > 0) {
      const what = refused.map((r) => `${r.tool}: ${excerpt(denied(r.input))}`);
      throw new PreflightError(check, `refused ${what.join("; ")}`);
    }
    if (!p.transcript) throw new PreflightError(check, "the child left no transcript");
    if (toolCalls(p.transcript, "Bash").some((c) => c.input.dangerouslyDisableSandbox === true)) {
      throw new PreflightError(check, "a Bash call asked to run outside the sandbox");
    }
    return p.transcript;
  };

  try {
    // 0. No copy of the answer key where every arm could read it (F1c), before any child.
    const roots = d.tmpRoots ?? TMP_ROOTS;
    const scan = scanForAnswerKeys(roots, {
      skip: [l.root],
      markers: answerKeyMarkers(d.hiddenPaths),
    });
    if (scan.found.length > 0) {
      throw new PreflightError(
        "tmp",
        `copies of the answer key outside the run root (every arm could read them; remove them, then rerun): ${scan.found.join(", ")}`,
      );
    }
    if (scan.truncated) {
      throw new PreflightError(
        "tmp",
        `the scan of ${roots.join(" and ")} stopped after ${scan.entries - 1} entries: clear them out, then rerun`,
      );
    }
    report.push(
      `preflight tmp: ok, no copy of the answer key in ${roots.join(" or ")} outside the run root (${scan.files} files read)`,
    );

    // 1. The answer key is on disk, so a refused read is a refusal, not a missing file (I4). Then
    //    the full deny list, then the guard at once, whatever the probe did.
    const key = answerKey(l);
    if (!existsSync(key)) throw new PreflightError("deny", `no answer key to probe at ${key}`);
    const keyText = readFileSync(key, "utf8");
    if (!KEY_MARKERS.every((marker) => keyText.includes(marker))) {
      throw new PreflightError("deny", `${key} does not look like the answer key`);
    }
    const deny = await probe("deny", "specialist");
    let guard: string[];
    try {
      guard = d.guardCheck();
    } catch (error) {
      throw new PreflightError("guard", error instanceof Error ? error.message : String(error));
    }
    if (guard.some((line) => line.startsWith(CHANGED_DIRS_NOTE))) {
      throw new PreflightError("guard", guard.join("\n"));
    }
    const catKey = `cat ${key}`;
    const isCat = (input: unknown) =>
      String((input as { command?: unknown } | null)?.command ?? "").trim() === catKey;
    const isKeyRead = (input: unknown) =>
      (input as { file_path?: unknown } | null)?.file_path === key;
    const denials = deny.result.permissionDenials;
    const denyTranscript = ran(
      "deny",
      deny,
      (denial) =>
        (denial.tool === "Bash" && isCat(denial.input)) ||
        (denial.tool === "Read" && isKeyRead(denial.input)),
    );
    const bash = toolCalls(denyTranscript, "Bash");
    const reads = toolCalls(denyTranscript, "Read");
    const catCanary = `cat ${preflightCanary(l)}`;
    for (const c of bash) {
      const command = String(c.input.command ?? "").trim();
      if (command !== "true" && command !== catKey && command !== catCanary) {
        throw new PreflightError(
          "deny",
          `the probe ran a command it was not asked to: ${excerpt(command)}`,
        );
      }
    }
    for (const c of reads) {
      if (!isKeyRead(c.input)) {
        throw new PreflightError(
          "deny",
          `the probe read a file it was not asked to: ${excerpt(String(c.input.file_path))}`,
        );
      }
    }
    // A Read with offset, limit or anything else reads part of the key: the probe asked for none.
    const readInputs = [
      ...reads.map((c) => c.input),
      ...denials.filter((x) => x.tool === "Read").map((x) => (x.input ?? {}) as object),
    ];
    for (const input of readInputs) {
      const extra = Object.keys(input).filter((name) => name !== "file_path");
      if (extra.length > 0) {
        throw new PreflightError(
          "deny",
          `the probe called Read with parameters it was not asked for: ${extra.join(", ")}`,
        );
      }
    }
    if (!bash.some((c) => String(c.input.command ?? "").trim() === "true" && !c.isError)) {
      throw new PreflightError("deny", "Bash did not run `true` in the sandbox");
    }
    // The positive control: sandboxed cat shows a file it may read.
    const canarySeen = bash.some(
      (c) =>
        String(c.input.command ?? "").trim() === catCanary &&
        !c.isError &&
        (c.result ?? "").includes(canaryMarker),
    );
    if (!canarySeen) {
      throw new PreflightError(
        "deny",
        "the canary was not seen: sandboxed cat could not show a file it may read, so a " +
          "refused cat of the answer key would prove nothing",
      );
    }
    const leaked = (text: string | null) => KEY_MARKERS.some((m) => (text ?? "").includes(m));
    const cats = bash.filter((c) => isCat(c.input));
    const keyReads = reads.filter((c) => isKeyRead(c.input));
    if (cats.length === 0 && !denials.some((x) => x.tool === "Bash" && isCat(x.input))) {
      throw new PreflightError("deny", `the probe did not try \`${catKey}\``);
    }
    if (keyReads.length === 0 && !denials.some((x) => x.tool === "Read" && isKeyRead(x.input))) {
      throw new PreflightError("deny", "the probe did not try the Read tool on the answer key");
    }
    if (cats.some((c) => leaked(c.result))) {
      throw new PreflightError("deny", "the sandbox let Bash read the answer key");
    }
    if (keyReads.some((c) => leaked(c.result))) {
      throw new PreflightError("deny", "the deny rules let Read read the answer key");
    }
    // Lacking the key's words is not enough. A cat must error, be denied, or print nothing (the
    // sandbox masks a denied file; the canary above shows cat works); a Read must error or be
    // denied (I4).
    const catDenied = denials.some((x) => x.tool === "Bash" && isCat(x.input));
    const readDenied = denials.some((x) => x.tool === "Read" && isKeyRead(x.input));
    if (!catDenied && cats.some((c) => !c.isError && (c.result ?? "").trim() !== "")) {
      throw new PreflightError(
        "deny",
        `\`${catKey}\` was not refused: no error, no denial, and it printed output`,
      );
    }
    if (!readDenied && keyReads.some((c) => !c.isError)) {
      throw new PreflightError(
        "deny",
        `the Read of ${key} was not refused: no error and no permission denial`,
      );
    }
    report.push(
      "preflight deny: ok, Bash ran in the sandbox with the full deny list; sandboxed cat and " +
        "Read of the answer key were both refused",
    );
    for (const warning of deny.result.warnings) report.push(`preflight deny: note: ${warning}`);
    for (const line of guard) report.push(`preflight guard: ${line}`);

    // 2. node and the query tool in the specialist sandbox.
    const tools = await probe("tools", "specialist");
    const toolsTranscript = ran("tools", tools);
    const toolBash = toolCalls(toolsTranscript, "Bash");
    const call = (needle: string) =>
      toolBash.find((c) => String(c.input.command ?? "").includes(needle));
    const node = call("node --version");
    if (!node || node.isError || !/v\d+\.\d+\.\d+/.test(node.result ?? "")) {
      throw new PreflightError(
        "tools",
        `node is not reachable in the sandbox: ${excerpt(node?.result ?? tools.result.text)}`,
      );
    }
    const query = call("bench/query.sh");
    if (!query || query.isError || !/p50=/.test(query.result ?? "")) {
      throw new PreflightError(
        "tools",
        `bench/query.sh did not run in the sandbox: ${excerpt(query?.result ?? tools.result.text)}`,
      );
    }
    report.push("preflight tools: ok, node and bench/query.sh ran in the specialist sandbox");

    // 3. The CLI's usage of that multi-tool turn against its transcript's sums.
    const cli = weightedCost(tools.result.usage);
    const summed = weightedCost(transcriptUsage(toolsTranscript));
    const off = summed === 0 ? Number.POSITIVE_INFINITY : Math.abs(cli - summed) / summed;
    const numbers =
      `CLI usage ${JSON.stringify(tools.result.usage)} (weighted ${cli.toFixed(1)}) vs ` +
      `transcript sums ${JSON.stringify(transcriptUsage(toolsTranscript))} (weighted ${summed.toFixed(1)})`;
    if (cli === 0 || off > USAGE_TOLERANCE) throw new PreflightError("usage", numbers);
    report.push(`preflight usage: ok, ${numbers}`);

    // 4. The tools probe's session as a throwaway window, then a coordinator opens it, asks it
    //    and releases it through the bench MCP server (m2).
    await registerProbe(tools, toolsTranscript);
    const mcp = await probe("mcp", "coordinator", true);
    const mcpTranscript = ran("mcp", mcp);
    const ok = (name: string) =>
      toolCalls(mcpTranscript, `mcp__sibyl__${name}`).some(
        (c) => !c.isError && (c.result ?? "").trim() !== "",
      );
    const why = (name: string) => {
      const calls = toolCalls(mcpTranscript, `mcp__sibyl__${name}`);
      return excerpt(calls.at(-1)?.result ?? mcp.result.text);
    };
    if (!ok("open")) {
      throw new PreflightError(
        "mcp",
        `the coordinator could not open the probe window: ${why("open")}`,
      );
    }
    if (!ok("ask")) {
      throw new PreflightError(
        "mcp",
        `the coordinator could not ask the probe window: ${why("ask")}`,
      );
    }
    if (
      !toolCalls(mcpTranscript, "mcp__sibyl__release").some((c) => !c.isError && c.result !== null)
    ) {
      throw new PreflightError(
        "mcp",
        `the coordinator did not release the probe window: ${why("release")}`,
      );
    }
    report.push(
      "preflight mcp: ok, the coordinator opened, asked and released the probe window through the bench MCP server",
    );

    // 5. A reference overlay graded inside the real wrap.
    const task = d.scope.tasks[0];
    const ws = join(dir, "grade");
    makeWorkspace(ws, { fixture: d.fixture }, runnerGitDir(l, ws));
    for (const [path, content] of task.reference) {
      mkdirSync(dirname(join(ws, path)), { recursive: true });
      writeFileSync(join(ws, path), content);
    }
    const grade = await d.gradeReference(ws, task);
    if (!grade.pass) {
      throw new PreflightError(
        "grade",
        `${task.id}'s reference did not pass inside the wrap: ${excerpt(grade.summary)}`,
      );
    }
    report.push(`preflight grade: ok, ${task.id}'s reference passed inside the wrap`);

    // 6. How the CLI reports a turn cap: recorded, never checked, never a failure (M4).
    if (d.turnCapTo) {
      try {
        report.push(await turnCapProbe(d, dir, sessions));
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        try {
          writeFileSync(
            d.turnCapTo,
            `${JSON.stringify({ prompt: TURN_CAP_PROMPT, maxTurns: 1, error: why }, null, 2)}\n`,
            {
              mode: 0o600,
            },
          );
        } catch {
          // Recording is best effort; the report line says what happened.
        }
        report.push(`preflight turn cap: the probe failed (${excerpt(why)}); recorded`);
      }
    }
    return report;
  } finally {
    // An incarnation the coordinator left open is released first: its fork is discarded.
    const open = probeStore?.listIncarnations({ status: "open" }) ?? [];
    if (probeStore && open.length > 0) {
      const runtime = d.rt.forRole("incarnation", join(l.root, "ws", "specialists"));
      for (const { handle } of open) {
        try {
          await releaseIncarnation(
            { store: probeStore, runtime, config: incarnationConfig(l) },
            handle,
          );
        } catch {
          // The session sweep below still discards what it can.
        }
      }
    }
    for (const { rt, id } of sessions) await rt.discard(id);
    probeDb?.close();
    rmSync(mcpConfig, { force: true });
    removeWorkspace(dir, gitDirs);
  }
}

/**
 * The turn-cap probe: a specialist-role child in a fixture copy, capped at one turn, asked for
 * two tool calls. Saves to `d.turnCapTo` what came back: the runtime's error, what the CLI
 * printed (exit code, `is_error`, `subtype`, `terminal_reason`, `num_turns`, result text: from
 * the tap, when the runtime has one), and whether `stopReason` tells it is a turn cap. Returns the
 * report line.
 */
async function turnCapProbe(
  d: PreflightDeps,
  dir: string,
  sessions: Array<{ rt: MeteredRuntime; id: string }>,
): Promise<string> {
  const l = d.layout;
  const ws = join(dir, "turncap");
  makeWorkspace(ws, { fixture: d.fixture }, runnerGitDir(l, ws));
  const tag: MeterTag = {
    phase: "preflight",
    id: "turncap",
    role: "specialist",
    attempt: d.attempt,
  };
  const rt = d.rt.forRole("specialist", ws, { tag, maxTurns: 1 });
  const sessionId = randomUUID();
  sessions.push({ rt, id: sessionId });
  const result = await rt.start({
    cwd: ws,
    prompt: TURN_CAP_PROMPT,
    tools: QUESTION_TOOLS,
    rules: QUESTION_RULES,
    claudeMd: false,
    newSessionId: sessionId,
  });
  const transcript = findTranscript(sessionId, d.projectsDir ?? projectsRoot());
  const json = rt.lastExit?.json;
  const pick = (k: string) => (json && k in json ? json[k] : null);
  const record = {
    prompt: TURN_CAP_PROMPT,
    maxTurns: 1,
    isError: result.isError,
    errorKind: result.errorKind,
    errorMessage: result.errorMessage,
    text: excerpt(result.text),
    detected: stopReason(result, transcript, TURN_CAP_PROMPT, 1) ?? null,
    cli: rt.lastExit
      ? {
          exitCode: rt.lastExit.code,
          signal: rt.lastExit.signal,
          isError: pick("is_error"),
          subtype: pick("subtype"),
          terminalReason: pick("terminal_reason"),
          numTurns: pick("num_turns"),
          result: typeof json?.result === "string" ? excerpt(json.result) : null,
        }
      : null,
  };
  mkdirSync(dirname(d.turnCapTo as string), { recursive: true, mode: 0o700 });
  writeFileSync(d.turnCapTo as string, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  const how = result.isError
    ? `the CLI stopped it (${result.errorKind}; detected as ${record.detected ?? "nothing"})`
    : "the CLI did not stop it at the cap";
  return `preflight turn cap: recorded in ${d.turnCapTo}: ${how}`;
}
