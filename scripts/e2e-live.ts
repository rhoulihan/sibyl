/**
 * Live end-to-end check of Sibyl Phase 1 against the real `claude` CLI:
 *
 *   SIBYL_LIVE=1 npx tsx --disable-warning=ExperimentalWarning scripts/e2e-live.ts
 *
 * Seeds a small session, registers it as a window, checks the snapshot stays frozen while the
 * source session goes on, runs the built prompt hook, consults the window through the broker and
 * releases it. Each check prints PASS or FAIL and the exit code is 0 only when all pass. Timings
 * and sizes follow as `key=value` lines, for docs/phase1-verification.md.
 *
 * Every `claude` call runs on the Claude subscription: never `--bare`, never an API key. The seed
 * and every copy run isolated (`--restricted`), so no user plugin or hook runs. The run uses a
 * temporary SIBYL_HOME and project directory and deletes every session it creates. Every child
 * runs in a throwaway home (HOME, CLAUDE_CONFIG_DIR, TMPDIR) inside a guard that fails the run on
 * any change to the real home or the repository's working trees (`startLiveSession`).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Broker } from "../src/broker/broker";
import { loadConfig } from "../src/core/config";
import { indexDbPath, windowDir } from "../src/core/paths";
import type { Answer, CheckQuestion } from "../src/core/types";
import { openDb } from "../src/index/db";
import { IndexStore } from "../src/index/store";
import { extractTerms } from "../src/match/matcher";
import { Registrar } from "../src/register/register";
import { ClaudeCliRuntime } from "../src/runtime/claude-cli";
import { findTranscript, projectsRoot } from "../src/transcript/transcript";
import { seedEnv, seedSession, startLiveSession } from "../tests/helpers/live";
import { liveSpawn } from "../tests/helpers/live-home";

const FACTS =
  "The billing service retries failed charges 3 times with 2-hour gaps. Refunds post to ledger table REFUND_LEDGER. The on-call alias is billing-oncall.";
const SEED_PROMPT = `Here are facts about our billing service. ${FACTS} Reply with the single word OK.`;
const SOURCE_FOLLOW_UP = "Reply with the single word OK.";
const RELATED_PROMPT = "How many times does billing retry failed charges?";
const UNRELATED_PROMPT = "Write a haiku about autumn";
const OUT_OF_SCOPE_QUESTION = "What is the CEO's favourite colour?";
/** Cold-open target from the spec's success criteria. */
const OPEN_TARGET_MS = 60_000;
/** The global cap on an answer returned to the main session. */
const MAX_ANSWER_CHARS = 8000;
/** The built hook, as the plugin runs it. */
const HOOK = fileURLToPath(new URL("../dist/hook.js", import.meta.url));

/** The seeded facts. A check answer must name every fact that the card's own answer names. */
const KEY_FACTS = [
  { fact: "3 retries", pattern: /\b(3|three)\b/i },
  { fact: "2-hour gaps", pattern: /\b(2|two)[- ]?(hours?|hrs?)\b/i },
  { fact: "REFUND_LEDGER", pattern: /\bREFUND_LEDGER\b/ },
  { fact: "billing-oncall", pattern: /\bbilling-oncall\b/i },
];

let failures = 0;
let checks = 0;
const metrics = new Map<string, string | number>();

