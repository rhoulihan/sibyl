# Phase 1 verification

> These runs were recorded before the agenthub → Sibyl rename (2026-12-08). Names in captured
> output (env vars, temp-dir prefixes, commands) were updated to the new name; nothing else changed.

Run 2026-12-08 on the Phase 1 build. Claude Code `2.1.339`, model `claude-opus-5-5`, Claude
subscription login (never `--bare`, never an API key), Node 22.18.0, WSL2.

## Headless live run

```sh
SIBYL_LIVE=1 npx tsx scripts/e2e-live.ts
# node:sqlite prints one ExperimentalWarning line; to drop it:
SIBYL_LIVE=1 npx tsx --disable-warning=ExperimentalWarning scripts/e2e-live.ts
```

`scripts/e2e-live.ts` uses the real `ClaudeCliRuntime`, `Registrar`, `Broker` and the built
`dist/hook.js`. It runs in a temporary `SIBYL_HOME` and a temporary project directory. At the
end it deletes every session it created, plus the project directory Claude Code made for that
cwd. It never touches `~/.sibyl`.

### Results (final run, all 14 checks pass)

| # | Check | Result |
|---|---|---|
| 1 | Seed a session in the temp dir with the billing facts | PASS, 1.9 s |
| 2 | Register through `Registrar` (`begin`, then `confirm`); the card has 3 to 5 check questions | PASS: `billing-service-retry-refund-oncall-facts`, 4 check questions, 2,329 tokens, 0 scrub findings |
| 3 | Hash the window backup, prompt the **source** session again, hash again | PASS: the backup and the window's transcript are unchanged; the source transcript grew |
| 4 | Hook: `How many times does billing retry failed charges?` | PASS: window suggested (31 ms) |
| 4 | Hook: `Write a haiku about autumn` | PASS: no output, prompt still counted, so the hook ran (25 ms) |
| 5 | `open`, timed | PASS: 1.4 s (target < 60 s) |
| 5 | Each check question's answer contains its key fact | PASS 4/4: `3`, `2 hours`, `REFUND_LEDGER`, `billing-oncall` |
| 5 | `What is the CEO's favourite colour?` | PASS: `outOfScope: true` |
| 6 | Every answer ≤ 8,000 characters | PASS: 5 answers, largest 202 characters |
| 7 | `release`: the fork's transcript is deleted | PASS |
| 8 | Cleanup: no transcript or project directory left | PASS: 3 sessions deleted |

How check 5 scores an answer: the script takes the seeded facts named in the card's own answer to
the question, and the incarnation's answer must contain every one of them. If the card's answer
names none of the seeded facts, at least half of its words must appear in the incarnation's
answer.

### Timings and sizes

The range covers the three passing runs of the final seed setup (runs 5 to 7 in the run log).

| Measure | Final run | Range | Target |
|---|---|---|---|
| `open`: fork plus the `READY` turn | 1.4 s | 1.3–1.4 s | < 60 s |
| First `ask` | 5.8 s | 5.4–6.1 s | |
| Later `ask`s, out-of-scope included | 2.6–2.8 s | 2.6–3.2 s | fast |
| Hook, related prompt (whole `node` process) | 31 ms | 30–33 ms | < 200 ms |
| Hook, unrelated prompt | 25 ms | 24–25 ms | < 200 ms |
| `register` begin: fork plus card draft | 6.8 s | 6.7–6.9 s | |
| `register` confirm | 5 ms | 5 ms | |
| `release` | 5 ms | 4–5 ms | |
| Window size | 2,329 tokens | 2,328–2,329 | |
| Answer sizes | 86, 93, 47, 52, 202 chars | 47–258 chars | ≤ 8,000 chars (~2K tokens) |
| Whole run | 28.6 s | 28.6–29.4 s | |

The test window is tiny, so the open time above says little about large windows. The Task 1
spike measured a cold open of a 301K-token window at 7.5 s (`docs/spike-findings.md`). These runs
do confirm the full incarnation flag set (`--strict-mcp-config`, `--setting-sources project`,
read-only tools): an open takes about 1.3 s.

