# Spike S2: compaction in headless sessions

Phase 2 go/no-go spike S2 (design spec §6.0). Run 2026-12-08 (UTC 2026-12-09) with live `claude -p`
children. Every decisive claim below has the command that shows it and the observed output.

- CLI `2.1.340 (Claude Code)`, model `claude-opus-5-5` (context window 1,000,000), Claude
  subscription. No `--bare`; `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` unset in every child.
- Children ran with the runtime's flags (`src/runtime/claude-cli.ts`): `-p --output-format json
  --tools "" --permission-mode dontAsk --strict-mcp-config --setting-sources project`, plus
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `SIBYL_INCARNATION=1`, from a temp cwd.
- 17 sessions in two temp cwds. All transcripts and project dirs were deleted afterwards.

**Verdict: GO.** All four things S2 had to establish are now known:

1. A fork of a compacted session does **not** carry the pre-compaction lines.
2. Compaction can be forced headlessly, by hand or automatically.
3. Headless sessions do auto-compact.
4. Auto-compaction can be turned off per process.

Because of (1), §6.3 takes its second branch: recovery reads a **source snapshot saved at
registration**. Because of (4), the §7.3 budgets are not the only guard.

## Values (later tasks read these)

| Key | Value |
|---|---|
| `forkCarriesPreCompactionLines` | `no`. A fork starts at the **latest** `compact_boundary`: the summary, the tail auto-compaction kept, and later turns. |
| `sourceKeepsPreCompactionLines` | `yes`. The transcript is append-only: the pre-compaction prefix stays byte-identical, across two compactions. |
| `forceManualCompaction` | `claude -p --resume <id> "/compact"`. The JSON result has `"local_command":"compact"`, `"num_turns":0`, `"result":""`. |
| `forceAutoCompaction` | env `CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8`, giving a threshold of 6,400 tokens. Needs about 6.5K context and at least 2 assistant replies. |
| `headlessAutoCompacts` | `yes`, for both `-p --resume` and `-p --resume --fork-session` runs. |
| `autoCompactThreshold` | `effectiveWindow − ~13K`, where `effectiveWindow = window − 20,000`. With the override: `effectiveWindow × pct / 100`. |
| `defaultEffectiveWindow` (this machine, Sibyl's flags) | `980000`, so compaction comes at about 967K (about 97% of 1M). `--autocompact 400k` gives `380000`. |
| `disableAutoCompactPerProcess` | `--settings '{"autoCompactEnabled":false}'`. A project file cannot undo it. |
| `disableAllCompactionPerProcess` | env `DISABLE_COMPACT=1`. A project env block cannot undo it. It also blocks `/compact`. |
| `envDisableAutoCompactAloneIsSafe` | `no`. A project `.claude/settings.json` `env` block with `"DISABLE_AUTO_COMPACT":"0"` overrides the process env, and the session compacted. |
| `contextFullWhenDisabled` | exit 1, `"result":"Prompt is too long"`, `"is_error":true`, `"terminal_reason":"blocking_limit"`, no API call, no compaction. |
| `compactionMarker` | transcript line `{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"manual"\|"auto","preTokens":N,...}}` |
| `jsonResultCompactionField` | none. Hints only: `num_turns` is one higher on a turn that auto-compacted, and `usage` drops. |
| `streamJsonCompactionEvent` | `{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger","pre_tokens","post_tokens",...}}` |

## Recommendations

### What recovery distill should read (§6.3)
- **Use a source snapshot saved at registration, not the window store's fork copy.** The fork copy
  holds nothing from before the last boundary (E3, E4, E6).
- When a session is registered and its transcript has a `compact_boundary`, `confirm` also copies
  the **source** session's `.jsonl` into the window dir, for example as `source.jsonl`, with the
  same redaction the user chose for the fork.
- The source transcript keeps everything (E2), but nothing guarantees it stays there:
  - Claude Code's transcript cleanup deletes old files.
  - `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1` trims the history from before a compaction once a file
    passes 5 MB (docs; not exercised).
  - So snapshot at registration time.
- **Render only `type:"user"` and `type:"assistant"` lines that come before each
  `compact_boundary`.**
  - The transcript also holds `api-request-blob` lines that repeat the prompt content. The noise
    marker appeared in one of them. Skip these, or the chunks will repeat content.
  - Messages that auto-compaction kept appear again after the boundary.
    `compactMetadata.preservedMessages.uuids` lists them.
- **Say "cannot recover"** when the snapshot's first conversation line is already a
  `compact_boundary` (`parentUuid:null`), because the snapshot holds nothing before it.
  - That happens when the source was itself started as a fork of a compacted session.
  - Its `derived-from` line names the ancestors, e.g. `{"id":"<parent>","via":"compact"}` and
    `{"id":"<parent>","via":"fork"}`. A later version could follow that lineage. Not built here.
- `analyzeTranscript` on the fork copy sees only the **latest** boundary's `preTokens`. In E6 it
  saw 3349 for the latest boundary against 8409 for the first. Read the max from the source
  snapshot instead.

### Guaranteeing copies never compact (§7.3)
- Add `--settings '{"autoCompactEnabled":false}'` to every copy (incarnation) run. Proven:
  - on resume and fork runs (E7);
  - and against a hostile project file that sets `env.DISABLE_AUTO_COMPACT="0"` plus
    `autoCompactEnabled:true` (E8, run 2).
  - `--settings` sits above project settings, and docs say a later scope can't turn auto-compact
    back on once one turned it off.
  - If S1 ends up passing a per-run settings file, merge this key into it.
- Also add `DISABLE_COMPACT=1` to `incarnationEnv()`. It also blocks a manual `/compact` (E9), and
  a project env `"0"` did not undo it (E8, runs 5 and 6). `askPrompt` already prefixes
  `Question: `, so a question cannot run `/compact`.
- **Don't rely on env `DISABLE_AUTO_COMPACT=1` alone.** A project `env` block overrode it and the
  fork compacted (E8, run 1).
- Treat `terminal_reason:"blocking_limit"` (or `result:"Prompt is too long"` with `is_error:true`)
  as **"copy is full: release it (save, split or discard) first."**
  - With compaction off this is what happens at the limit (E10).
  - The transcript gets a synthetic assistant line (`model:"<synthetic>"`,
    `isApiErrorMessage:true`, `apiError:"prompt_too_long"`). `realUsage` already skips it.
- Defence in depth: after each `ask`, check the copy's transcript for a new `compact_boundary`. If
  one appears, refuse to save that copy as a version.
- **Dynamic workers** should compact (decision 4). Their own transcript keeps the pre-compaction
  history (E2), so checkpoints can read it, as long as Sibyl backs it up. Delete
  `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC` from every child's env.

### How tests can produce a compacted session cheaply
- **Unit tests:** a fixture transcript with a boundary line shaped like the ones in E1 and E4. No
  CLI is needed.
- **Live, manual (cheapest):**
  - Seed one turn, about 2.4K context with Sibyl's flags.
  - Then run `claude -p --resume <id> "/compact"`.
  - About 6 s and one summarizer call (about 2K input and 0.7K output tokens, plus cache),
    `trigger:"manual"`. It works on a single exchange.
- **Live, automatic:**
  - Use a session of at least 6.5K tokens with **at least 2 assistant replies**, e.g. a seed with a
    200-line padding table, then one more turn.
  - Resume it with `CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8`.
    About 9.5 s, `trigger:"auto"`.
  - Keep the threshold above the fixed prefix (about 4.7K with Sibyl's flags). At `PCT=5` the
    debug log said `fixed prefix ~4696 > threshold 4000 — compaction cannot help`.
  - With a single exchange it bails with `Reactive compact: no assistant messages in summarize set,
    bailing`.
- **Marker for "pre-compaction content":** a padding table of random hex. The summary abbreviated it
  (`[NOISE-001 … NOISE-200 hex values]`), so grepping for one hex value is a clean test of whether
  raw pre-boundary lines are present. Grepping for a seeded fact is not: the summary repeats the
  facts word for word (E1).

## Evidence

### Harness
Every run used this function, with `CWD` set to a temp dir:
```bash
cl() { # cl [VAR=val ...] -- claude-args...
  local envs=(); while [ "$1" != "--" ]; do envs+=("$1"); shift; done; shift
  (cd "$CWD" && env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID \
     SIBYL_INCARNATION=1 SIBYL_HOME=$T/sibylhome CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 "${envs[@]}" \
     claude -p --output-format json --model claude-opus-5-5 --tools "" --permission-mode dontAsk \
     --strict-mcp-config --setting-sources project "$@")
}
```
`PROJ` is `~/.claude/projects/<cwd with / and . turned into ->`. `summ.py` prints one row per
transcript line: index, `type`, `subtype`, `uuid[:8]`, `parentUuid[:8]`, `logicalParentUuid[:8]`,
length, content head.

### E1. Manual compaction works headlessly
```
cl -- --session-id $SEED "Please remember these facts for later. Fact 1: The vault code is AZURE-PELICAN-42. Fact 2: ... Fact 4: The fallback port is 47113. Reply only with OK."
  -> result "OK"; usage cache_creation 1739 + cache_read 649 (about 2.4K context with Sibyl's flags)
cl -- --resume $SEED --debug-file $T/out/compact.debug "/compact"
  -> exit 0, 6.3 s: {"num_turns":0,"result":"","local_command":"compact","is_error":false,...}
```
The transcript grew from 24 to 44 lines. The new lines include:
```
{"parentUuid":null,"logicalParentUuid":"2e5ea243-…","type":"system","subtype":"compact_boundary","content":"Conversation compacted",
 "compactMetadata":{"trigger":"manual","preTokens":2394,"durationMs":5619,"postTokens":785,"cumulativeDroppedTokens":1609,…},"uuid":"e2baafba-…",…}
user 12faa508 isCompactSummary=true  "This session is being continued from a previous conversation that ran out of context. …"
```
- The summary quoted all four facts word for word, and the whole first user message.
- It ends with `read the full transcript at: <source .jsonl path>`.
- `logicalParentUuid` is the last message before the boundary, and `parentUuid` is null: the chain
  restarts at the boundary.
- In the debug log, manual `/compact` runs through `Reactive compact: … last resort`, then
  `[API REQUEST] … source=compact`.

### E2. The source transcript keeps the pre-compaction lines
```
cp $PROJ/$SEED.jsonl before.jsonl   # before /compact
cmp <(head -c $(stat -c %s before.jsonl) $PROJ/$SEED.jsonl) before.jsonl && echo PREFIX_IDENTICAL
  -> PREFIX_IDENTICAL
```
The same check passed after the auto-compaction of session A (E4). After A was compacted a second
time (E6), the noise hex was still in 3 of A's lines: `grep -c ae20f0e18a47d2aca956cc94b421562c
$PROJ/$A.jsonl` printed `3`. They were the `queue-operation`, the original `user` message and an
`api-request-blob`.

### E3. A fork of a manually compacted session starts at the boundary
```
cl -- --resume $SEED --fork-session --session-id $FORK "What is the vault code? Answer with the code only."
  -> {"session_id":"<fork-id>","result":"AZURE-PELICAN-42"}; source transcript byte-identical afterwards
for u in 4237899a 89508ffd 2e5ea243; do grep -c "\"uuid\":\"$u" source / fork; done
  -> 4237899a source=1 fork=0   (original user message)
     89508ffd source=1 fork=0   (original "OK" reply)
     2e5ea243 source=1 fork=0   (last pre-boundary line)
```
The fork's first conversation line is the boundary: line 7 is `system compact_boundary e2baafba
p= lp=2e5ea243`, then the summary, then the new turn. Its `derived-from` line is
`{"sessions":[…{"id":"<seed-id>","via":"compact"},{"id":"<seed-id>","via":"fork"},…]}`. The
fork answered correctly only because the summary carried the fact.

### E4. Auto-compaction in a `-p --resume` run, and the fork loses raw pre-compaction content
Seed A is the four facts plus 200 lines `NOISE-001…NOISE-200: <32 random hex>`, then "Reply only
with OK.". That gives about 8.3K context tokens (cache_creation 6632 + cache_read 1711 + 2). B, C and E were forked from A with a trivial turn
before A compacted. Each is 8,360 tokens.
```
cl CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=5 -- --resume $A --debug-file A2.debug "What is the fallback port? ..."
  -> "47113", no boundary. Debug: autocompact: … level=compact effectiveWindow=80000
     [WARN] autocompact: fixed prefix ~4696 > threshold 4000 — compaction cannot help
     [INFO] Reactive compact: no assistant messages in summarize set, bailing
cl CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8 -- --resume $A --debug-file A3.debug "What is the ferry time? ..."
  -> 9.8 s, {"result":"06:15","num_turns":2}; usage now 3,344 context (was 8.4K)
     Debug: autocompact: … level=compact effectiveWindow=80000 / routing through reactive (thresholdSource=env) / [API REQUEST] … source=compact
```
The boundary line added to A:
```
{"parentUuid":null,"logicalParentUuid":"31433aac-…","type":"system","subtype":"compact_boundary","content":"Conversation compacted",
 "compactMetadata":{"trigger":"auto","preTokens":8409,"postTokens":990,"cumulativeDroppedTokens":7419,"durationMs":8636,
  "preservedSegment":{"headUuid":"4bf1febc-…","anchorUuid":"31f03605-…","tailUuid":"31433aac-…"},
  "preservedMessages":{"anchorUuid":"31f03605-…","uuids":["4bf1febc-…","900fbbda-…","31433aac-…"],…},…},"uuid":"d3fa4268-…",…}
```
- The summary abbreviated the padding: `[NOISE-001 … NOISE-200 hex values]`.
- It added: "The messages after this summary are the most recent messages from before compaction,
  kept verbatim."

Forking A afterwards:
```
cl -- --resume $A --fork-session --session-id $AF "What is NOISE-077's hex value? If you cannot see it, answer exactly UNKNOWN."
  -> {"result":"UNKNOWN"}; source unchanged
grep -c ae20f0e18a47d2aca956cc94b421562c  ->  source=3 fork=0
uuids in fork: d3fa4268 (boundary) 1, 31f03605 (summary) 1, 4bf1febc/900fbbda/31433aac (kept tail) 1 each
```
The fork holds the boundary, the summary, the kept tail (re-parented under the summary) and the
new turn, and **nothing older**.

### E5. Fork runs auto-compact too (copies are not immune by default)
```
cl CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8 -- --resume $E --fork-session --session-id $EF --debug-file EF.debug "What is the ferry time? ..."
  -> {"result":"06:15","num_turns":2}; boundaries: E=0 EF=1; debug "routing through reactive (thresholdSource=env)"
```
- The fork run honoured the percentage override, and the compaction was written only into the fork.
- The bundle has the text "fork: it ignores CLAUDE_AUTOCOMPACT_PCT_OVERRIDE". It does not apply to
  `--fork-session`, and may be about subagent forks.

### E6. After two compactions, a fork starts at the latest boundary
```
cl -- --resume $A "/compact"      -> {"local_command":"compact"}
A's boundaries: {"trigger":"auto","preTokens":8409}, {"trigger":"manual","preTokens":3349}
cl -- --resume $A --fork-session --session-id $AF2 "Reply only with OK."
  -> fork boundaries: 1 ({"trigger":"manual","preTokens":3349}); first boundary d3fa4268 in fork: 0; noise hex: fork 0, source 3
```

### E7. Auto-compaction can be turned off per process
The subjects are B and C: plain resumes, each at about 8.4K context with 2 replies, so above the
6,400-token threshold. Then their forks BF and CF.
```
cl CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8 DISABLE_AUTO_COMPACT=1 -- --resume $B …
  -> num_turns 1, ctx 8382, boundaries B=0, no "autocompact:" line in the debug log
cl … DISABLE_AUTO_COMPACT=1 -- --resume $B --fork-session --session-id $BF …           -> ctx 8436, boundaries BF=0
cl CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8 -- --resume $C --settings '{"autoCompactEnabled":false}' …
  -> num_turns 1, ctx 8382, boundaries C=0
cl … -- --resume $C --fork-session --session-id $CF --settings '{"autoCompactEnabled":false}' …   -> ctx 8452, boundaries CF=0
control, same session CF, same thresholds, no disable:
cl CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8 -- --resume $CF …
  -> num_turns 2, ctx 3449, boundaries CF=1 {"trigger":"auto","preTokens":8480}
```
`--settings` works alongside `--setting-sources project`.

### E8. A project `env` block can undo env `DISABLE_AUTO_COMPACT=1`; `--settings` cannot be undone
The temp project `cwd2/.claude/settings.json` was set to
`{"env":{"DISABLE_AUTO_COMPACT":"0"},"autoCompactEnabled":true}`. P is A's prompt seeded in
`cwd2`, and PF is a fork of it with 2 replies.
```
1) cl CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8 DISABLE_AUTO_COMPACT=1 -- --resume $PF --fork-session --session-id $PF2 …
   -> num_turns 2, ctx 3353, boundaries PF2=1 {"trigger":"auto","preTokens":8403}          <- COMPACTED despite env=1
2) cl … DISABLE_AUTO_COMPACT=1 -- --resume $PF --settings '{"autoCompactEnabled":false}' …
   -> num_turns 1, ctx 8408, boundaries PF=0, no "autocompact:" debug line                  <- held