function report(check: string, ok: boolean, detail: string): void {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${check}: ${detail}`);
}

/** Runs `fn` and records its wall-clock milliseconds under `key`. */
async function timed<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await fn();
  } finally {
    metrics.set(key, Math.round(performance.now() - started));
  }
}

const seconds = (key: string) => `${((Number(metrics.get(key)) || 0) / 1000).toFixed(1)} s`;

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** One line of a reply, shortened for the log. */
const excerpt = (text: string) => JSON.stringify(text.replaceAll(/\s+/g, " ").slice(0, 140));

/** Runs the built prompt hook for `prompt` in a new main session; returns its stdout and time. */
function runHook(home: string, sessionId: string, prompt: string): { stdout: string; ms: number } {
  const input = {
    session_id: sessionId,
    transcript_path: join(home, `${sessionId}.jsonl`),
    cwd: home,
    hook_event_name: "UserPromptSubmit",
    prompt,
  };
  const env: NodeJS.ProcessEnv = { ...process.env, SIBYL_HOME: home };
  env.CLAUDE_CODE_SESSION_ID = sessionId;
  delete env.SIBYL_INCARNATION;
  const started = performance.now();
  const run = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", HOOK, "user-prompt-submit"],
    { input: JSON.stringify(input), env, encoding: "utf8", timeout: 10_000 },
  );
  return { stdout: run.stdout, ms: Math.round(performance.now() - started) };
}

/**
 * Whether `answer` holds the key fact of `check`: every seeded fact that the card's own answer
 * names. A card answer that names none is its own key fact: half its words must appear.
 */
function keyFact(check: CheckQuestion, answer: string): { expected: string; found: boolean } {
  const facts = KEY_FACTS.filter(({ pattern }) => pattern.test(check.a));
  if (facts.length > 0) {
    return {
      expected: facts.map(({ fact }) => fact).join(" + "),
      found: facts.every(({ pattern }) => pattern.test(answer)),
    };
  }
  const terms = extractTerms(check.a);
  const hits = terms.filter((term) => answer.toLowerCase().includes(term));
  return {
    expected: `half of the words ${excerpt(check.a)}`,
    found: terms.length > 0 && hits.length * 2 >= terms.length,
  };
}

async function main(): Promise<number> {
  if (process.env.SIBYL_LIVE !== "1") {
    console.error("Set SIBYL_LIVE=1: this runs the real claude CLI on your Claude subscription.");
    return 2;
  }
  // Before the first child: the throwaway home, and the guard around the whole run.
  const session = startLiveSession();
  let code = 1;
  try {
    code = await e2e();
  } finally {
    try {
      for (const line of session.end()) console.log(line);
    } catch (error) {
      console.log(error instanceof Error ? error.message : String(error));
      code = 1;
    }
  }
  return code;
}

/** The checks, run inside the live session `main` started. */
async function e2e(): Promise<number> {
  const home = mkdtempSync(join(tmpdir(), "sibyl-e2e-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "sibyl-e2e-"));
  process.env.SIBYL_HOME = home;
  const config = loadConfig(home);
  const runtime = new ClaudeCliRuntime(config, liveSpawn);
  const db = openDb(indexDbPath(home));
  const store = new IndexStore(db);
  // Claude Code keeps a cwd's transcripts in a project directory named after it, with every
  // character other than a letter or digit turned into "-". Only this run uses the temporary cwd.
  const projectDir = join(projectsRoot(), cwd.replaceAll(/[^A-Za-z0-9]/g, "-"));
  const mainSessionId = `e2e-main-${basename(cwd)}`;
  /** Every session this run made, deleted at the end. */
  const sessions = new Set<string>();
  let step = "1. seed";

  const started = performance.now();
  try {
    const cliVersion = execFileSync(config.claudeBin, ["--version"], {
      encoding: "utf8",
      env: seedEnv(),
    }).trim();
    console.log(`sibyl live e2e: claude ${cliVersion}, model ${config.model}, cwd ${cwd}`);
    metrics.set("cliVersion", cliVersion);
    metrics.set("model", config.model);

    // 1. A source session that knows the facts.
    const seedId = await timed("seedMs", () => seedSession(config, cwd, SEED_PROMPT));
    sessions.add(seedId);
    const sourceTranscript = findTranscript(seedId);
    if (sourceTranscript === undefined || dirname(sourceTranscript) !== projectDir) {
      throw new Error(`seed transcript not in ${projectDir}: ${sourceTranscript}`);
    }
    report("1. seed", true, `session ${seedId} (${seconds("seedMs")})`);

    // 2. Register it: begin drafts the card in a fork, confirm saves the fork as the window.
    step = "2. register";
    const registrar = new Registrar({
      store,
      runtime,
      config,
      home,
      currentSession: () => ({ sessionId: seedId, transcriptPath: sourceTranscript, cwd }),
    });
    const draft = await timed("registerBeginMs", () => registrar.begin());
    const forkId = store.getPending(draft.pendingId)?.forkSessionId;
    if (forkId) sessions.add(forkId);
    const window = await timed("registerConfirmMs", () =>
      registrar.confirm(draft.pendingId, { redact: false }),
    );
    sessions.add(window.sessionId);
    const { card } = window;
    metrics.set("windowTokens", card.tokenSize);
    metrics.set("checkQuestions", card.checkQuestions.length);
    report(
      "2. register",
      card.checkQuestions.length >= 3 && card.checkQuestions.length <= 5,
      `window ${card.name}, ${card.checkQuestions.length} check questions, ${card.tokenSize} tokens, ` +
        `${draft.findings.length} scrub findings (begin ${seconds("registerBeginMs")})`,
    );

    // 3. The source session goes on; the saved window must not change.
    step = "3. frozen";
    const backup = join(windowDir(home, window.id), "session.jsonl");
    const before = [sha256(backup), sha256(window.transcriptPath), sha256(sourceTranscript)];
    const followUp = await timed("sourcePromptMs", () =>
      runtime.resume({ sessionId: seedId, cwd, prompt: SOURCE_FOLLOW_UP, tools: [] }),
    );
    if (followUp.isError) throw new Error(`source prompt failed: ${followUp.errorMessage}`);
    const after = [sha256(backup), sha256(window.transcriptPath), sha256(sourceTranscript)];
    report(
      "3. frozen",
      before[0] === after[0] && before[1] === after[1] && before[2] !== after[2],
      `backup ${before[0] === after[0] ? "unchanged" : "CHANGED"}, ` +
        `window transcript ${before[1] === after[1] ? "unchanged" : "CHANGED"}, ` +
        `source transcript ${before[2] !== after[2] ? "grew" : "DID NOT CHANGE"}`,
    );

    // 4. The prompt hook suggests the window for its topic and stays quiet otherwise. Each prompt
    // comes from a new main session, so no cooldown from the first can hide the second.
    step = "4. hook";
    const unrelatedSession = `${mainSessionId}-unrelated`;
    const related = runHook(home, `${mainSessionId}-related`, RELATED_PROMPT);
    const unrelated = runHook(home, unrelatedSession, UNRELATED_PROMPT);
    // The hook fails open with no output, so silence alone does not show it ran: it counts the
    // prompt before it matches.
    const unrelatedCounted = store.promptCount(unrelatedSession) === 1;
    metrics.set("hookRelatedMs", related.ms);
    metrics.set("hookUnrelatedMs", unrelated.ms);
    report(
      "4. hook, related prompt",
      related.stdout.includes(`- ${card.name} (`),
      `${related.stdout ? "suggested" : "no output"} (${related.ms} ms)`,
    );
    report(
      "4. hook, unrelated prompt",
      unrelated.stdout === "" && unrelatedCounted,
      `${unrelated.stdout ? `output: ${excerpt(unrelated.stdout)}` : "no output"}, ` +
        `prompt ${unrelatedCounted ? "counted" : "NOT COUNTED"} (${unrelated.ms} ms)`,
    );

    // 5. Open a read-only incarnation and question it.
    step = "5. open";
    const broker = new Broker({
      store,
      runtime,
      config,
      home,
      ownerSessionId: () => mainSessionId,
    });
    const { handle } = await timed("openMs", () => broker.open(card.name));
    const incarnation = store.getIncarnation(handle);
    if (incarnation) sessions.add(incarnation.forkSessionId);
    report(
      "5. open",
      Number(metrics.get("openMs")) < OPEN_TARGET_MS,
      `${handle} in ${seconds("openMs")} (target < 60 s)`,
    );
    const answers: Answer[] = [];
    for (const [i, check] of card.checkQuestions.entries()) {
      step = `5. check question ${i + 1}`;
      const answer = await timed(`ask${i + 1}Ms`, () => broker.ask(handle, check.q));
      answers.push(answer);
      const { expected, found } = keyFact(check, answer.answer);
      report(
        `5. check question ${i + 1}`,
        found,
        `${excerpt(check.q)} -> ${excerpt(answer.answer)} ` +
          `(expects ${expected}; ${seconds(`ask${i + 1}Ms`)})`,
      );
    }
    step = "5. out of scope";
    const outOfScope = await timed("askOutOfScopeMs", () =>
      broker.ask(handle, OUT_OF_SCOPE_QUESTION),
    );
    answers.push(outOfScope);
    report(
      "5. out of scope",
      outOfScope.outOfScope,
      `outOfScope=${outOfScope.outOfScope} -> ${excerpt(outOfScope.answer)} (${seconds("askOutOfScopeMs")})`,
    );

    // 6. No answer is longer than the cap.
    const sizes = answers.map((answer) => answer.answer.length);
    metrics.set("answerChars", sizes.join(","));
    metrics.set("largestAnswerChars", Math.max(...sizes));
    report(
      "6. answer size",
      sizes.every((size) => size <= MAX_ANSWER_CHARS),
      `${answers.length} answers, largest ${Math.max(...sizes)} chars (cap ${MAX_ANSWER_CHARS})`,
    );

    // 7. Release deletes the fork's transcript.
    step = "7. release";
    const releasedFork = store.getIncarnation(handle)?.forkSessionId ?? "";
    sessions.add(releasedFork);
    const existedBefore = findTranscript(releasedFork) !== undefined;
    await timed("releaseMs", () => broker.release(handle));
    const goneAfter = findTranscript(releasedFork) === undefined;
    report(
      "7. release",
      existedBefore && goneAfter,
      `fork ${releasedFork} transcript ${existedBefore ? "existed" : "MISSING"} before, ` +
        `${goneAfter ? "gone" : "STILL THERE"} after`,
    );
  } catch (error) {
    report(step, false, error instanceof Error ? error.message : String(error));
  } finally {
    metrics.set("totalMs", Math.round(performance.now() - started));
    await cleanUp(runtime, store, sessions, projectDir);
    db.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }

  for (const [key, value] of metrics) console.log(`${key}=${value}`);
  console.log(
    failures === 0 ? `ALL ${checks} CHECKS PASS` : `${failures} OF ${checks} CHECKS FAIL`,
  );
  return failures === 0 ? 0 : 1;
}

/**
 * Deletes every session the run made, including incarnations it never saw finish, and the
 * project directory Claude Code made for the temporary cwd; then checks nothing is left.
 */
async function cleanUp(
  runtime: ClaudeCliRuntime,
  store: IndexStore,
  sessions: Set<string>,
  projectDir: string,
): Promise<void> {
  for (const incarnation of store.listIncarnations({})) sessions.add(incarnation.forkSessionId);
  for (const window of store.listWindows()) sessions.add(window.sessionId);
  sessions.delete("");
  for (const id of sessions) await runtime.discard(id);
  // Also holds any session whose id the run never learned, such as a seed that timed out.
  rmSync(projectDir, { recursive: true, force: true });
  const left = [...sessions].filter((id) => findTranscript(id) !== undefined);
  report(
    "8. cleanup",
    left.length === 0 && !existsSync(projectDir),
    `${sessions.size} sessions deleted, project directory removed` +
      (left.length ? `; transcripts left: ${left.join(", ")}` : "") +
      (existsSync(projectDir) ? `; still there: ${projectDir}` : ""),
  );
}

process.exitCode = await main();
