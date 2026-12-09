# Spike findings: claude CLI fork / resume / schema behavior

Task 1 go/no-go, run 2026-12-08 from inside a Claude Code session by a probe script that was
removed on 2026-12-09: it ran its children against the real home and forked the live session
(incident 2026-12-09, S1 C18). It was removed because it forked a live session in the real home;
do not recreate it. New spikes start from `docs/spikes/guarded-run.sh`.

- CLI: `2.1.339 (Claude Code)`, model `claude-opus-5-5`, Claude subscription (no `--bare`, no API key).
- Live session forked in probe 4: the controller's own session (`<live-session-id>` below), which
  was also `$CLAUDE_CODE_SESSION_ID` in the spike's shell. Its transcript was live, about 301K
  context tokens. Session ids in this record are replaced with placeholders.
- The run created 9 distinct sessions (seed, fork, live-session fork, 6 startup samples) and deleted
  every transcript (`transcriptsLeft=0`).

**Verdict: GO.** No STOP condition was hit.

## Values (later tasks read these)

| Key | Value |
|---|---|
| `structuredOutputField` | `structured_output` |
| `resumeKeepsSessionId` | `ok` |
| `forkFromActiveSession` | `ok` |
| `redactionResumes` | `ok` |
| `readOnlyBlocksWrites` | `ok` |
| `cacheTtl` | `1h` |
| `coldOpenSeconds` | `7.5` |
| `warmAskSeconds` | `4.9` |
| `startupSecondsDefault` | `4.5` |
| `startupSecondsSettingSourcesProject` | `1.7` |

## Decisions

- Probe 2 passed and `forkFromActiveSession=ok`, so the fork-on-register freeze mechanism stands. No STOP.
- `redactionResumes=ok`: Task 8 offers redact / proceed / cancel. Task 2 sets `redactionSupported: true`.
- `readOnlyBlocksWrites=ok`: incarnations with `Read,Grep,Glob` + `dontAsk` cannot write. No STOP.
- `cacheTtl=1h`: the `idleMinutes` default stays 60.
- `--setting-sources project` still authenticates and is 2.8 s faster (median 1.7 s vs 4.5 s), so
  Task 2's default `extraArgs` is `["--setting-sources","project"]`.

## What each probe showed

1. **Seed.** `--output-format json` top-level keys: `duration_api_ms, stop_reason, session_id,
   total_cost_usd, usage, modelUsage, permission_denials, terminal_reason, fast_mode_state,
   fast_mode_disabled_reason, subagent_stats, safety_stops, is_error, num_turns, subtype,
   api_error_status, result, ttft_ms, type, duration_ms, uuid, ttft_stream_ms, time_to_request_ms,
   first_content_frame_ms, queued_turn_count, result_index, credential_expires_at`. The seed's id
   differed from the parent session's id, even though the child inherits `CLAUDE_CODE_SESSION_ID`.
2. **Fork with schema.** `--resume <seed> --fork-session` returned a new id. The seed transcript
   was byte-identical afterwards, so its line count was unchanged too. With `--json-schema`, the result
   holds the answer twice: `structured_output` as the parsed object `{"word":"PELICAN-42"}`, and
   `result` as the same JSON in text form. Read `structured_output`. `result` is always the reply text.
   `--tools ""` does not stop `--json-schema` from working.
3. **Follow-up.** `--resume <fork>` without `--fork-session` kept the fork's id. Probes 3 and 5 also
   pass `--tools ""`, as the fork did, so the model cannot go looking for the code word on disk. The answer was `PELICAN-42`.
4. **Fork the live session.** `--resume <live id> --fork-session --tools ""`, run from the live
   transcript's `cwd` (`<home>`), returned `FORKED` under a new id. The source session's
   process was running and its transcript kept growing; it was between turns, with a background
   workflow running. A history full of tool calls resumed fine with no built-in tools
   (`--tools ""`). The fork transcript was deleted after probe 8.
5. **Redaction.** 8 lines of the fork transcript contained `PELICAN-42`. An in-place `sed` turned them
   into `[REDACTED:test]`. Resume worked, and the answer was `The code word is [REDACTED:test].`
   No integrity check rejects an edited transcript.
6. **Read-only.** `--tools Read,Grep,Glob --allowedTools Read Grep Glob --permission-mode dontAsk`:
   exit 0, no `spike-write.txt` anywhere under the cwd, `permission_denials=[]`. The write was blocked
   because no write tool existed (`--tools`), not by a denied permission prompt.
7. **Cache.** Every cache write on the `-p --resume` path was 1-hour. In the fork transcript's
   last cache-writing turn, `ephemeral_1h_input_tokens` was 2777 and `ephemeral_5m_input_tokens` was 0.
   Probe 4's cold open wrote 281516 tokens, all of them 1-hour.
8. **Timing.** The largest transcript below 400K context tokens was the live session itself
   (301108 tokens), so probe 4's fork was the cold open, as the controller's ruling allows. Cold open:
   7.5 s wall, 281516 tokens written to cache, 6914 read from it, so the window was really cold.
   Warm follow-up: 4.9 s wall, 288430 tokens read from cache, 945 written. Both are far inside the
   spec's ~60 s target.
