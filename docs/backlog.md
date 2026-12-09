# Phase 1 backlog

Items parked or deferred during the Phase 1 build and final review (2026-12-08). Full detail lived in the build ledger; this file is the durable record.

## Parked at final review
- F4 secret-scan coverage (JWT, Bearer, API_KEY=, token=, user-less credential URLs) — Ruling: refuted as Important 2/3; Phase 1 windows stay local; add patterns before Phase 5 sharing; README states scanning is pattern-based — cost if wrong: a secret survives into a local-only window copy.
- 3 minor new breakages in fix diff (card rescan field joining; unterminated PEM tail line; >200-char quoted password with spaces) — Ruling: real, minor, scrub-hardening backlog before Phase 5 — cost if wrong: rare partial redaction in a local window.
- Broker.open overwrites 'suppressed' with 'opened' (release → cooldown, so a never-this-session window can be suggested again after the user opens it explicitly) — Ruling: an explicit open by the user outranks the earlier 'never'; revisit if it nags — cost if wrong: one extra suggestion.
- stale launch-state files after a killed Claude Code; CLAUDE_PID/wrapper fallback loses /clear following — Ruling: minor robustness backlog — cost if wrong: brief stale owner id until next SessionStart.
- F26, F36, F37, F39, F41, F42, F48, F49, F50, F51 minors not fixed by fix wave (reasons below) — Ruling: deferred to backlog; F50 (publishing gates) is handled in rename/README/publish steps — cost if wrong: polish items remain.

## Minor findings the fix wave did not take (from the final review)
- F26: Needs a new transcript-existence method on IncarnationRuntime (CLI runtime and fake). Until then ask returns the CLI's error and the idle sweep releases the incarnation.
- F36: The finding itself defers it to a later scrub hardening pass.
- F37: The finding itself defers it (broker edge cases).
- F39: The finding itself defers it (hook robustness).
- F41: The finding itself defers it (MCP server items).
- F42: The finding itself defers it (matcher, store, transcript, session and config polish).
- F48: Loading node:sqlite lazily would make openDb async for every caller. The README already requires Node 22.13+, and a hook crash on older Node does not block the prompt.
- F49: Deferred, except the R4/F12 owner tests (broker and shipped server entry), which were added.
- F50: Publishing gates come with the rename and follow-ups 13-14, before public release, not before merge.
- F51: The finding itself defers it (docs, scripts and model-wording items).

## Before windows can be shared (Phase 5)
- Broaden secret-scan patterns: JWT/Bearer/Basic auth, generic KEY=/token=/secret= assignments, user-less credential URLs, AWS secret beside the key id.

## Deferred from the Phase 2 build and the Phase 1 hardening (2026-12-09)

Small findings the task reviews deferred; the whole-branch review triaged them as fine to defer for main. Revisit before any entry point accepts recipe rules or runs writing children.

- (T1) globToRegExp treats [...] and {...} literally — some Edit rules may miss a lint warning (warnings only).
- (T1) hook/Bash tokens not split on ;&|= (fmt.sh; true missed)
- (T1) `..` after first glob char and leading whitespace not rejected (Read(*/../../.ssh/x))
- (T1) WebFetch hosts not lower-cased; localhost/169.254.x/`-` accepted (SSRF/metadata under threat model B)
- (T1) git runner row omits .git/config (core.hooksPath, fsmonitor)
- (T1) Bash substring match over-rejects (~/.sshfoo)
- (T1) rules.ts 412 lines holds grammar+glob+protected+warnings; split candidate
- (T1) `Read()`/`Edit()` with empty spec ("") skip the bare-tool rejection and read as cwd — add a rejection + test
- (T2) nested .claude/settings*.json Edit-denied but still readable (Read deny only at <d>/.claude)
- (T2) tmpBase checks only claude-<uid>, Sibyl home, config dir — not credential/extra paths; ctx.tmpRoot skips checks
- (T2) dataRoot uses os.homedir()/own env, not the run context — consider dataRoot(ctx)
- (T2) trailing-slash-only project spec (secrets/) anchored at root only — narrows
- (T2) PATH_RULE ignores Glob/Grep/NotebookEdit project denies (copied cwd-relative)
- (T2) CLAUDE.md symlink guard only blocks protected paths; any outside-repo target still read
- (T2) duplications dedupe/realPath/config-dir logic (run-env.ts:437, settings.ts:243, transcript.ts:18)
- (T2) run-env.ts 439 lines, four concerns — split candidate
- (T2) property test accepts weak match (settings.test.ts:228-229)
- (T2) dataRoot() calls tmpBase without `avoid` (can land inside a cwd; deny still applies unless cwd inside it)
- (T2) managed/enterprise settings not consulted for disableAllHooks
- (T3) sandbox-probe.ts:239-243 cleanup stops at first throwing discard
- (T3) sandbox-probe.ts:108 resumed sessionId not tracked
- (T3) isolation.live.test.ts cleanup asserted only via findTranscript (session-env, project dir not asserted)
- (T3) masked-read probe has no positive control (sub/plain.txt canary)
- (T3) sandbox status cached for runtime lifetime (MCP server needs restart after installing bwrap/socat)
- (T3) env/homeDir defaults derived twice (claude-cli.ts:196, :219)
- (T3) claude-cli.ts 508 lines, test 877 — split runProcess/signalGroup
- (T3) raw-CLI seed/probe runs may leave /tmp/claude-<uid>/<slug> task dirs
- (T3) writable turns with cwd=$HOME pay the 10,000-dir nested walk each time
- (T4) JUDGE_SCHEMA exported mutable (freeze / as const)
- (T4) custom shuffle drop/duplicate fail-safe untested
- (T4) judge.live.test.ts String(options.cwd) may rmSync <projects>/undefined — guard typeof string
- (T4) judge.live.test.ts unconditional console.log
- (T3b) guard may false-fail on another session's transient ~/.claude.json.tmp.* — allowlist that pattern for create/remove
- (T3b) TS harness signal handler removes dirs but neither kills live children nor runs guard.check()
- (T3b) placeholder net deletes legit run-created 0-byte files with placeholder names (e.g. touch .env.local); roots not resolve()d; lstat→unlink not atomic
- (T3b) run-env.ts:315 throwing rmSync skips .cc-writes + sweep with cleaned=true
- (T3b) 40-char fallback ignores `avoid` (cwd=/tmp); .length counts chars not bytes; ctx.tmpRoot bypasses; S1 doc should say 27–84 chars unmeasured
- (T3b) guard blind spots (content changes to already-dirty files; below top level of allowlisted entries)
- (T3b) assertLiveEnv uses resolve not realpath; doesn't refuse parent's real CLAUDE_CONFIG_DIR outside home
- (T3b) no test enforcing liveSpawn/useLiveHome in future live files and scripts
- (T3b) guarded-run.sh signal race before setsid; timeout lacks -k; refused scratch root left; second signal aborts on_exit
- (T3b) live-home signal test spawns 4 children in parallel, flaked once
- (final) settings.ts: a project rule `Read(/)` now also emits `Read(//root/**/)` (fail-closed behaviour change).
- (final) a dropped extraArgs value starting with `-` is printed as if it were a flag name.
- (final) the hook constructs ClaudeCliRuntime, so the dropped-flags stderr line prints per session-release hook run.
- (final) judge() removes its own dir with a bare rmSync; EACCES could reject judge().
- (final) placeholder net: a zero-byte placeholder-named file the user creates in the cwd or home during a copy run is removed (with a warning).