3) project file changed to only {"autoCompactEnabled":true}:
   cl … DISABLE_AUTO_COMPACT=1 -- --resume $PF --fork-session --session-id $PF4 …  -> ctx 8442, boundaries 0
   (so the env block, not autoCompactEnabled, is what overrode it)
project file changed to {"env":{"DISABLE_COMPACT":"0","DISABLE_AUTO_COMPACT":"0"}}:
4) cl … -- --resume $PF --fork-session --session-id $PF8 --settings '{"env":{"DISABLE_AUTO_COMPACT":"1"}}' …  -> ctx 8512, boundaries 0
5) cl … DISABLE_COMPACT=1 -- --resume $PF --fork-session --session-id $PF7 …       -> ctx 8512, boundaries 0
6) cl DISABLE_COMPACT=1 -- --resume $PF "/compact"  -> "/compact isn't available in this environment."
```
(Run 2's PF had 2 replies by then, so the summarize set was not empty. Earlier, a first PF run with env `DISABLE_AUTO_COMPACT=1`
logged `autocompact: … level=compact` and only bailed because P had one exchange. That already
showed the override.)

### E9. `DISABLE_COMPACT=1` blocks manual and auto compaction
```
cl DISABLE_COMPACT=1 -- --resume $BF "/compact"
  -> exit 0, {"result":"/compact isn't available in this environment.","is_error":false,"num_turns":0,"local_command":null}; boundaries 0
