import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CARD_PROMPT, CARD_SCHEMA } from "../../src/broker/prompts";
import { type Config, DEFAULT_CONFIG } from "../../src/core/config";
import { indexDbPath, windowDir } from "../../src/core/paths";
import type { SessionInfo } from "../../src/core/types";
import { openDb } from "../../src/index/db";
import { IndexStore } from "../../src/index/store";
import { Registrar } from "../../src/register/register";
import type { RunOptions, RunResult } from "../../src/runtime/types";
import { redactSecrets as redactLine, scanForSecrets } from "../../src/scrub/scan";
import { findTranscript } from "../../src/transcript/transcript";
import { FakeRuntime } from "../helpers/fake-runtime";
import { commit, initRepo } from "../helpers/git-repo";

const SOURCE = "src-1";
const NOW = new Date("2026-12-08T12:00:00.000Z");
// Built from parts so no scanner mistakes this test for a leaked token.
const TOKEN = ["gh", "p_", "FAKEfakeFAKEfake01234567890123456789"].join("");
// The AWS key id shape, assembled the same way.
const AWS_TAIL = ["KIA", "FAKEFAKE01234567"].join("");
const PASSWORD = "hunter2hunter2";
const TOKEN_LINE = JSON.stringify({
  type: "user",
  sessionId: SOURCE,
  cwd: "/repo/a",
  message: { role: "user", content: `push with ${TOKEN} please` },
});

