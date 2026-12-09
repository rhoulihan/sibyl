# Sibyl — design

**Date:** 2026-12-08 · **Status:** draft for approval · **Owner:** Rick · Formerly agenthub; renamed 2026-12-08

## 1. Intent

Deep work in a Claude Code session builds up valuable context (a data model, a codebase, a
publishing pipeline). Today that context is trapped: other sessions can't use it,
and the session itself eventually compacts, which loses detail.

Sibyl turns those contexts into a **collection of focused context windows** that any session
can consult on demand. A Claude Code plugin acts as the **index** to the collection. When a prompt
needs what a saved window knows, the plugin suggests it, and on the user's OK the main session
**opens a working copy (an "incarnation")**, questions it, and **releases** it when done.

The collection behaves like one **distributed context window that grows without compaction**:
total knowledge grows by adding or splitting windows (scale out), never by squeezing one window
(compaction, which is lossy).

### Why the earlier approach (a context save/load tool) isn't the answer

An earlier context save/load tool saved and reloaded session context. It went unused once context
sizes grew and Claude Code gained memory: copying whole contexts into a session no longer pays. The
lesson this design is built on: **send questions to the window that holds the context; never
copy the context into the asker.** Only short answers flow back.

## 2. Goals, non-goals, anti-goals

**Goals (v1, single user)**
1. Register the current session as a **captured** window, with an index entry it writes itself.
2. Detect when a submitted prompt matches a saved window and **ask the user** whether to open it.
3. **Brokered** consultation: the main session questions the incarnation and gets back short,
   cited answers. The user can **attach** to an incarnation to talk to it directly.
4. **Authored** windows: optional **distillation** of a captured window, and **scripted** windows
   built from a recipe. *(Phase 2 — designed here, planned separately after Phase 1.)*
5. Keep the main session's context small: answers are compact; window contents never enter it.

**Non-goals (v1)** — designed for, not built
- Team sharing, multiple users, access control enforcement beyond "the local user".
- Hosted/central service; syncing a collection across machines (WSL ↔ Mac).
- **Worker incarnations that make changes.** The original motivating case (a content session
  asks a publishing session to publish) needs a window that writes and publishes. v1
  incarnations are read-only; workers are Phase 4.
- Runtime B (raw Messages API incarnations) — only its interface exists in v1.