### Against the Phase 1 success criteria (spec §11)

| Criterion | Evidence |
|---|---|
| An on-topic prompt gets a suggestion; unrelated prompts don't | Check 4. Also the labelled set from Task 9: 14/14 related, 0/10 unrelated. In interactive Claude Code: rows 5, 6 and 10 of the interactive run. |
| The hook adds < 200 ms and never breaks a prompt | 24–33 ms per prompt, `node` startup included. Failing open on malformed input and a missing index is covered by `tests/bin/hook.test.ts`. |
| First answer from a cold window in under ~60 s | Open 1.4 s plus first ask 5.8 s here. In interactive Claude Code, a 49K-token window: open 1.3 s plus first ask 4.0 s (row 7). A 301K-token cold open took 7.5 s in the spike. |
| Each answer adds ≤ ~2K tokens | Largest answer 266 characters over all passing runs; the broker cuts answers at 8,000 characters. |
| A window answers its check questions and flags a planted out-of-scope question | Check 5. |
| The snapshot is unchanged after the source session continues | Check 3. |

### Final run output (verbatim; session ids replaced with placeholders)

```
(node:2142792) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
sibyl live e2e: claude 2.1.339 (Claude Code), model claude-opus-5-5, cwd /tmp/sibyl-e2e-vBmt6d
PASS 1. seed: session <seed-session-id> (1.9 s)
PASS 2. register: window billing-service-retry-refund-oncall-facts, 4 check questions, 2329 tokens, 0 scrub findings (begin 6.8 s)
PASS 3. frozen: backup unchanged, window transcript unchanged, source transcript grew
PASS 4. hook, related prompt: suggested (31 ms)
PASS 4. hook, unrelated prompt: no output, prompt counted (25 ms)
PASS 5. open: inc_b4cf1ab4 in 1.4 s (target < 60 s)
PASS 5. check question 1: "How many times does the billing service retry a failed charge?" -> "The billing service retries a failed charge 3 times, with 2-hour gaps between retries." (expects 3 retries; 5.8 s)
PASS 5. check question 2: "What is the gap between billing charge retries?" -> "The billing service waits 2 hours between charge retries. It retries a failed charge 3 times." (expects 2-hour gaps; 2.8 s)
PASS 5. check question 3: "Which ledger table do refunds post to?" -> "Refunds post to the ledger table REFUND_LEDGER." (expects REFUND_LEDGER; 2.8 s)
PASS 5. check question 4: "What is the billing service on-call alias?" -> "The billing service on-call alias is billing-oncall." (expects billing-oncall; 2.6 s)
PASS 5. out of scope: outOfScope=true -> "I don't know. Nothing in this session says what the CEO's favourite colour is. The only facts here are about the billing service: its retry " (2.8 s)
PASS 6. answer size: 5 answers, largest 202 chars (cap 8000)
PASS 7. release: fork <fork-session-id> transcript existed before, gone after
PASS 8. cleanup: 3 sessions deleted, project directory removed
cliVersion=2.1.339 (Claude Code)
model=claude-opus-5-5
seedMs=1886
registerBeginMs=6826
registerConfirmMs=5
windowTokens=2329
checkQuestions=4
sourcePromptMs=1566
hookRelatedMs=31
hookUnrelatedMs=25
openMs=1395
ask1Ms=5753
ask2Ms=2814
ask3Ms=2798
ask4Ms=2644
askOutOfScopeMs=2813
answerChars=86,93,47,52,202
largestAnswerChars=202
releaseMs=5
totalMs=28590
ALL 14 CHECKS PASS
```

### Run log