cl DISABLE_COMPACT=1 CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=8 -- --resume $BF …
  -> num_turns 1, ctx 8505, boundaries 0
```
`is_error:false` here does not mean compaction happened. Check for `local_command:"compact"`.

### E10. What a full context does when compaction is off
`CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE` lowers the client's hard limit, which simulates a full
window cheaply.
```
cl DISABLE_AUTO_COMPACT=1 CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE=6000 -- --resume $C "What is the vault code? …"
  -> exit 1, {"result":"Prompt is too long","is_error":true,"terminal_reason":"blocking_limit","api_error_status":null}, usage all 0, boundaries 0
     transcript: user line, then assistant {"model":"<synthetic>","isApiErrorMessage":true,"error":"invalid_request","apiError":"prompt_too_long"}
cl DISABLE_COMPACT=1 CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE=6000 -- --resume $BF …                    -> same: exit 1, blocking_limit
cl CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE=6000 -- --resume $BF --settings '{"autoCompactEnabled":false}' …  -> same: exit 1, blocking_limit
control, compaction on:
cl CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE=6000 -- --resume $C …
  -> exit 0, "AZURE-PELICAN-42", num_turns 2, boundaries C=1; debug "autocompact: … level=blocked effectiveWindow=980000 / routing through reactive (thresholdSource=model-default)"
