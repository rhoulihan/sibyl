# Sibyl: design for Phases 2–4

**Date:** 2026-12-08 · **Status:** approved 2026-12-08 · **Owner:** Rick
**Extends:** `2026-12-08-sibyl-design.md` (the base spec). Everything there still holds unless this
document changes it. Phase 1 is built, merged and installed.

## 1. Intent

Sibyl is a **generic platform for context sharding**. Deep knowledge and ownership of a system
are split across focused contexts (shards), and any session can reach them on demand.

Phase 1 made shards you can consult: saved context windows, questioned through read-only copies.
Phases 2–4 add three things:
- shards that **grow without compaction**;
- shards Sibyl **builds itself**;
- shards that **do work**.

The session that holds the knowledge, or owns the system, does the job. The user no longer
carries instructions between sessions.

The design must stay generic. One session asking another to act (for example, a writing session
asking a publishing session to publish a draft) is an illustration, not a target. Nothing in
Sibyl knows about any particular project. *(Rick, decision 8.)*

- **Phase 2:** shards Sibyl builds: distilled, recovered and scripted windows, plus the shared
  background job runner and the permission and sandbox layer that later phases reuse.
- **Phase 3:** shards that grow by saving what a consultation learned, and split instead of
  compacting.
- **Phase 4:** shards that act: static and dynamic workers.

After Phase 4: the illustrated README, then the public AGPL-3.0 repo (`rhoulihan/sibyl`).

## 2. Decisions by Rick (2026-12-08)

1. Build Phases 2, 3, 4 in that order, then the README, then publish.
2. **Release asks before saving; nothing is saved automatically.**
3. **Worker permissions are rules per window.** Anything outside the rules is blocked and reported.
   It is not asked about mid-task.
4. **Two worker types.**
   - **Static:** a fresh copy of a window per task, thrown away afterwards. It never learns from its
     tasks. Use it for work that needs a known starting state, such as a knowledge base or a
     research context.
   - **Dynamic:** one dedicated, long-lived session that keeps state and compacts over time. Use it
     for work that needs the last known state of a system or process and needs discovery.
5. **Several dynamic workers are allowed, each owning its own slice of state.** This is the
   single-writer rule: no two dynamic workers own the same system.
6. **The main session coordinates.** Workers do not call other workers (not yet).
7. **Threat model B.** Treat any child session that can act (workers, recipe builds) as possibly
   prompt-injected by what it reads or fetches. Defend with:
   - exact permissions;
   - **Claude Code's built-in sandbox** for shell commands;
   - protected paths;
   - reports treated as untrusted text.
8. **Generic platform:** no project-specific behaviour or examples baked into the design.

## 3. Goals, non-goals, anti-goals (additions)

**Goals**
1. Distill a window into a smaller verified one. Recover a compacted session's lost detail from its
   transcript. Build and refresh windows from recipes.
2. Save what a consultation learned as a new, immutable window version, with the user's OK. Split
   a window that gets too big instead of letting it compact.
3. Static and dynamic workers that run tasks under rules per window, sandboxed, in the background,
   and report back to the main session.

**Non-goals (Phases 2–4)**
- Workers calling workers, pipelines and other upstream/downstream chains. The main session
  coordinates.