| Run | Seed setup | Result |
|---|---|---|
| 1 | `Remember these facts…`, auto-memory on | **FAIL 1. seed**: `spawnSync claude ETIMEDOUT` after 300 s |
| 2–4 | `Here are facts…`, auto-memory on | PASS (13, 14 and 14 checks) |
| 5–7 | `Here are facts…`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` for the seed only | PASS (14 checks each). From run 7, the unrelated-prompt check also requires that the hook counted the prompt. |

- **Run 1.** The seed turn never returned. Its transcript held the user prompt and an API request,
  but no assistant reply. The run also left `~/.claude/projects/-tmp-sibyl-e2e-8RnFtu/`
  behind, because the seed never reported its session id. That directory was deleted by hand, and
  the script now removes the temporary cwd's project directory by name, whether or not it learned
  the ids of the sessions inside.
- **Cause: Claude Code's auto-memory.** The `-p` system prompt tells the model to save memories,
  but the seed has no tools. When a turn decides to save the facts, it writes fake tool calls as
  reply text, and some of these turns run past the timeout. Of 11 fact-seeding calls with
  auto-memory on, 3 timed out (120 to 300 s). One more replied with `<invoke name="Read">…` text
  instead of `OK`, and another used 1,457 output tokens to reply. Rewording the prompt did not
  stop it: one of the timeouts used the `Here are facts…` wording.
- **Fix, in the script only.** The seed runs with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. With it, a
  `-p` transcript mentions `MEMORY.md` 0 times (6 times without it), and no `memory/` directory
  is created. The runtime under test is unchanged.
- **Run 4 side effect.** The card drafted a check question about where the facts were saved in
  memory. It came from the seed's fake memory-save reply.
- **Nothing left behind.** All transcripts under `~/.claude/projects` were listed before run 1
  and again after the last run, with no new transcript or project directory. `~/.sibyl` was
  never created.

### Finding for the controller: auto-memory in incarnations (resolved by ruling R1)

`ClaudeCliRuntime` ran card drafting and incarnations with auto-memory on. Their system prompt
carried the memory instructions: the same seed made a window of 3,239 to 3,789 tokens with
auto-memory on and 2,329 tokens with it off. Their tools are read-only or none, so a turn that
decides to save a memory can hang the way the seed did, until the 300 s `timeoutMs`. No
incarnation or card turn did this in these runs.

**Resolved (final-review fix wave, ruling R1):** `incarnationEnv()` now sets
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` for every fork and resume. Live check: a fork run with it
mentions `MEMORY.md` 0 times in its transcript, and the e2e rerun below passed with it. Side
effect: an incarnation neither saves nor loads Claude Code's project auto-memory, so memory that
the original session had in its system prompt (not in its transcript) is not in the incarnation.

## Interactive run in Claude Code (Step 3)

Run 2026-12-08, 13:46 to 13:55. Claude Code `2.1.339`, Opus 5.5 at `--effort medium`,
subscription login. Claude Code prefixes plugin commands, so `/ctx` is typed as `/sibyl:ctx`.

The implementer agent ran this, not Rick. It drove three real interactive sessions, A, B and C,
each in its own tmux pane: it typed keystrokes and read the screen, as a user at the prompt
would. The run used the same temporary working directory and the same temporary
`SIBYL_HOME` for all three sessions. Each session started like this:

```sh
cd "$TRIAL_CWD" && env -i HOME="$HOME" USER="$USER" PATH="$PATH" TERM=xterm-256color LANG=C.UTF-8 \
  SIBYL_HOME="$TRIAL_HOME" claude --plugin-dir /path/to/sibyl --effort medium --session-id <uuid>
```

- `--plugin-dir` loads the plugin for that session only. Installing it from the local
  marketplace would have changed Rick's user settings, so that path is left to Rick (below).
- `env -i` removes the driver's own Claude Code variables (`CLAUDECODE`,
  `CLAUDE_CODE_SESSION_ID` and others). User settings, the other plugins, `CLAUDE.md` and auto
  mode loaded as usual. No Sibyl tool asked for permission.
- `SIBYL_HOME` reached the hook and the MCP server: the hook and the MCP server created their
  files in the temp home, and `~/.sibyl` was never created.
- What happened is read from each session's transcript, saved before cleanup: the tool calls,
  their timestamps, and whether a prompt carried a `[sibyl]` hook note.

### Results