```
With compaction off, the run stops before calling the API. With it on, the same state compacts and
the turn goes ahead.

### E11. Default threshold for Sibyl's children on this machine
```
cl -- --resume $FORK --debug-file default.debug "Reply only with OK."                  -> autocompact: … level=ok effectiveWindow=980000
cl -- --resume $FORK --autocompact auto --debug-file … "Reply only with OK."           -> effectiveWindow=980000
cl -- --resume $FORK --autocompact 400k --debug-file … "Reply only with OK."           -> effectiveWindow=380000
cl CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 -- --resume $FORK --debug-file … "Reply only with OK."  -> effectiveWindow=80000
```
- So `effectiveWindow = window − 20,000`.
- The docs give compaction at about `effectiveWindow − 13K`: "about 367K" for 400K and "about 967K"
  for 1M. So Sibyl's children compact at about **967K of 1M (about 97%)** by default here.
- The docs say `-p` uses `auto` = 400K on 1M models. This run saw 1M under `auto`.
- The user's settings set their own `autoCompactWindow` and effort level for this model, but the
  children's requests went out with `"effort": "medium"`, not the user's effort level. So user
  settings are not reaching them, and `auto` itself resolved to 1M here.
- Docs: resuming a conversation already past 400K also uses 1M until it compacts.
- **Sibyl must not depend on the default.** Turn compaction off for copies. For workers, pass
  `--autocompact <n>` explicitly.

### E12. Where compaction is detectable
- **Transcript:**
  - `type:"system", subtype:"compact_boundary"` with `parentUuid:null`, `logicalParentUuid`, and
    `compactMetadata`:
    - `trigger`, `preTokens`, `postTokens`, `cumulativeDroppedTokens`, `durationMs`;
    - for auto, also `preservedSegment` and `preservedMessages`.
  - The next `user` line has `isCompactSummary:true` (auto adds `summarizedTurnPromptUuids`).
  - The `derived-from` line gains `{"via":"compact"}`.
  - In a fork, the first conversation line is the boundary.
- **`--output-format stream-json --verbose`** (resume of B under the lowered threshold):
  ```
  {"type":"system","subtype":"status","status":"compacting",…}
  {"type":"system","subtype":"status","status":null,"compact_result":"success",…}
  {"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":8432,"post_tokens":1056,"cumulative_dropped_tokens":7376,…}}
  {"type":"user", … "This session is being continued from a previous conversation …"}
  {"type":"result","num_turns":2,"result":"47113",…}
  ```
- **`--output-format json`** (what the runtime uses):
  - There is no compaction field. The top-level keys are the same as on an ordinary turn.
  - Manual: `local_command:"compact"`.
  - Auto: `num_turns` was 2 instead of 1 on every auto-compacting turn (6 of 6), and `usage`
    reflects only the post-compaction request: about 3.4K, against about 8.4K before.
  - Treat these as hints. The transcript marker is the reliable signal.
- **Hooks** (docs only, not exercised): `PreCompact` and `PostCompact`, with matcher `manual` or
  `auto`. A `PreCompact` hook exiting 2 blocks compaction.

## Not established
- **The real 1M limit was not reached.** E10 simulates it with `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE`.
  - Docs: with auto-compaction off, sessions stop with `Prompt is too long`.
  - Untested: whether an *API-side* prompt-too-long would still set off reactive compaction with
    `--settings autoCompactEnabled:false`. The client-side blocking limit pre-empted it in every
    run, and `DISABLE_COMPACT=1` covers it anyway.
- **The ~13K buffer between `effectiveWindow` and the default threshold** comes from the docs.
  Proving it live would need a session of about 67K tokens.
- **`CLAUDE_CODE_TRANSCRIPT_LOCAL_GC`** trimming (docs) was not exercised: it needs a transcript
  over 5 MB. It is not set in this environment.
- **Idle compaction** needs a running process, so it does not apply to `-p` children. Per the
  docs, `autoCompactEnabled:false` and `DISABLE_AUTO_COMPACT` turn it off too.

## Cleanup
- Every run used temp cwds under the session scratchpad (`…/scratchpad/s2.WFOAqm/cwd` and
  `…/cwd2`).
- The run created two project dirs, holding 17 transcripts and 7 per-session side dirs of the form
  `<id>/subagents/model-calls/`. Both project dirs were deleted.
- `~/.claude/projects` was listed before and after.
  - After: the same entries as before, plus `-tmp-claude-1000-s-<id>-scratchpad-s1-7zxiqq-proj`.
    That one belongs to the S1 spike, which was running at the same time in
    `scratchpad/s1.7zxiqq`, and was left alone.
- Nothing outside `~/.claude/projects` named after these sessions, and `~/.claude.json` has no entry
  for the temp paths.
- No real settings, credentials or repo files were touched, apart from this document.


## Independent verification (Fable 5.2 reviewer, fresh runs)

11/11 decisive claims reproduced; none refuted.

**Verifier corrections and additions (binding for the plan):**

All 11 claims reproduced with fresh sessions (23 transcripts, two temp cwds, CLI 2.1.340); none was refuted. Three corrections to the findings file, none changing the GO verdict:

1. IMPORTANT, PCT=5 guidance is misleading. The file says to "keep the threshold above the fixed prefix" and quotes the warning "fixed prefix ~4696 > threshold 4000 — compaction cannot help" beside a run that did not compact. That run failed to compact only because session A had one exchange (the "no assistant messages in summarize set, bailing" line). On a session with 2+ replies at PCT=5 I got the same warning (fixed prefix ~4790 > threshold 4000) and the run then compacted anyway: "routing through reactive", source=compact, num_turns 2, 1 boundary. The warning is advisory and does not stop compaction.

2. The default threshold figure ("about 967K of 1M, ~97%") rests on the docs' ~13K buffer. Only effectiveWindow=980000 is proven live, by them and by me. The findings file admits this under "Not established", but the Values table states it as fact; it should be marked docs-derived.

3. Minor precision points:
- The claim text's hostile project file for the DISABLE_AUTO_COMPACT=1 failure is {"env":{"DISABLE_AUTO_COMPACT":"0"}}, but their run used that plus autoCompactEnabled:true. I ran the env-only file as well and it also compacted, so the claim holds as worded.
- Their `--settings autoCompactEnabled:false` test against the hostile file also had DISABLE_AUTO_COMPACT=1 in the process env. I ran it without that env var and it still held.
- logicalParentUuid points at the last pre-boundary transcript line, which was an attachment line in my run, not necessarily a message.
- preservedMessages held 2 uuids in my run against their 3; the kept tail varies in size.
- A blocking_limit failure reports num_turns 1, so num_turns alone does not distinguish it; use terminal_reason.
- "6.3 s" for manual /compact is duration_ms (6232 for me); wall time was 9.8 s including CLI startup.
- One auto-compacting fork took 67 s (duration_ms 67159) against 8-10 s for the others, so compaction latency has a long tail the timeout budget should allow for.