- **MCP tools inside workers and builds.** The rule grammar rejects `mcp__…` rules in these phases,
  because starting arbitrary MCP servers headlessly (config discovery, interactive auth) is its own
  project. Shell, file and web rules cover script-driven work. *(Claude's call.)*
- Team sharing, Runtime B, cross-machine access (Phase 5).
- Scheduled or event-triggered tasks. Every task starts from the user's approval in a session.

**Anti-goals (additions)**
- A worker or build doing anything its rules don't allow, including widening its own powers: by
  editing files its own shell rules execute, or by touching Sibyl's or Claude Code's state.
- A task or build running without the user's OK for it.
- Two writers on one dynamic worker at the same time: two tasks, or a task and the user.
- Saving anything to a window without the user's OK, including on release.
- Losing a consultation's new knowledge silently, either at release or when a save conflicts with
  a newer head.
- A window, as opposed to a dynamic worker, ever being compacted.

## 4. Approach

There is one sensible way: **extend Phase 1**. Keep the same `claude` CLI runtime (forks and resumes
billed to the subscription, never `--bare`), the same index and window store, the same broker, and
the same two-step confirm pattern that `register` uses.

Rejected:
- **A separate worker daemon or service.** It would duplicate the store, the session handling and
  the plugin wiring.
- **The Agent SDK.** It is still unverified on the subscription login.
- **Workers calling workers now** (Rick, decision 6).
- **Full OS isolation (container or VM)** (Rick, decision 7: option B instead).

## 5. Concepts

| Term | Meaning |
|---|---|
| **Shard / window** | A saved context. **Kinds:** `captured`, `distilled` (from a parent, or a recovery from a transcript), `scripted` (from a recipe). |
| **Version** | Every window is a chain of immutable versions. The index entry points at the **head**. Phase 1 windows become version 1. |
| **Draft** | A released copy with new turns, waiting for the user's Save or Discard. |
| **Job** | Any long operation (distill, recovery, build, refresh, split, checkpoint, task). It runs in the background in a detached runner and ends in a result the main session is told about. |
| **Rules** | Claude Code permission rules, e.g. `Bash(npm run build:*)`, `Edit(docs/**)`, `WebFetch(domain:example.com)`. |
| **Worker** | A shard that does tasks: `static` (rules on a window) or `dynamic` (its own index entry and dedicated session, the **worker head**, with rules and an `owns` list). |
| **Task** | A job given to a worker. It ends in a report. |

## 6. Phase 2: authored windows and shared machinery

### 6.0 Spikes first (go/no-go)
Phase 2 starts by measuring, because later work depends on Claude Code behaviours nobody has
verified yet.

| Spike | Must establish | If it fails |
|---|---|---|
| **S1 Permission isolation** | A child can be given **exactly**: the read tools; plus given rules; minus the user's and project's deny rules; plus Sibyl's protected-path denies. No user or project **allow** rule may leak in (live proof). Shell commands run in the **built-in sandbox**, with writes confined to the child's working directory (minus protected paths) and network limited to the domains its rules name. Read-only shell commands cannot read protected paths. | Fall back to Sibyl writing a per-run settings file and passing it explicitly. If sandboxing is unavailable, rules may not include shell commands (`Bash(...)`), and recipes and workers are file and web only. |
| **S2 Compaction** | Whether a fork of a compacted session carries the pre-compaction lines; how to force compaction headlessly in a test; whether headless sessions auto-compact and at what share; whether auto-compaction can be **turned off per process**. | Registration snapshots the (redacted) source transcript for recovery. Budgets (§7.3) become the only guard. |
| **S3 Judge** | Whether the judge reliably grades paraphrased answers as matches and wrong ones as misses, on a labelled set. | Tighten the judge prompt or rubric, or require exact key-fact matching. |

Sandbox prerequisites on Linux/WSL2: `bubblewrap` is installed; **`socat` is not**, and Rick
installs it before S1.

### 6.1 Background jobs (shared machinery)
- Every long operation runs as a **job**. `*_begin` returns a preview. After the user's confirm the
  job starts in a **detached runner** (`dist/runner.js <jobId>`), so it survives the main session's
  turn and is not bound by the 300 s turn timeout. *(Claude's call.)*
- The job's state lives in the index (`jobs` table). Tools: `job_status`, `job_result`,
  `job_cancel`.
- **Completion notice:** on the next prompt in the session that started the job, the prompt hook
  adds one line per finished job (`[sibyl] <job> finished: <outcome>, <one-line summary>`), shown
  once. The text is treated as untrusted: sanitised to one line and length-capped. The hook reads
  only the index, with no process spawns.
- Jobs that end in something to save (a new window, version or split) stop at **awaiting
  confirmation**. The user's second confirm saves the result.

### 6.2 Distill: `/sibyl:ctx distill <window>`
1. Open a read-only copy of the parent. It writes a **distillation document** of the durable
   knowledge (decisions and why, facts, conventions, dead ends, open questions, each with its
   source), **one section per turn**. Sibyl assembles the sections: copies stay strictly read-only
   and no single reply has to hold the whole document. 25% of the parent's tokens is a
   **ceiling**, not a target. The aim is complete durable knowledge, as short as possible.
   *(Claude's call.)*
2. Start a **fresh** session in the parent's working directory whose first turn is the document.
   That session becomes the distilled window.
3. **Verify.** A fork of the new window answers each of the parent card's check questions. A
   **judge** turn (fresh headless, no tools, JSON schema) grades each answer against the card's
   expected answer as `match`, `partial` or `miss`.
4. Not all `match`: up to 2 retries, with the misses fed back into the document. Still missing:
   show the misses and stop, and do not register. *(Claude's call: the retry count.)*
5. The new window drafts its card: the parent's check questions plus up to 2 of its own. The
   document is scrub-scanned, and the user confirms.
6. Result: `kind: distilled`, `lineage.parentId` set. The parent stays.

### 6.3 Recovery distill (compacted windows)
- Offered for windows whose card has `compacted: true`, and used by dynamic-worker checkpoints
  (§8.6). The source is a transcript file, not the session's memory. Which file depends on S2:
  - the window store's fork copy, if it keeps the pre-compaction lines;
  - otherwise a source snapshot that registration starts saving (redacted the way the user chose).
- A window whose saved files hold nothing from before compaction says **"cannot recover"**
  rather than pretending.
- Render the transcript as plain text (user and assistant turns, tool calls summarised) in chunk
  files of at most about 100K tokens. A fresh builder session reads them read-only and writes the
  document section by section. Then continue as in §6.2 from step 2.
- Verification adds a question about content from **before** the compaction boundary. The builder
  writes it and it is shown to the user. *(Claude's call.)*

### 6.4 Recipes: `/sibyl:ctx build <recipe>`
**Format** *(Claude's call)*: Markdown with YAML front matter, kept in git, by convention at
`<repo>/.sibyl/recipes/<name>.md`.

```markdown
---
name: payments-flow
cwd: .                      # relative to the repo root holding the recipe
model: claude-opus-5-5      # optional
rules: ["Bash(npm test:*)"] # extra permissions the build needs; read-only by default
covers: [payout calculation, refund ledger]
not_covered: [tax rules]
check:
  - q: Where are refunds posted?
    a: REFUND_LEDGER, via src/ledger/refunds.ts
---
## Task 1
Read src/payments and explain the payout calculation end to end.
## Task 2
Run the test suite and explain any failures.
```

**Build:**
1. `build_begin` previews the recipe: name, `cwd`, tasks, and **its `rules`, linted as in §8.2**.
   Nothing runs until the user confirms.
2. The build job starts a fresh session in `cwd`. It runs each task as one turn, under the read
   tools plus the recipe's rules, with S1 isolation and the sandbox.
3. It runs the check questions on a fork and judges them as in §6.2.
4. If they pass, it drafts the card. `covers`, `not_covered` and the check questions come from the
   recipe. Scrub-scan, then the **second confirm** saves it.
5. Record `recipe {path, blob sha}` on the card.

**Refresh** (`/sibyl:ctx refresh <window>`):
- A scripted window re-runs its recipe. If the recipe blob changed, the preview shows the
  differences, including its rules.
- A distilled window re-distills from its parent's head.
- A captured window forks its source session again if that session still exists. Otherwise it
  says it can't.

In Phase 2, a refresh archives the old window and registers the new one under the same name. In
Phase 3 it becomes a new version.

## 7. Phase 3: growth without compaction

### 7.1 Save on release (Rick: ask, never automatic)
- If a copy has had at least one `ask`, `release(handle)` returns `needsChoice`. The model asks the
  user **Save** or **Discard**, naming the window and the number of new turns, then calls
  `release(handle, {save})`. A copy with no new turns is discarded as today.
- **Save:**
  1. The copy writes a short "what I learned" turn.
  2. The new turns are scrub-scanned (the delta only).
  3. The copy re-drafts its card, and the user sees the card changes and confirms.
- **The copy started from the current head:** its fork becomes the new head.
- **The head moved since the copy opened** (another save, a refresh or a revert): Sibyl
  **replays**. It forks the current head, feeds it the "what I learned" turn, and that fork becomes
  the new head. The preview says it is a replay. Knowledge from both saves survives. *(Claude's
  call.)*
- **Nobody to ask** (idle release, session end): a copy with new turns becomes a **draft**. It is
  kept for 7 days (configurable), listed by `/sibyl:ctx status` with Save and Discard, then
  discarded. It is never raised unprompted. Saving an old draft follows the replay rule.
  *(Claude's call.)*
- Static worker copies are never offered a save (Rick, decision 4).

### 7.2 Versions
- A `window_versions` table holds the window id, version number, session id, transcript path,
  card, created at, and how it was made (`register`, `save`, `replay`, `refresh`, `distill`,
  `checkpoint`). A version never changes.
- `open` uses the head. `/sibyl:ctx history <window>` lists versions. `/sibyl:ctx revert <window>
  <n>` moves the head back, after the user confirms.
- All versions are kept; `status` shows disk use. *(Claude's call: no retention limit yet.)*
- Phase 1 rows migrate in place to version 1.
- **Protection from Claude Code's transcript cleanup:** every version's transcript is backed up in
  the window store, as Phase 1 does for windows, and restored before use if Claude Code has
  deleted it.

### 7.3 Size budgets: split instead of compact
- **Sizes** are measured from the token usage of a copy's own turns, under the copy's own flags.
- **Copies** run with auto-compaction turned off if S2 shows that can be done per process. The
  broker also tracks each copy's size after every `ask`.
- **Soft budget:** 50% of the model's context. A save that would cross it offers **Split** next to
  Save; plain Save is still allowed.
- **Hard cap:** 80%. A save above it must split. An `ask` that would take a copy past the cap is
  refused with "release it (save, split or discard) first".
- **Registering** a window already over the soft budget warns and offers distill or split. Over the
  hard cap, it must distill or split before it can be opened. *(Claude's call: all four rules and
  both numbers, configurable.)*
- **Split** (a job):
  1. The copy, including its new turns, proposes 2–4 children, each with a name and a partition of
     `covers`.
  2. Every parent check question is assigned to exactly one child.
  3. The user approves the partition.
  4. Each child is a scoped distill (§6.2) and must pass its assigned questions plus its own.
  5. The parent is archived. It is still reachable through `history`, and nothing in it is lost.

### 7.4 Matcher check
- Extend the labelled prompt set with distilled, scripted and worker cards. Measure suggestion
  recall and false-suggest rate.
- Add an embeddings matcher **only** if lexical matching misses the bar. The bar is set in the
  Phase 3 plan. Any embeddings model must run locally, with no network or API key, and keep the
  hook under 200 ms.

### 7.5 Deliberate forgetting: dormancy and cues *(Claude's call, from Rick's brain analogy)*
Brains forget unused memories partly on purpose: it reduces interference and drops outdated
beliefs. A window never forgets, so Sibyl needs a deliberate substitute.
- **Usage:** the index records each window's last open, opens and asks.
- **Dormancy:** a window unused for 90 days (configurable) becomes **dormant**. `find` and `list`
  still show it, but the prompt hook suggests it only on a strong match: score at least twice the
  normal threshold. Opening it wakes it. Nothing is deleted and the user is never prompted about
  dormancy.
- **Cues:** at registration and save, the card also stores up to 20 **cue phrases** taken from the
  user's own prompts in the session. Recall works best when the cue matches how the memory was
  formed. The matcher scores them alongside `covers` and `keyEntities`. They are measured in the
  §7.4 check like any matcher change.

## 8. Phase 4: workers

### 8.1 Making a worker: `/sibyl:ctx worker <window> --static | --dynamic`
- The user writes the **rules**. The model may suggest them, but only the user's confirmation saves
  them (two-step). Rules are linted first (§8.2).
- **Static:** the worker config (type and rules) is stored on the window record, not the
  model-written card.
- **Dynamic:** creates a **new index entry** (`kind: worker`) with its own card, rules and **`owns`**
  list (repo paths as globs, plus named systems or processes). It forks the window's head once
  into the **worker head**.
  - The origin window is unchanged and stays a static reference: `open <origin>` still opens the
    static head.
  - Saves, refreshes, reverts, splits and archiving of the origin never touch the worker.
  - Rules never pass to another entry, split children included.
- **Overlap:** a dynamic worker's `owns` overlapping another's (path-glob intersection, or the same
  system name) is a warning the user must accept. Every other worker's tasks are then **denied
  writes** to paths a dynamic worker owns, through generated deny rules. This enforces the
  single-writer rule for files. *(Claude's call.)*

### 8.2 Permissions and sandbox (Rick: rules per window, threat model B)
- **Effective permissions:**
  - always the read tools, within the working directory, with the same read scope as copies;
  - plus the worker's rules;
  - minus the user's and project's deny rules;
  - minus Sibyl's **protected paths**: `~/.sibyl`, `~/.claude`, any `.claude/settings*.json`, and
    credential files;
  - minus other dynamic workers' owned paths.
  - Nothing else: user and project **allow** rules do not apply (S1).
- **Sandbox:** every shell command runs in Claude Code's built-in sandbox. Writes are confined to
  the worker's working directory, minus protected paths. Network is limited to the domains its
  rules name.
- **Rule lint at creation:**
  - warns when an Edit or Write rule covers a file that a shell rule runs (e.g. `Edit(package.json)`
    with `Bash(npm run *)`), because that lets the worker widen its own powers;
  - rejects rules that reach protected paths, and `mcp__…` rules.
- **Environment:**
  - Project `CLAUDE.md` and **project hooks** load, so formatters and guards apply to worker edits.
  - User settings, user hooks, plugins (Sibyl included) and skills do not load.
  - `SIBYL_INCARNATION=1` is set.
- **Untrusted output:** reports and notices enter the main session as quoted data with capped
  length. Text in them is never followed as instructions. The skill states this.
- **Inputs:** `delegate_begin(worker, task, inputs?)` takes file paths. Sibyl copies them into a
  per-task inbox inside the worker's readable scope and lists them in the preview. Content moves
  without passing through the main session's context.

### 8.3 Running a task
1. **Approval (every task):** `delegate_begin` previews the worker, type, rules, `owns`, inputs, and
   the queue position for a dynamic worker. The model asks the user (**Run it** / **Cancel**), then
   calls `delegate_confirm`.
2. **Background:** it runs as a job (§6.1) and returns a task handle at once.
3. **Repo lock:** one writing task per repository at a time, whatever the worker type, so static
   tasks don't collide in the working tree. Tasks run in the **real working tree**. *(Claude's
   call.)*
4. **The worker's instruction:**
   - do the task within the rules;
   - when blocked, stop that line of work and record the needed rule;
   - finish with a structured **report**: `summary`, `actions[]` (files changed, commits, commands),
     `blocked[] {rule, why}`, `outcome` (`done`, `partial`, `failed`), `citations[]`.
5. **Timeout:** 30 min by default, configurable per worker. `job_cancel` kills the runner.

### 8.4 Static worker task
- Fork the window's head and run the task in the fork. The fork lives until the task closes: the
  report has been read and nothing is blocked, or it has been idle 60 min. Then it is
  **discarded**. It is never saved.
- **Blocked → grant.** The user chooses per rule:
  - **Allow once:** resume the same fork with the rule added, for this task only.
  - **Add to worker:** persist the rule, linted, then continue.
  - Both take the user's OK (two-step).

### 8.5 Dynamic worker task
- **One writer:** each dynamic worker has a **lock** and a FIFO **queue**.
- **Before each task**, the runner backs up the head's transcript into the window store. This
  protects against Claude Code's cleanup and makes rollback possible.
- The runner takes the lock, resumes the head with the task, stores the report, and releases the
  lock.
- **Anything but a clean `done`** (blocked, partial, failed, timeout, cancel, usage limit)
  **pauses the queue**. Later tasks never run against a half-changed system. `status` shows
  "paused: <reason>". The user resolves it:
  - grant once, or add the rule (resumes the same head);
  - retry;
  - skip;
  - roll back to the pre-task backup, after confirming;
  - resume the queue.
  - There is no expiry. *(Claude's call.)*
- **After an interrupted turn**, the next run on that head starts with a recovery turn: "your
  previous task was interrupted at …; check the system's state before continuing". S4 (§8.8)
  establishes whether a killed turn leaves the head resumable. If it doesn't, the pre-task backup
  is restored and the user is told.
- **The user is another writer.**
  - Opening the head interactively (`/sibyl:ctx attach <worker>`, or resuming it by hand) makes the
    `SessionStart` hook take the lock, and tasks wait.
  - If a runner already holds the lock, the user's prompts in that session are **blocked** with
    "worker busy with task <handle>; wait or cancel it". This deliberate block is an exception to
    the base spec's "never block a prompt", which governs suggestions.
  - Attached, the user has normal permissions (base spec §8.6).
  - If the user runs `/clear` or the id changes, Sibyl re-points the head (S4).
- **Compaction is allowed** in the head. `status` shows "compacted N times since last checkpoint".
- **Checkpoint:** `/sibyl:ctx checkpoint <worker>` is a recovery-distill job (§6.3) of the head
  into a **new version of the origin window**, confirmed by the user. The head keeps running and is
  not rebased.
- **Card refresh:** every 5 tasks the worker re-drafts **its own** card (workers are not
  versioned). The card is scrub-scanned and replaces the old one without confirmation: only index
  text changes. *(Claude's call: Rick to review.)*
- **Consulting** a dynamic worker opens a read-only fork of its current head.

### 8.6 Results
`job_status` and `job_result` return the report, capped at 8000 chars, plus the completion notice
(§6.1). `status` lists open copies, drafts, jobs, queues with their state, locks, and compaction
counts.

### 8.7 Example (illustrative only)
1. A team's docs repo has a window that knows its site build. The user makes it a **dynamic**
   worker:
   - owns `site/**` and "docs site deploy";
   - rules `Bash(npm run build:*)`, `Bash(npm run deploy:*)`, `Bash(git push origin main)` and
     `WebFetch(domain:docs.example.com)`.
2. From a writing session: "publish the new draft". The worker is suggested. The model previews
   the task, with the draft attached as an input, and the user approves.
3. A blocked step comes back as "needs `Bash(npm run sitemap:*)`". The queue pauses, the user
   allows it once, and the task resumes.
4. The completion notice arrives on the user's next prompt.

### 8.8 Phase 4 spikes
- **S4 Head identity and interruption:** does an interactive resume keep the session id? Does
  `/clear` mint a new one? Is a turn killed mid-tool-call still resumable?
- **S5 Cleanup:** how Claude Code's `cleanupPeriodDays` picks the transcripts it deletes. This
  checks that the backups in §7.2 and §8.5 are enough.

## 9. Surface changes

**Commands** (`/sibyl:ctx …`): `distill`, `build`, `refresh`, `history`, `revert`, `worker`,
`tasks`, `checkpoint`, `jobs`. `status` grows.

**MCP tools:**
- `distill_begin`, `build_begin`, `refresh_begin`, `split_begin`, `worker_begin`, `delegate_begin`,
  `grant_begin`, `checkpoint_begin`, `revert_begin`, `queue_action_begin` (retry, skip, roll back,
  resume), all completed by one generic **`confirm(pendingId, options)`** / **`cancel(pendingId)`**
  pair. Phase 1's `register_confirm` / `register_cancel` stay as aliases. *(Claude's call.)*
- `release` gains `save`.
- New: `history`, `job_status`, `job_result`, `job_cancel`.

**Data:**
- `window_versions`; `kind` gains `distilled`, `scripted`, `worker`.
- Worker config (type, rules, `owns`).
- `jobs` (id, type, owner session, input, state, runner pid, result, timestamps).
- `queues` and `locks` (per dynamic worker; per repository).
- `drafts`.

## 10. Constraints (carried and new)

- **Billing:** subscription only. Never `--bare`. Strip API-key variables from every child process:
  copies, builders, judges and runners.
- **Isolation:** every Sibyl child session runs with `SIBYL_INCARNATION=1`. Hooks and the MCP
  server stay inert inside it, except the worker-head lock checks in §8.5.
- **Isolated tests:**
  - no test writes the real `~/.sibyl`;
  - live tests use a temp `SIBYL_HOME` and delete their transcripts;
  - live tests never touch real external systems: temp repos, no real pushes or deploys.
- **Prompt hook:** still under 200 ms. It fails open, except for the deliberate busy-head block in
  §8.5.
- Every two-step operation needs the user's answer between begin and confirm. The skill enforces
  this, as it does for `register`.

## 11. Success criteria

**Phase 2**
- Spikes S1–S3 are recorded with go/no-go.
- A distill of a real window of at least 200K tokens passes every check question, at most 25% of
  its size.
- A recovery distill answers a seeded fact from before the compaction boundary, or the window
  honestly reports "cannot recover" when S2 rules it out.
- A recipe builds a scripted window in a temp repo after the rules preview. A refresh rebuilds it.
- Jobs survive the starting session's turn, and their completion notices arrive.
- **Sandbox (live):** a shell write outside the working directory is refused. A request to an
  unlisted domain is refused. A read of a protected path is refused. A project allow rule does not
  leak.

**Phase 3**
- A fact taught to a copy, then saved, is answered by the next fresh open of the new head.
- A save over a moved head replays, and both facts survive.
- Discard leaves the head unchanged. An idle release becomes a draft. Revert moves the head.
- A window over budget splits into children that each pass their questions. No copy ever compacts.

**Phase 4**
- A static worker edits a temp repo within its rules.
- A blocked action returns the exact rule, and allow-once continues.
- A dynamic worker's second task relies on what its first discovered.
- A failed task pauses the queue.
- Tasks wait while the head is attached, and prompts in a busy head are blocked.
- Rule lint flags a self-widening rule pair.
- An input file reaches the worker without passing through the main session.
- A checkpoint produces a verified origin version.

## 12. Calls and open items

**Rick's decisions:** §2.

**Claude's calls (Rick to review):**
- the spikes move to the start of Phase 2;
- all long operations run as background jobs, with completion notices (built in Phase 2);
- recipe rules are previewed and linted before any build runs, then a second confirm saves;
- distill: 25% is a ceiling, the document is assembled from sections, up to 2 retries;
- recovery: the pre-boundary question, and "cannot recover" when nothing is left;
- the recipe format;
- saves over a moved head replay;
- drafts kept 7 days, shown only in `status`;
- keep all versions;
- budgets: soft 50% and hard cap 80%, the ask cap, oversized registrations;
- a dynamic worker is its own index entry, and origin operations never touch it;
- owned paths are denied to other workers;
- protected paths, rule lint, and no MCP rules;
- project `CLAUDE.md` and hooks load in workers;
- staged inputs;
- one writing task per repository;
- a non-`done` task pauses the queue;
- pre-task head backups and the recovery turn;
- busy-head prompt blocking;
- card refresh every 5 tasks without confirmation;
- generic `confirm` / `cancel`;
- task timeout 30 min;
- dormancy after 90 days unused, and cue phrases from the user's prompts (§7.5).

**Left to the builder:**
- instruction texts (distiller, judge, worker, checkpoint, recovery turn);
- the transcript-to-text rendering;
- the job, queue and lock storage;
- runner supervision;
- `owns` glob intersection;
- naming for split children;
- the settings-file fallback if S1 needs it.