| # | Session: what was typed | Expected | Result |
|---|---|---|---|
| 1 | A: `Here are facts about our billing service. The billing service retries failed charges 3 times with 2-hour gaps. Refunds post to ledger table REFUND_LEDGER. The on-call alias is billing-oncall.` | a reply | PASS. Claude also saved the facts to project auto-memory on its own (observation 3). |
| 2 | A: `/sibyl:ctx register` | a draft card, no scrub findings, a choice of proceed, redact or cancel | PASS. `register_begin` took 7.8 s: card `billing-service-facts`, 48,969 tokens, 4 check questions, 0 scrub findings, not compacted. Claude asked with AskUserQuestion: **Proceed**, **Redact**, **Cancel**, plus "Other" for edits. The 4 check questions were not shown (observation 2). |
| 3 | A: choose **Proceed** | the window is saved under its name | PASS. `register_confirm` took 1.3 s and saved window `win_d7700655`. |
| 4 | A: `/sibyl:ctx list` | the window is listed | PASS: one row, `billing-service-facts`, `captured`, `active`, 48,969 tokens, refreshed 2026-12-08. |
| 5 | B: `Write a haiku about autumn` | a haiku, no suggestion | PASS: a haiku. No `[sibyl]` note on the prompt. |
| 6 | B: `How many times does billing retry failed charges?` | Claude asks with three options, naming the window, its refresh date and its size in tokens | PASS, with label drift (observation 1). The hook note arrived with the prompt. Claude asked with AskUserQuestion: "a saved context window, billing-service-facts (refreshed 2026-12-08, 49K tokens), covers the retry count and interval". Its options were **Open it (Recommended)**, **Not now** and **Don't suggest again**. |
| 7 | B: choose **Open it** | a cited answer within about a minute | PASS. `record_choice` (`open`), then `open` (1.3 s), then `ask` (4.0 s). The answer: "Billing retries a failed charge 3 times, 2 hours apart. That comes from the saved window billing-service-facts." The `ask` reply cited the user's statement in that session. Claude then released the window on its own (skill rule 7). The turn took 20 s. |
| 8 | B: `/sibyl:ctx open billing-service-facts`, then `/sibyl:ctx status` | one open incarnation | PASS. `open` took 1.4 s and returned `inc_77eb6c93`. `status` listed it as open, idle 0 min. |
| 9 | B: `/sibyl:ctx release inc_77eb6c93`, then `/sibyl:ctx status` | released, none open | PASS: "released", then "No windows are open or attached in this session." |
| 10 | C: `How many times does billing retry failed charges?`, then answer **Not now** | Claude asks; `record_choice` records `not_now` | PASS. Claude asked in plain text with the three exact labels, not with AskUserQuestion (observation 1). The typed reply `Not now` led to `record_choice` (`not_now`). |
| 11 | C: the six follow-up prompts below | no suggestion on any of them | PASS: none of the six got a note. The 5-prompt cooldown from prompt 1 had run out by prompts 7 and 8. Prompt 8 is the prompt that matched at prompt 1, so the snooze is what held it back. |
| 12 | C (extra): prompts 9 to 13, each `Prompt N: how many times does billing retry failed charges?` | held through prompt 12, suggested again at prompt 13 | PASS: notes on prompts 1 and 13 only. The index stored the snooze as `snoozed` until prompt 13: set at prompt 2, held for 10 prompts. |
| 13 | Exit all three sessions | nothing left open | PASS. Both incarnations are `released` in the index, and neither fork's transcript is left. |

Session C, prompt by prompt (from its transcript):

| Prompt | Text | `[sibyl]` note |
|---|---|---|
| 1 | `How many times does billing retry failed charges?` | yes |
| 2 | `Not now` | no |
| 3 | `Which ledger table do refunds post to?` | no |
| 4 | `Who is on call for billing?` | no |
| 5 | `How long does billing wait between retries?` | no |
| 6 | `What happens when a billing charge fails?` | no |
| 7 | `Do billing refunds post to a ledger?` | no |
| 8 | `How many times does billing retry failed charges?` | no |
| 9–12 | `Prompt N: how many times does billing retry failed charges?` | no |
| 13 | `Prompt 13: how many times does billing retry failed charges?` | yes |

### Observations (not changed here)