**Anti-goals (failure even if it "works")**
- Copying window contents into the main session (repeats the earlier tool's mistake).
- Opening a window, or registering one, without the user's explicit OK.
- Nagging: suggesting windows on unrelated prompts or repeatedly in one session.
- Leaking secrets: registering a transcript with tokens/keys in it without the user seeing them.
- A window confidently answering outside what it actually knows.

## 3. Constraints

- Runs inside **Claude Code** as a plugin (hooks + MCP server + skill + slash commands).
- **TypeScript / Node**, matching the earlier context save/load tool; reuse its transcript
  parsing, hook plumbing and MCP server scaffolding where they fit.
- **Incarnations bill to Rick's Claude subscription** (Rick's decision). v1 runs them through the
  `claude` CLI in headless mode: `claude -p --resume <windowSession> --fork-session` to open (capture
  the new session ID from JSON output), then `claude -p --resume <forkId>` for follow-up questions.
  The Agent SDK (`resume` + `forkSession: true`,
  https://code.claude.com/docs/en/agent-sdk/sessions) may be used instead only if it is verified
  to run on the subscription login rather than an API key. Session files are local to the machine,
  and resume depends on the working directory.
- Model default for incarnations: `claude-opus-5-5` (1M context). Configurable per window. Because
  billing is the subscription, cost is shown in **tokens**, not dollars; the real cost is
  rate-limit headroom.
- The prompt hook runs on every prompt: it must finish in **< 200 ms** and must never block or
  break the prompt on failure (fail open, silently).

## 4. Approaches considered

| | Approach | Trade-offs | Decision |
|---|---|---|---|
| **A** | Incarnations are forks of real Claude Code sessions (via the `claude` CLI or Agent SDK) | Captured windows work with no conversion; incarnations keep read tools and can check files before answering. Heavier (a Claude Code process per incarnation, seconds to start); tied to Claude Code. | **Chosen** |
| **B** | Windows stored as plain message lists; incarnations are raw Messages API calls with caching | Lighter, faster, client-neutral, easiest to host for teams. Transcript conversion is lossy (tool calls, thinking blocks); no file access; API-key billing. | **Interface only in v1** — the swap-in path for team/hosted mode |
| **C** | Hosted service from day one (own server or Managed Agents) | Team-ready, but builds accounts/sync/hosting for one user; captured sessions live locally anyway. | Rejected |

Rick chose **A, with the runtime behind an interface so B can replace it**, billed to his Claude
subscription (so v1's runtime drives the `claude` CLI; see §3).

## 5. Concepts

| Term | Meaning |
|---|---|
| **Window** | A registered, immutable context: a frozen session snapshot plus its index entry. |
| **Kind** | `captured` (a real session, registered as-is), `distilled` (derived from a captured window), `scripted` (built by running a recipe). Distilled and scripted are both "authored". |
| **Index entry ("card")** | Searchable description of a window (§7). Lives in the index; the only thing about a window the main session sees before opening it. |
| **Incarnation** | A fork of a window's session, opened for one consulting session. Disposable. |
| **Broker** | The main session's side: the MCP server + skill that open, question, and release incarnations on the user's behalf. |
| **Collection** | A named set of windows. v1 has one default collection; the field exists for team sharing later. |

## 6. Architecture

```
┌──────────────── Claude Code session (main) ──────────────────┐
│  prompt ─► UserPromptSubmit hook ─► index (read-only)        │
│                │ candidate cards as added context            │
│                ▼                                             │
│  model judges fit ─► asks user (Open / Not now / Don't ask)  │
│                │ open                                        │
│                ▼                                             │
│  Sibyl MCP server (broker) ── IncarnationRuntime ────────────┼─► forked session (claude CLI)
│     find · open · ask · release · register · distill ·       │      read-only tools, answers
│     build · refresh · record_choice · attach · status        │      from its own context
│                │                                             │
│  Sibyl skill: how to use all of the above                    │
└──────────────────────────────────────────────────────────────┘
          │ IndexStore / WindowStore (local: ~/.sibyl/)
```

**Pieces**

| Piece | Job |
|---|---|
| **Index** (SQLite, `~/.sibyl/index.db`) | Cards, lineage, status, per-session suppression state. Lexical search (FTS5/BM25) in v1. |
| **Window store** (`~/.sibyl/windows/<id>/`) | Immutable session snapshot(s) per window version, plus metadata. |
| **Recipe store** (`~/.sibyl/recipes/` or any git repo) | Scripted-window recipes. |
| **Prompt hook** (`UserPromptSubmit`) | Fast match of the prompt against cards; injects up to 3 candidate cards as added context. |
| **Session hooks** (`SessionStart`, `SessionEnd`) | Record the current session's ID/transcript path for `register`; release this session's incarnations at end. |
| **MCP server (broker)** | All tools in §9; owns incarnation lifecycle via `IncarnationRuntime`. |
| **Skill** (one, not one per window) | Teaches the model when to suggest, how to question a window, how to use answers, when to release. |
| **Slash commands** | `/ctx …` user entry points (§9). |

**Why not one skill per window:** every skill description sits in every session's context, so the
catalog itself would grow with the collection and eat the context it is meant to save; skills fire
on the model's judgement, while this design needs detect → ask the user; and generated files in a
plugin folder are overwritten on plugin update.

**Interfaces (the seams for later)**
- `IncarnationRuntime` — `open(window) → handle`, `ask(handle, question) → Answer`,
  `release(handle)`, `attachCommand(handle)`. v1: `ClaudeCliRuntime` (subscription). Optional:
  `AgentSdkRuntime` if verified to use the subscription. Later: `MessagesApiRuntime`.
- `IndexStore`, `WindowStore` — v1: local SQLite + filesystem. Later: a shared store with
  per-collection rights (Oracle 26ai is a natural fit: JSON cards, vectors, and access rights in
  one database).
- `Matcher` — v1: lexical. Later: embeddings, added only if measured matching is weak.

## 7. Index entry (card)

| Field | Notes |
|---|---|
| `id`, `name`, `collection`, `kind` | `kind ∈ captured, distilled, scripted` |
| `summary` | 2–4 sentences |
| `covers[]`, `not_covered[]` | Explicit scope **and** explicit non-scope (anti-overreach) |
| `key_entities[]` | Names, systems, files, terms that should trigger a match |
| `sources[]` | `{repo, commit, paths}` the window's knowledge is grounded in |
| `token_size`, `model` | Shown in the suggestion (in tokens) so the user can judge the cost of opening |
| `compacted`, `pre_compaction_tokens` | Set when the captured session had been compacted (§8.1) |
| `created_at`, `refreshed_at`, `status` | `status ∈ active, stale, archived` |
| `lineage` | `parent_id` (distilled), `recipe {path, version}` (scripted), `source_session_id` |
| `check_questions[]` | Question + expected answer pairs used to verify the window (§8) |
| `owner`, `visibility` | v1: always local user / private. Present for team sharing later. |

**The window writes its own card.** At registration the session being registered drafts the card
(it knows best what it contains); the user reviews/edits it before it is saved.

**Staleness is cheap to check:** at match time, compare each `sources[].commit` with the repo's
current HEAD; if the repo has moved, the suggestion says so (e.g. "repo moved 14 commits since").

## 8. Lifecycles

### 8.1 Register a captured window — `/ctx register [--distill]`
1. User runs the command (or approves the model's offer; the model never registers on its own).
2. Resolve the current session's ID and transcript (recorded by the `SessionStart` hook).
3. **Freeze a snapshot** into the window store. The registered window must not change when the
   source session keeps going. (Mechanism is the builder's call — see §12.)
4. **Scrub check:** scan the snapshot for secrets (API keys, tokens, private keys, passwords,
   connection strings). Show findings; the user chooses redact / proceed / cancel. Light in v1
   (warn + confirm); mandatory review once sharing exists.
5. Ask the session to **draft its card** (§7), including 3–5 check questions with answers.
6. User reviews the card → save to index → window is live.
7. If `--distill`: run §8.2 on the new window.

**Compacted sessions (Rick's decision):** register the window as-is — an incarnation sees only the
compaction summary plus what came after — and warn the user; set `compacted: true` and record
the pre-compaction size on the card. Then offer a **recovery distill**: a distilled window built
from the full transcript file on disk, which still holds the detail compaction dropped. Recovery
distill uses only the transcript as a document (no rewriting of Claude Code's session format).
Phase 1 ships the warning and card flag; recovery distill arrives with Phase 2.

### 8.2 Distill (optional) — `/ctx distill <id>`
- A builder session reads the captured window (via an incarnation) and produces a smaller
  authored window focused on its durable knowledge: decisions and why, facts, conventions,
  dead ends worth remembering.
- The result is a new window (`kind: distilled`, `parent_id` set). The parent stays.
- **Verify:** ask both parent and distilled window the parent's check questions; the distilled
  window must match on all of them before it is registered. Show any misses to the user.

### 8.3 Scripted windows — `/ctx build <recipe>`
- A **recipe** is a file (kept in git) describing how to build a window: a goal, the working
  directory/repo, a prompt or ordered task list (e.g. "analyse this codebase's payment flow";
  "run the test suite and explain failures"), scope (`covers` / `not_covered`), and check
  questions with expected answers.
- Build = start a fresh session in the recipe's working dir, run the prompt/tasks, run the check
  questions, and register only if they pass. Record `recipe {path, version}` on the card.
- **Refresh** a scripted window by running its recipe again — the strongest answer to staleness.

### 8.4 Detect and ask (every prompt)
1. `UserPromptSubmit` hook matches the prompt against cards (skip slash commands; skip windows
   already open, suppressed this session, or that this session itself became).
2. Above a score threshold, inject up to 3 candidate cards as added context, with the
   instruction: judge fit; if it fits, ask the user.
3. The model asks with three choices: **Open it** / **Not now** / **Don't suggest this one again
   this session**. Suggestion shows name, captured/refreshed date, size in tokens, scope line, and
   a staleness or compaction note if any.
4. The model records the user's choice with `record_choice(window_id, choice)`:
   - **Not now** → snoozed: not re-suggested for the next 10 prompts in this session.
   - **Don't suggest again** → suppressed for the rest of the session.
   - **Open it** → opened; not suggested while open.
5. A card the hook injected but the model judged a poor fit (never asked) is not suppressed; the
   hook alone puts it on a 5-prompt cooldown so it isn't re-injected every prompt. No extra tool
   call is needed for this case.
6. Later: per-window "open without asking" for trusted windows (off in v1).

*(Claude's call: suggestion semantics in steps 4–5.)*

```
You: why does the seller payout job double-count refunds?

Claude: A saved window looks relevant:
  payments-service-payouts  (captured Nov 30 · 410K tokens to open)
  Covers: payout calc, refund ledger, Stripe webhooks
  [Open it]  [Not now]  [Don't suggest this one again this session]
```

### 8.5 Brokered consultation
- `open(window)` → runtime forks the window's session; returns a handle. The incarnation gets an
  appended instruction: it is being consulted as window `<name>`; answer from its own context;
  cite sources (file paths, commits, or "from session"); say **out of scope** rather than guess;
  keep answers short.
- Incarnation tools are **read-only** (read/search files; no edit, write, shell, network, and no
  MCP tools). Incarnations read the **current** working tree, not the files as of capture; the
  incarnation is told its snapshot date and flags where current files differ from what it
  remembers. *(Claude's call.)*
- `ask(handle, question)` returns a structured answer:
  `{answer, citations[], confidence, out_of_scope}`. Target ≤ ~1–2K tokens per answer so the main
  session's context stays small.
- The main session may hold several handles at once and combine their answers.
- The incarnation stays open for the rest of the main session. It is released on `release`, after
  an idle timeout (default 60 min, configurable — tune it to the prompt-cache lifetime the CLI
  path actually gets, which the builder should measure), or at `SessionEnd`.
- `release` in v1 = discard the fork. (Commit-back is Phase 3.)

### 8.6 Attach — `/ctx attach <handle>`
- Prints/launches `claude --resume <fork-id>` in the window's working directory so the user can
  talk to the incarnation directly.
- Attaching **hands the incarnation to the user**: the broker stops sending to it, and it is no
  longer auto-released. Once attached it runs with the user's normal Claude Code permissions,
  not the read-only set. *(Claude's call.)*

### 8.7 Growth without compaction (Phase 3)
- **Commit on release:** promote the incarnation's fork (original + the new Q&A) to a new version
  of the window, optionally after it writes a short "what I learned" turn. Versions are immutable;
  the card points at the latest.
- **Split instead of compact:** when a window nears its size budget, distill it into two or more
  narrower windows (each verified against the parent's check questions), archive the parent, and
  re-index. A window is never compacted.

## 9. User and tool surface

**Slash commands (user)**
```
/ctx register [--distill]     register the current session as a captured window
/ctx distill <id>             make a distilled window from a captured one
/ctx build <recipe>           run a recipe → check → register a scripted window
/ctx find <topic>             search the index
/ctx open|ask|release <id>    manual incarnation control
/ctx attach <handle>          talk to an incarnation directly
/ctx refresh <id>             re-capture / re-distill / re-run recipe
/ctx list | status            what's in the collection; what's open now
```

**MCP tools (model)**: `find`, `open`, `ask`, `release`, `record_choice`, `status`, `register`,
`distill`, `build`, `refresh`, `attach`. `register`, `distill`, `build`, `refresh` always require
the user's confirmation.

## 10. Phases

| Phase | Delivers |
|---|---|
| **1** | Index + window store; `/ctx register` (captured, scrub check, self-written card); prompt hook detect → ask; brokered `open/ask/release`; idle + session-end release; `attach`; `find/list/status`; staleness note against repo HEAD. |
| **2** | Distillation with verification; scripted recipes (`build`, `refresh`). Gets its own plan and success criteria after Phase 1 ships. |
| **3** | Commit-on-release versions; split-instead-of-compact; embeddings matcher if lexical proves weak. |
| **4** | Worker incarnations (write tools + per-window approval rules) — enables the case of a content session asking a publishing session to publish. |
| **5** | Team sharing: shared store, per-collection read/extend/admin rights, mandatory scrub review, Runtime B, cross-machine access. |

## 11. Success criteria (Phase 1)

- A prompt on a registered window's topic gets a suggestion on that prompt; unrelated prompts
  don't. Measure on a small labelled prompt set (target: no suggestions on clearly unrelated
  prompts).
- Hook adds < 200 ms per prompt and never breaks a prompt when the index is missing or broken.
- First answer from a cold window arrives in under ~60 s; warm follow-ups are fast and cheap.
- Each brokered answer adds ≤ ~2K tokens to the main session.
- A window answers its own check questions correctly and says "out of scope" for a planted
  out-of-scope question.
- The registered snapshot is unchanged after the source session continues working.

## 12. Open items and builder's calls

**Decided by Rick (2026-12-08)**
- Incarnations bill to the Claude subscription → v1 runtime drives the `claude` CLI (§3).
- Compacted sessions register as-is with a warning, plus an offered recovery distill (§8.1).

**Decided by Claude (Rick to review)**
- Suggestion semantics: Not now = 10-prompt snooze; poor-fit injections = 5-prompt hook cooldown;
  `record_choice` tool (§8.4).
- Incarnations read the current working tree and flag drift from their snapshot (§8.5).
- Incarnations get file-read tools only, no MCP tools (§8.5).
- Attached incarnations run with the user's normal permissions (§8.6).
- Staleness note moved into Phase 1; Phase 2 gets its own plan and success criteria (§10).

**To measure early in Phase 1**
- Prompt-cache lifetime on the CLI path (sets the idle-release default).
- Cold-open time for a ~400K-token window through `claude -p --resume`.

**Left to the builder**
- Snapshot freezing mechanism (copy transcript + rewrite session IDs/paths, or fork-on-register),
  as long as the window is immutable and unaffected by the source session continuing.
- How the MCP server learns the current session's ID (e.g. `SessionStart` hook writes
  `session_id` keyed by the parent Claude Code process; the server reads it the same way).
- Match scoring and the threshold value (tune on the labelled prompt set).
- Recipe file format (YAML or Markdown with front matter).
- Exact instruction text given to incarnations and to the distiller.
- Secret-scanning patterns.
- Plugin name and packaging; storage paths.
- How much of the earlier context save/load tool to reuse versus rewrite.