/** The card fields the session drafts about itself, as they land on the card. */
const DRAFTED = {
  name: "billing-retries",
  summary: "How billing charges customers, from src/billing.ts.",
  covers: ["monthly billing charges"],
  notCovered: ["tax rules"],
  keyEntities: ["BillingService"],
  checkQuestions: [
    { q: "Where does billing charge customers?", a: "src/billing.ts" },
    { q: "How often are customers charged?", a: "Monthly" },
    { q: "Which service charges customers?", a: "BillingService" },
  ],
};
const DRAFT = { ...DRAFTED, keyPaths: ["src/billing.ts"] };

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/transcripts/${name}`, import.meta.url));

const modeOf = (path: string) => statSync(path).mode & 0o777;

const parses = (line: string) => {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
};

/** A FakeRuntime whose forks, like the CLI's, copy the source transcript under the fork's id. */
class ForkingRuntime extends FakeRuntime {
  constructor(private readonly projects: string) {
    super();
  }

  override async fork(options: RunOptions): Promise<RunResult> {
    const result = await super.fork(options);
    const source = findTranscript(options.sessionId, this.projects);
    if (source) copyFileSync(source, join(dirname(source), `${result.sessionId}.jsonl`));
    return result;
  }
}

describe("Registrar", () => {
  let tmp: string;
  let home: string;
  let claudeDir: string;
  let projects: string;
  let cwd: string;
  let db: DatabaseSync;
  let store: IndexStore;
  let runtime: ForkingRuntime;
  let session: SessionInfo | undefined;
  let registrar: Registrar;

  const makeRegistrar = (config: Config = DEFAULT_CONFIG, env: NodeJS.ProcessEnv = {}) =>
    new Registrar({
      store,
      runtime,
      config,
      home,
      currentSession: () => session,
      env: { CLAUDE_CONFIG_DIR: claudeDir, ...env },
      now: () => NOW,
    });

  /** Starts a registration whose fork drafts DRAFT. */
  const begin = (r = registrar) => {
    runtime.script("fork", { structured: DRAFT });
    return r.begin();
  };

  const sourceTranscript = () => join(projects, "-work", `${SOURCE}.jsonl`);
  const forkTranscript = () => join(projects, "-work", "fork-1.jsonl");
  const backupOf = (windowId: string) => join(windowDir(home, windowId), "session.jsonl");

  /** Makes a fixture transcript, plus a line holding TOKEN, the current session's transcript. */
  const useSource = (fixtureName: string, sessionCwd = cwd): SessionInfo => {
    const transcriptPath = sourceTranscript();
    mkdirSync(dirname(transcriptPath), { recursive: true });
    const text = `${readFileSync(fixture(fixtureName), "utf8")}${TOKEN_LINE}\n`;
    writeFileSync(transcriptPath, text, { mode: 0o600 });
    return { sessionId: SOURCE, transcriptPath, cwd: sessionCwd };
  };

  beforeEach(() => {
    // A temporary SIBYL_HOME and a temporary Claude projects root: nothing touches the real ones.
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "sibyl-register-")));
    home = join(tmp, "sibyl-home");
    claudeDir = join(tmp, "claude");
    projects = join(claudeDir, "projects");
    cwd = join(tmp, "work");
    mkdirSync(cwd);
    db = openDb(indexDbPath(home));
    store = new IndexStore(db);
    runtime = new ForkingRuntime(projects);
    session = useSource("plain.jsonl");
    registrar = makeRegistrar();
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("begin", () => {
    it("has the session draft its card in a tool-less fork and adds the computed fields", async () => {
      const result = await begin();

      expect(runtime.calls).toEqual([
        {
          method: "fork",
          options: {
            sessionId: SOURCE,
            cwd,
            prompt: CARD_PROMPT,
            tools: [],
            jsonSchema: CARD_SCHEMA,
          },
        },
      ]);
      expect(result).toEqual({
        pendingId: expect.stringMatching(/^pend_[0-9a-f]{8}$/),
        card: {
          ...DRAFTED,
          sources: [],
          tokenSize: 193324,
          model: DEFAULT_CONFIG.model,
          compacted: false,
          preCompactionTokens: null,
          lineage: { parentId: null, recipe: null, sourceSessionId: SOURCE },
          owner: userInfo().username,
          visibility: "private",
          collection: "default",
        },
        findings: [{ type: "github-token", count: 1, preview: "ghp_…****" }],
        redactionAvailable: true,
        compactedWarning: null,
        alreadyRegisteredAs: [],
      });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(store.getPending(result.pendingId)).toEqual({
        id: result.pendingId,
        forkSessionId: "fork-1",
        sourceSessionId: SOURCE,
        cwd,
        card: result.card,
        findings: result.findings,
        createdAt: NOW.toISOString(),
      });
    });

    it("records the git repository around the session's cwd, at HEAD, as the card's source", async () => {
      const repo = join(tmp, "repo");
      mkdirSync(join(repo, "src"), { recursive: true });
      initRepo(repo);
      const head = commit(repo);
      session = useSource("plain.jsonl", join(repo, "src"));

      const { card } = await begin();

      expect(card.sources).toEqual([{ repo, commit: head, paths: DRAFT.keyPaths }]);
    });

    it("flags a compacted session and warns what the window will not know", async () => {
      session = useSource("compacted.jsonl");

      const { card, compactedWarning } = await begin();

      expect(card).toMatchObject({
        compacted: true,
        preCompactionTokens: 212541,
        tokenSize: 193324,
      });
      expect(compactedWarning).toBe(
        "This session was compacted (about 212541 tokens before, 193324 now). The saved window " +
          "will only know the compaction summary and what came after. A recovery distill from " +
          "the full transcript arrives in Phase 2.",
      );
    });

    it("says redaction is unavailable when the config does not support it", async () => {
      const { redactionAvailable } = await begin(
        makeRegistrar({ ...DEFAULT_CONFIG, redactionSupported: false }),
      );
      expect(redactionAvailable).toBe(false);
    });

    it("refuses inside an incarnation, before forking anything", async () => {
      const r = makeRegistrar(DEFAULT_CONFIG, { SIBYL_INCARNATION: "1" });
      await expect(r.begin()).rejects.toThrow("cannot register from inside an incarnation");
      expect(runtime.calls).toEqual([]);
    });

    it("refuses when there is no current session", async () => {
      session = undefined;
      await expect(registrar.begin()).rejects.toThrow("no current session found");
      expect(runtime.calls).toEqual([]);
    });

    it("discards the fork when drafting the card fails", async () => {
      runtime.fail("fork", "timed out after 10 ms");
      await expect(registrar.begin()).rejects.toThrow(
        "card drafting failed: timed out after 10 ms",
      );
      expect(runtime.calls.at(-1)).toEqual({ method: "discard", sessionId: "fork-1" });
    });

    it("says the session's context is full, and discards the fork", async () => {
      runtime.script("fork", {
        isError: true,
        errorMessage: "Prompt is too long",
        errorKind: "context-full",
      });
      await expect(registrar.begin()).rejects.toThrow(
        "card drafting failed: the session's context is full",
      );
      expect(runtime.calls.at(-1)).toEqual({ method: "discard", sessionId: "fork-1" });
    });

    it("discards the fork when the reply holds no card", async () => {
      runtime.script("fork", { structured: { name: "billing-retries" } });
      await expect(registrar.begin()).rejects.toThrow("card drafting failed");
      expect(runtime.calls.at(-1)).toEqual({ method: "discard", sessionId: "fork-1" });
    });

    it("discards the fork when saving the pending registration fails", async () => {
      store.addPending = () => {
        throw new Error("database is locked");
      };

      await expect(begin()).rejects.toThrow("database is locked");
      expect(runtime.calls.at(-1)).toEqual({ method: "discard", sessionId: "fork-1" });
    });

    it("never discards or saves the session itself when the fork reports its id", async () => {
      runtime.script(
        "fork",
        { sessionId: SOURCE, structured: DRAFT },
        { sessionId: SOURCE, isError: true, errorMessage: "API error 529" },
      );
      const before = readFileSync(sourceTranscript(), "utf8");

      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(registrar.begin()).rejects.toThrow(
          `card drafting failed: the fork reported the session's own id ${SOURCE}`,
        );
      }
      expect(runtime.calls.filter((call) => call.method === "discard")).toEqual([]);
      expect(store.listPending()).toEqual([]);
      expect(readFileSync(sourceTranscript(), "utf8")).toBe(before);
    });

    it("scans the drafted card too, so the user sees a secret it repeats", async () => {
      const leaky = {
        ...DRAFT,
        checkQuestions: [
          { q: "Which token pushes?", a: `It is ${TOKEN}` },
          ...DRAFT.checkQuestions,
        ],
      };
      runtime.script("fork", { structured: leaky });

      const { findings } = await registrar.begin();

      // One in the transcript, one in the card.
      expect(findings).toEqual([{ type: "github-token", count: 2, preview: "ghp_…****" }]);
      expect(JSON.stringify(findings)).not.toContain(TOKEN);
    });

    it("caps the length of the card text the session drafts", async () => {
      runtime.script("fork", {
        structured: {
          ...DRAFT,
          summary: "s".repeat(5000),
          covers: Array.from({ length: 50 }, () => "c".repeat(1000)),
        },
      });

      const { card } = await registrar.begin();

      expect(card.summary.length).toBeLessThanOrEqual(2000);
      expect(card.covers.length).toBeLessThanOrEqual(30);
      for (const item of card.covers) expect(item.length).toBeLessThanOrEqual(300);
    });
  });

  describe("confirm", () => {
    it("saves the fork as an active captured window, with the edits and a backup copy", async () => {
      const { pendingId, card } = await begin();

      const record = registrar.confirm(pendingId, { redact: false, edits: { summary: "Edited." } });

      expect(record).toEqual({
        id: expect.stringMatching(/^win_[0-9a-f]{8}$/),
        kind: "captured",
        status: "active",
        card: { ...card, summary: "Edited." },
        sessionId: "fork-1",
        transcriptPath: forkTranscript(),
        cwd,
        createdAt: NOW.toISOString(),
        refreshedAt: NOW.toISOString(),
      });
      expect(store.getWindow(record.id)).toEqual(record);
      expect(store.getPending(pendingId)).toBeUndefined();
      const backup = readFileSync(backupOf(record.id), "utf8");
      expect(backup).toBe(readFileSync(forkTranscript(), "utf8"));
      // Without redaction the snapshot keeps the token the user was shown.
      expect(backup).toContain(TOKEN);
    });

    it("redacts the snapshot so no secret is left and every JSON line still parses", async () => {
      const { pendingId } = await begin();

      const record = registrar.confirm(pendingId, { redact: true });

      const backup = readFileSync(backupOf(record.id), "utf8");
      expect(scanForSecrets(backup)).toEqual([]);
      expect(backup).toContain("[REDACTED:github-token]");
      const source = readFileSync(sourceTranscript(), "utf8");
      expect(backup.split("\n").map(parses)).toEqual(source.split("\n").map(parses));
      expect(readFileSync(record.transcriptPath, "utf8")).toBe(backup);
      // The rewrite keeps the transcript private and leaves no temporary file behind.
      expect(statSync(record.transcriptPath).mode & 0o777).toBe(0o600);
      expect(statSync(backupOf(record.id)).mode & 0o777).toBe(0o600);
      expect(readdirSync(dirname(record.transcriptPath)).sort()).toEqual([
        "fork-1.jsonl",
        `${SOURCE}.jsonl`,
      ]);
    });

    it("with redact, redacts the card too, the user's edits included", async () => {
      const leaky = {
        ...DRAFT,
        checkQuestions: [
          { q: "Which token pushes?", a: `It is ${TOKEN}` },
          ...DRAFT.checkQuestions,
        ],
      };
      runtime.script("fork", { structured: leaky });
      const { pendingId } = await registrar.begin();

      const record = registrar.confirm(pendingId, {
        redact: true,
        edits: { summary: `Deploys with password = "${PASSWORD}".` },
      });

      const saved = JSON.stringify(store.getWindow(record.id));
      expect(saved).not.toContain(TOKEN);
      expect(saved).not.toContain(PASSWORD);
      expect(record.card.checkQuestions[0].a).toBe("It is [REDACTED:github-token]");
      expect(record.card.summary).toBe('Deploys with password = "[REDACTED:password-assignment]".');
    });

    it("without redact, keeps the card the user reviewed", async () => {
      const leaky = { ...DRAFT, summary: `Pushes with ${TOKEN}.` };
      runtime.script("fork", { structured: leaky });
      const { pendingId } = await registrar.begin();

      expect(registrar.confirm(pendingId, { redact: false }).card.summary).toBe(
        `Pushes with ${TOKEN}.`,
      );
    });

    it("rejects a window name that is not a short kebab-case name", async () => {
      runtime.script("fork", { structured: { ...DRAFT, name: "Billing Retries" } });
      const { pendingId } = await registrar.begin();

      expect(() => registrar.confirm(pendingId, { redact: false })).toThrow(
        "invalid window name: Billing Retries",
      );
      expect(store.getPending(pendingId)).toBeDefined();
      expect(
        registrar.confirm(pendingId, { redact: false, edits: { name: "billing-retries" } }).card
          .name,
      ).toBe("billing-retries");
    });

    it("keeps every line that parsed before parseable, redacting its values one by one if need be", async () => {
      // `\u000A` then `KIA…`: the AWS pattern matches across the escape, and replacing that
      // match would break the escape. The value itself holds no key.
      const tricky = `{"type":"user","text":"\\u000A${AWS_TAIL} end","password":"${PASSWORD}"}`;
      expect(parses(tricky)).toBe(true);
      expect(parses(redactLine(tricky))).toBe(false);
      writeFileSync(sourceTranscript(), `${TOKEN_LINE}\n${tricky}\nnot json ${TOKEN}\n`);
      const { pendingId } = await begin();

      const record = registrar.confirm(pendingId, { redact: true });

      const lines = readFileSync(record.transcriptPath, "utf8").split("\n");
      expect(lines.map(parses)).toEqual([true, true, false, false]);
      expect(JSON.parse(lines[1])).toEqual({
        type: "user",
        text: `\n${AWS_TAIL} end`,
        password: "[REDACTED:password-assignment]",
      });
      expect(lines[2]).toBe("not json [REDACTED:github-token]");
      expect(scanForSecrets(lines.join("\n"))).toEqual([]);
    });

    it("fails a redaction that leaves a secret, and leaves the fork's transcript untouched", async () => {
      // A secret in a JSON key, on a line that must be redacted value by value: keys stay.
      const keyed = `{"${TOKEN}":"\\u000A${AWS_TAIL}"}`;
      writeFileSync(sourceTranscript(), `${keyed}\n`);
      const { pendingId } = await begin();
      const before = readFileSync(forkTranscript(), "utf8");

      expect(() => registrar.confirm(pendingId, { redact: true })).toThrow(
        "redaction left secrets in the transcript: github-token",
      );
      expect(readFileSync(forkTranscript(), "utf8")).toBe(before);
      expect(store.getPending(pendingId)).toBeDefined();
      expect(store.listWindows()).toEqual([]);
    });

    it("keeps the window store readable by this user only", async () => {
      const { pendingId } = await begin();

      const record = registrar.confirm(pendingId, { redact: false });

      expect(modeOf(join(home, "windows"))).toBe(0o700);
      expect(modeOf(windowDir(home, record.id))).toBe(0o700);
    });

    it("refuses to redact when the config does not support it", async () => {
      const r = makeRegistrar({ ...DEFAULT_CONFIG, redactionSupported: false });
      const { pendingId } = await begin(r);

      expect(() => r.confirm(pendingId, { redact: true })).toThrow("redaction not supported");
      expect(store.getPending(pendingId)).toBeDefined();
      expect(store.listWindows()).toEqual([]);
    });

    // Review Focus 4: registering the same session twice.
    it("tells a second registration of the session its earlier names and needs a new name", async () => {
      const first = registrar.confirm((await begin()).pendingId, { redact: false });

      const second = await begin();
      expect(second.alreadyRegisteredAs).toEqual([DRAFT.name]);
      expect(() => registrar.confirm(second.pendingId, { redact: false })).toThrow(
        "window name already exists",
      );
      expect(store.getPending(second.pendingId)).toBeDefined();

      const renamed = registrar.confirm(second.pendingId, {
        redact: false,
        edits: { name: "billing-retries-2" },
      });
      expect(renamed.card.name).toBe("billing-retries-2");
      expect(
        store
          .windowsForSourceSession(SOURCE)
          .map((w) => w.card.name)
          .sort(),
      ).toEqual(["billing-retries", "billing-retries-2"]);
      // The failed attempt left no backup behind.
      expect(readdirSync(join(home, "windows")).sort()).toEqual([first.id, renamed.id].sort());
    });

    it("rejects an unknown pending id", () => {
      expect(() => registrar.confirm("pend_00000000", { redact: false })).toThrow(
        "unknown pending registration: pend_00000000",
      );
    });
  });

  describe("sweepPending", () => {
    it("cancels registrations older than the given age, discarding their forks", async () => {
      const old = await begin();
      const later = new Registrar({
        store,
        runtime,
        config: DEFAULT_CONFIG,
        home,
        currentSession: () => session,
        env: { CLAUDE_CONFIG_DIR: claudeDir },
        now: () => new Date(NOW.getTime() + 25 * 60 * 60_000),
      });
      runtime.script("fork", { structured: DRAFT });
      const fresh = await later.begin();

      expect(await later.sweepPending(24 * 60 * 60_000)).toBe(1);

      expect(store.getPending(old.pendingId)).toBeUndefined();
      expect(store.getPending(fresh.pendingId)).toBeDefined();
      expect(runtime.calls.at(-1)).toEqual({ method: "discard", sessionId: "fork-1" });
    });
  });

  describe("cancel", () => {
    it("discards the fork and drops the pending registration", async () => {
      const { pendingId } = await begin();

      await registrar.cancel(pendingId);

      expect(runtime.calls.at(-1)).toEqual({ method: "discard", sessionId: "fork-1" });
      expect(store.getPending(pendingId)).toBeUndefined();
    });

    it("rejects an unknown pending id", async () => {
      await expect(registrar.cancel("pend_00000000")).rejects.toThrow(
        "unknown pending registration: pend_00000000",
      );
    });
  });
});