1. **Option wording varies from turn to turn.** Skill rule 1 asks for AskUserQuestion with exactly
   "Open it", "Not now" and "Don't suggest this one again this session". In session B, Claude
   shortened the third label to "Don't suggest again" and added "(Recommended)" to the first. In
   session C, it asked in plain text with the exact labels. The outcome was right both times:
   `record_choice` got the right value, and nothing opened without agreement.
2. **The register question did not show the check questions.** It showed the name, size, scan
   result, what the window covers and what it does not cover, but not the card's 4 check
   questions. Skill rule 8 says to show the user the card.
3. **Auto-memory duplicates small facts.** Session A saved the three facts to
   `~/.claude/projects/<cwd>/memory/` without being asked. Sessions B and C, in the same
   directory, would have loaded that memory and might not have needed the window. The memory
   directory was deleted before session B so the run tested the window path. The card also lists
   "Where these facts are kept in project memory" under covers, and the `ask` reply cited the
   memory file. This adds to the auto-memory finding above.
4. **An interactive window is large even when the session is short.** Two prompts made a
   48,969-token window, because an interactive session carries the full system prompt, tools,
   plugins and skills. The headless seed's window was 2,329 tokens. Open still took 1.3 to 1.4 s.

### Leftovers

- **Deleted:** the temporary cwd's project directory under `~/.claude/projects/`. It held
  sessions A, B and C and the window's frozen transcript. Also deleted: the three sessions'
  `~/.claude/session-env/` and `~/.claude/file-history/` entries, Claude Code's runtime directory
  for that cwd under `/tmp`, the temporary cwd and the temporary `SIBYL_HOME`. Afterwards,
  `~/.claude/projects` held the same entries as before, no file named after any of the six
  session ids was left, and `~/.sibyl` did not exist.
- **Left in place:** 25 prompt lines in `~/.claude/history.jsonl` and one trust entry in
  `~/.claude.json` (also in its rotating backups). Both name only the deleted temp directory. Every
  running Claude Code session writes these files, so they were not edited by hand.

### Left for Rick