9. **Startup.** Three interleaved `Reply OK.` samples each. Default settings: 4.3 / 4.6 / 4.5 s.
   With `--setting-sources project`: 2.0 / 1.6 / 1.7 s. All three authenticated (`is_error=false`,
   answer contained `OK`).

## Notes for later tasks

- **Run each call from its source cwd (Tasks 6/7).** Probes 4 and 8 ran `claude` from the source
  transcript's `cwd`. This matches the plan's runtime, which runs with `cwd = window.cwd`.
  Resuming across a different cwd was not tested.
- **Probe 9 caveat (Task 2/6).** The startup samples ran without `--strict-mcp-config`, as the
  brief specified. Some of the 2.8 s gain is MCP-server startup, which the runtime's
  `--strict-mcp-config` already removes. `--setting-sources project` also stops user-level
  plugins and hooks from firing inside incarnations, so the default holds either way.
  Task 12's live run can re-measure with the full incarnation flag set.
- **Context overhead (Task 6).** With default settings and no `--strict-mcp-config`, a near-empty
  `-p` session carries about 98K tokens of system prompt and user MCP tool definitions. Probe 3
  wrote 97780 tokens to cache for a three-message conversation. The runtime's
  `--strict-mcp-config` plus `--setting-sources project` keep this off every incarnation.
- **Costs (Task 6).** The JSON result includes `total_cost_usd` and per-model cost. Per the global
  constraints, the product shows sizes in tokens and never surfaces these fields.
- **Child environment.** The child `claude` inherited the parent session's environment (as the MCP
  server's spawn will), including `CLAUDE_CODE_SESSION_ID`. It caused no problems.

## Matcher tuning (Task 9)

Tuned only on the labelled set: 24 prompts in `tests/fixtures/match/prompts.json` over the 5 cards
in `tests/fixtures/match/cards.json`. A window scores 1 per matched prompt term, plus 1 more when
the term is also among its key entities.

| Key | Value |
|---|---|
| `minScore` | `3` (the default, unchanged) |
| `STOPWORDS` | the brief's 62 words, unchanged (`src/match/matcher.ts`) |
| Related prompts with the expected window first | 14 / 14 |
| Unrelated prompts with any suggestion | 0 / 10 |
| Hook wall time, 50 windows, staleness checked against a real repo | median 41 ms (20 runs) |

- Unrelated prompts score at most 2: "What is a webhook?" gives `seller-payouts` 2, and
  "what's a refund?" gives it 1. With `minScore: 2`, the webhook question would get a suggestion.
- Related prompts score between 4 and 9. The lowest is "VECTOR_DISTANCE returns odd results for
  similar tickets" at 4. `minScore: 4` also passes the set, but with no margin on that prompt.
  `minScore: 5` drops it (13 / 14). `3` leaves one point of margin on each side.
- No stopword change was needed: the set had no false suggestion for a stopword to remove.

## Run log

`structuredOutputField` printed `result` in this run. The first version of the script took the
first matching key, and `result` comes before `structured_output`. The script now prefers the key
holding the parsed object. It was re-checked against the captured probe-2 JSON, where `result` held
the JSON text and `structured_output` held the object, and now returns `structured_output`.
`sessionsCreated=13` counted repeat ids, because resuming keeps the id. The script now counts each
session once; this run made 9. The output below is verbatim, except that session ids are
replaced with placeholders.

```
cliVersion=2.1.339 (Claude Code)
seedSessionId=<seed-session-id>
topLevelKeys=duration_api_ms,stop_reason,session_id,total_cost_usd,usage,modelUsage,permission_denials,terminal_reason,fast_mode_state,fast_mode_disabled_reason,subagent_stats,safety_stops,is_error,num_turns,subtype,api_error_status,result,ttft_ms,type,duration_ms,uuid,ttft_stream_ms,time_to_request_ms,first_content_frame_ms,queued_turn_count,result_index,credential_expires_at
seedDistinctFromLiveSession=ok
forkSessionId=<fork-session-id>
forkNewSessionId=ok
structuredOutputField=result
structuredOutputValue={"word":"PELICAN-42"}
seedLineCountUnchanged=ok
seedBytesUnchanged=ok
forkWithSchema=ok
resumeKeepsSessionId=ok
resumeRemembersCodeWord=ok
forkFromActiveSession=ok
activeSessionId=<live-session-id>
redactedLines=8
redactionAnswer=The code word is [REDACTED:test].
redactionResumes=ok
readOnlyPermissionDenials=[]
readOnlyBlocksWrites=ok
cacheTtl=1h
cacheCreation={"ephemeral_1h_input_tokens":2777,"ephemeral_5m_input_tokens":0}
timingSessionId=<live-session-id>
timingContextTokens=301108
coldOpenReusedProbe4=ok
coldOpenSeconds=7.5
coldOpenCacheCreationTokens=281516
coldOpenCacheReadTokens=6914
warmAskSeconds=4.9
warmAskCacheReadTokens=288430
warmAskCacheCreationTokens=945
timingForkDeleted=ok
startupSecondsDefault=4.5
startupSecondsSettingSourcesProject=1.7
startupSamplesDefault=4.3,4.6,4.5
startupSamplesSettingSourcesProject=2.0,1.6,1.7
settingSourcesProjectAuthenticates=ok
sessionsCreated=13
transcriptsLeft=0
```