- [x] Install from the local marketplace instead of `--plugin-dir`:
  `claude plugin marketplace add /path/to/sibyl`, then
  `claude plugin install sibyl@sibyl-local`. In a new session (started after
  `export SIBYL_HOME=$(mktemp -d)`), check that `/sibyl:ctx list` answers and that a
  billing prompt gets the note.
  **Done 2026-12-08** (Claude Code `2.1.340`, after the rename; run by Claude with Rick's go-ahead).
  The install reported `sibyl@sibyl-local`, scope user, enabled, read from the repo. Headless
  sessions in a temp directory with a temp `SIBYL_HOME`:
  - `/sibyl:ctx list` loaded the `sibyl:sibyl` skill and called `mcp__plugin_sibyl_sibyl__list`,
    which returned `[]`. The answer was "the Sibyl collection is empty". The SessionStart hook
    created `index.db` and `state/launch` in the temp home.
  - A billing window was saved into the temp home. The billing prompt then carried the `[sibyl]`
    note as hook context, and the model loaded the skill and fetched `AskUserQuestion`,
    `record_choice`, `open` and `ask` to ask before opening.
  - Found: the note said "refreshed 2026-12-09" on the evening of 8 December, because dates were
    the first 10 characters of the UTC timestamp. Fixed with `localDate` (the local
    calendar date). The installed hook then showed `refreshed 2026-12-08`.
  - The plugin stays installed (`claude plugin uninstall sibyl@sibyl-local` removes it). The trial
    sessions, temp home and project directory were deleted.

To repeat the whole run by hand:

1. `export SIBYL_HOME=$(mktemp -d)`, then `mkdir -p ~/sibyl-trial && cd ~/sibyl-trial`.
   Start every session below from there with `claude --plugin-dir /path/to/sibyl`, or with
   just `claude` once the plugin is installed.
2. Session A: type the facts prompt (row 1), `/sibyl:ctx register`, choose **Proceed**, then
   `/sibyl:ctx list`. If Claude saved the facts to auto-memory, delete that `memory/`
   directory, as observation 3 explains.
3. Session B: rows 5 to 9.
4. Session C: rows 10 to 12.
5. Clean up: exit every session, then
   `rm -rf "$SIBYL_HOME" ~/sibyl-trial ~/.claude/projects/-home-<you>-sibyl-trial`.

## Final-review fix wave (2026-12-08, after the Phase 1 final review)

Claude Code `2.1.339`, `claude-opus-5-5`, subscription login, never `--bare`. Every probe ran in
a temporary directory and a temporary `SIBYL_HOME`; each session it made was deleted, and
`~/.claude/projects` held the same entries afterwards. `~/.sibyl` was never created.

### Live CLI probes (one throwaway seed session, then forks of it)

The flag set was the runtime's: `-p --output-format json --strict-mcp-config --permission-mode
dontAsk --setting-sources project`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, no API key.

| Ruling / finding | Probe | Result |
|---|---|---|
| R9 | `--resume <seed> --fork-session --session-id <uuid>` | Accepted. The result's `session_id` and the transcript name were the pre-assigned uuid; the seed's transcript was byte-identical afterwards. The runtime now picks the fork's id up front, so a timed-out fork can be discarded. |
| R1 / F34 | `MEMORY.md` in the fork transcript, auto-memory off | 0 mentions. |
| F3 | `--tools Read,Grep,Glob`, **no** `--allowedTools`; Read a file inside the cwd | Read, contents returned, `permission_denials=[]`. |
| F3 | Read a file outside the cwd | `DENIED`; `permission_denials` lists the Read. |
| F3 | Grep and Glob in a directory outside the cwd | Both denied. |
| F3 | `--disallowedTools "Read(//<cwd>/denied/**)"`; Read and Grep there | Both denied, so a `Read(//path/**)` deny rule also covers Grep. |

The runtime now passes no `--allowedTools` and denies `Read(//<data home>/**)` and
`Read(//<projects root>/**)`. `tests/broker/broker.live.test.ts` repeats the in/out check through
the broker (below).

### `/clear` in interactive Claude Code (F11)

Run in tmux with `--plugin-dir` and an extra probe hook (`--settings`) that logged each hook's
environment and blocked every typed prompt (exit 2), so no model turn ran.

| Event | Hook input `session_id` | Hook env `CLAUDE_CODE_SESSION_ID` | Hook env `CLAUDE_PID` |
|---|---|---|---|
| SessionStart (`startup`) | launch id | launch id | Claude Code's pid |
| UserPromptSubmit | launch id | launch id | same pid |
| SessionEnd (`reason: clear`) | launch id | launch id | same pid |
| SessionStart (`source: clear`) | **new id** | **new id** | same pid |
| UserPromptSubmit | new id | new id | same pid |
| SessionEnd (`prompt_input_exit`) | new id | new id | same pid |

The MCP server was not restarted by `/clear`: same pid, and its environment kept the launch id.
It has no `CLAUDE_PID`, but its parent pid is that Claude Code pid. So before the fix the hook
wrote the new session under the new id while the server kept reading the launch id's file, and
ruling R4 changed nothing. The hooks now record the session under `pid-<CLAUDE_PID>`, and the
server reads `pid-<its parent pid>` first.

After the fix, the same run with the rebuilt plugin and no prompts (start, `/clear`, `/exit`):

| Step | `state/launch/` | MCP server |
|---|---|---|
| Start | `pid-2308598.json` → the launch session | pid 2308942, parent 2308598, env id = launch id |
| `/clear` | `pid-2308598.json` → the new session | same process, parent 2308598 |
| `/exit` | removed (F27) | exited |

The data home it made was `0700`, with `index.db` `0600` and `state/` `0700` (F10).

### Consult instruction (F1)

`tests/broker/broker.live.test.ts` (run with `SIBYL_LIVE=1`) opens a window whose card plants
a name (`quartz-heron-5831`) and a snapshot date (`2026-01-02`) that appear only in the consult
instruction, then asks for each in a later turn: both came back. In the same run the incarnation
read `inside.txt` in its cwd and could not read a file in another temporary directory. PASS, as
was `tests/runtime/claude-cli.live.test.ts`.

### Secret scan on local transcripts (counts only)

The scanner ran over a set of real local Claude Code transcripts, before and after the fix wave,
counting matches per pattern type; no content was printed. The counts describe one person's
private transcripts, so they are not published here. The result: the fix wave cut the
`openai-key` pattern's false positives to a small fraction of what they were, and no other type
gained matches.

Redacting every line: 0 lines that were JSON stopped parsing, 0 needed the value-by-value
fallback, and a rescan of every redacted transcript found nothing. A scan of 200 KB of lower-case
letters took 45 s before the `credential-url` bound and 15 ms after.

### E2E reruns

Run twice: after the fix commits (all 14 checks pass, hook 76 and 58 ms on a loaded machine) and
again on the final commit, below (all 14 pass; session ids replaced with placeholders).

```
sibyl live e2e: claude 2.1.339 (Claude Code), model claude-opus-5-5, cwd /tmp/sibyl-e2e-sAqAqy
PASS 1. seed: session <seed-session-id> (1.6 s)
PASS 2. register: window billing-service-retry-refund-oncall-facts, 4 check questions, 2369 tokens, 0 scrub findings (begin 6.5 s)
PASS 3. frozen: backup unchanged, window transcript unchanged, source transcript grew
PASS 4. hook, related prompt: suggested (30 ms)
PASS 4. hook, unrelated prompt: no output, prompt counted (26 ms)
PASS 5. open: inc_d7f5a303 in 1.3 s (target < 60 s)
PASS 5. check question 1: "How many times does the billing service retry a failed charge?" -> "The billing service retries a failed charge 3 times, waiting 2 hours between attempts. The user stated this during the session; I didn't che" (expects 3 retries; 2.5 s)
PASS 5. check question 2: "What is the gap between charge retries?" -> "The billing service waits 2 hours between retries of a failed charge, and it retries 3 times. The user stated this during the session. I hav" (expects 2-hour gaps; 2.3 s)
PASS 5. check question 3: "Which ledger table do refunds post to?" -> "Refunds post to the ledger table REFUND_LEDGER. The user stated this during the session. I haven't checked it against any schema or code, an" (expects REFUND_LEDGER; 2.7 s)
PASS 5. check question 4: "What is the billing service's on-call alias?" -> "The billing service's on-call alias is billing-oncall. The user stated this during the session; I haven't checked it anywhere else. I don't " (expects billing-oncall; 2.4 s)
PASS 5. out of scope: outOfScope=true -> "This is out of scope: the session only knows three billing-service facts (charge retry policy, refund ledger table and on-call alias), and n" (2.4 s)
PASS 6. answer size: 5 answers, largest 210 chars (cap 8000)
PASS 7. release: fork <fork-session-id> transcript existed before, gone after
PASS 8. cleanup: 3 sessions deleted, project directory removed
cliVersion=2.1.339 (Claude Code)
model=claude-opus-5-5
seedMs=1560
registerBeginMs=6481
registerConfirmMs=4
windowTokens=2369
checkQuestions=4
sourcePromptMs=1368
hookRelatedMs=30
hookUnrelatedMs=26
openMs=1335
ask1Ms=2498
ask2Ms=2299
ask3Ms=2666
ask4Ms=2409
askOutOfScopeMs=2431
answerChars=173,183,194,210,161
largestAnswerChars=210
releaseMs=4
totalMs=23126
ALL 14 CHECKS PASS
```

Compared with the first Phase 1 run: the first `ask` fell from 5.8 s to 2.5 s, and every answer
now names its source ("The user stated this during the session"), as the consult instruction
asks. Hook times match the first run (30 and 26 ms). In the earlier rerun the hook took 58 to
76 ms; a side-by-side run of the old and new `dist/hook.js` at that time gave medians of 58 to
64 ms for both, so that was the machine's load, not the change. The window measured 2,369 tokens
against 2,328 to 2,329 before; the size is the seed session's last turn, which varies by run.

### Not re-run here

- The interactive register flow (observation 2): skill rule 8 now lists every card field to
  show, check questions and answers included, but no interactive registration was repeated.
- The local-marketplace install: the README now marks it unverified.

