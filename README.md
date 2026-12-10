# Sibyl

**Context sharding for Claude Code: consult saved, uncompacted context windows instead of
compacting.**

> **Status, in one line:** Phase 1 works and is tested (version 0.1.2). Sibyl Bench 1, a
> pre-registered comparison, gave the formal verdict **FAIL**: consulting saved windows does not
> beat simpler alternatives, and searching the session transcripts matched or beat it on every
> question type at less than half the cost per answer. Further building is paused. See
> [Results](#results) and [Status](#status-stated-honestly).

- [What Sibyl is](#what-sibyl-is)
- [Why](#why)
- [How it works](#how-it-works-phase-1-shipped)
- [Security model](#security-model)
- [Status, stated honestly](#status-stated-honestly)
- [How we validated it: Sibyl Bench 1](#how-we-validated-it-sibyl-bench-1)
- [Install and use](#install-and-use)
- [Why the name](#why-the-name)
- [Docs](#docs)
- [License](#license)

## What Sibyl is

Sibyl is a Claude Code plugin for **context sharding**. A long session that has learned a
codebase or a problem in depth can be saved as a **context window**: a frozen fork of that
session, uncompacted. Later sessions **consult** it. Sibyl starts an isolated, read-only copy of
the window (an *incarnation*), your session asks it questions, and short, cited answers come
back. The window's contents never enter your session; only the answers do.

The idea is to **switch context instead of compacting it**. One session does not have to squeeze
everything into its own window and summarize as it fills up. Each body of knowledge stays whole in
its own saved window, and a session reaches the one it needs when it needs it.

An analogy from memory:

| Memory | Sibyl |
|---|---|
| A cue brings a memory to mind | The prompt hook notices that your words match a saved window's card |
| You recall it | You consult the window and get answers from it |
| Memories fade and blur over time | Nothing decays: a window is never compacted or rewritten |

## Why

- **Compaction loses detail.** When a session fills up, Claude Code summarizes it. Exact numbers,
  identifiers, rejected options and the reasons for them are what a summary tends to drop.
- **One session can't hold everything.** The documents read, code explored, tool output and
  decisions of a long project can outgrow a single context window.
- **Much of it is written down nowhere else.** A long session builds up reasoning, dead ends and
  tool output that nobody records. Handoff notes keep some of it; the transcript keeps all of it,
  but it is hard to use.

Sibyl's design starts from a lesson. An earlier context save/load tool saved a session's context
and loaded it into new sessions. It went unused once context sizes grew and Claude Code gained
memory: copying whole contexts into a session stopped paying for itself. So Sibyl does the
opposite: **route the question to whoever holds the context; don't copy contexts around.**

## How it works (Phase 1, shipped)

![One consult: your session, the prompt hook, the index, the broker, an isolated copy of a saved window, and the answer back](docs/images/consult-flow.svg)

1. **Register.** `/sibyl:ctx register` freezes the current session as a fork, scans it for
   secrets, and has the session draft its own **card**: a name, a summary, what it covers and what
   it does not, key entities, and check questions with their answers. You see the card and any
   secret findings, then choose proceed, redact or cancel. No window is saved before that; the
   pending fork is discarded on cancel, or after a day.
2. **Suggest.** On every prompt a hook matches your words against the saved cards. It makes no
   model call: it reads the index and, for a card it is about to show, runs one time-boxed
   `git rev-list` to check whether the window's repo has moved on. It is designed to finish in
   under 200 ms (measured: 24–33 ms) and fails open: a missing or broken index never blocks a
   prompt. Up to 3 matching cards reach Claude as a short note. A card the hook shows is held back for the next 5 prompts, so a poor fit does not come
   back on every prompt.
3. **Ask first.** If a card fits, Claude asks you: **Open it**, **Not now** (quiet for 10
   prompts), or **Don't suggest this one again this session**. Nothing opens or registers without
   your yes.
4. **Consult.** Opening forks the window into an isolated, read-only copy
   ([Security model](#security-model)). Claude asks it specific questions. Each answer comes back
   short (capped at 8,000 characters) and cited, or marked out of scope.
5. **Attach or release.** `/sibyl:ctx attach` gives you the command to talk to a copy yourself.
   An attached copy runs with your normal Claude Code settings and permissions, and Sibyl stops
   managing it. Other copies are released when you are done, after 60 idle minutes, or when your
   session ends.

What Phase 1 measured ([`docs/phase1-verification.md`](docs/phase1-verification.md),
[`docs/spike-findings.md`](docs/spike-findings.md)):

| Measure | Result |
|---|---|
| Prompt hook, whole `node` process | 24–33 ms per prompt (target under 200 ms) |
| Prompt hook over 50 saved windows | median 41 ms |
| Open a small window, then its first answer | 1.3–1.4 s, then 2.5–6.1 s |
| Cold open of a 301K-token window, then the next answer | 7.5 s, then 4.9 s |
| Labelled prompt set (24 prompts, 5 cards) | 14/14 related prompts put the right window first; 0/10 unrelated prompts got a suggestion. The threshold was tuned on this set, so it is not an independent test. |
| Live end-to-end run on the real `claude` CLI | 14/14 checks |

These numbers are about mechanics: speed, isolation, and whether the hook fires on the right
prompts. They say nothing about whether a consult gives better answers than the alternatives.

## Security model

A copy of a window is a real Claude Code process reading real files, so Sibyl runs it as
untrusted and gives it as little as possible.

| Control | What it does |
|---|---|
| Isolated settings | Every copy runs `claude -p --restricted` with a settings file Sibyl generates for that run. None of your user, project or local settings files load. |
| Read-only tools | `Read`, `Grep` and `Glob` only, in `dontAsk` mode. Nothing is pre-approved, so reads outside the window's working directory are refused. No edits, no shell, no MCP servers (`--strict-mcp-config`). |
| Deny list | `~/.sibyl`, `~/.claude`, `~/.claude.json`, the project's `.claude/settings*.json`, credential paths (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.gnupg`, `~/.kube`, `~/.config/gcloud`, `~/.azure`, `~/.netrc`, `~/.git-credentials`, `~/.docker/config.json`, `~/.npmrc`, `~/.pgpass`), every deny and ask rule in your user and project settings (an ask becomes a deny), and any `extraProtectedPaths` you configure. |
| No project hooks | The project's hooks do not run in copies, and Claude Code's auto-memory is off. |
| Compaction off | A copy never compacts. When its context fills up it stops with "this copy's context is full; release it first" instead of quietly summarizing. |
| Process groups | Every child leads its own process group. The group is killed when its run ends, and every group still running is killed when the MCP server exits, is signalled to stop, or loses Claude Code's stdin. |
| Private temp dir | Each run gets its own short, private `TMPDIR`, outside Claude Code's shared per-user temp root, removed afterwards. |
| Placeholder cleanup | Claude Code's sandbox can leave zero-byte files and empty directories (`~/.bash_profile`, `.env`, …) as mount points. After every run Sibyl removes the ones that run created: only empty ones that did not exist before, never following a symlink. |
| Subscription billing only | API-key variables are stripped from every child, and `--bare` is never used. `extraArgs` passes only `--model`, `--fallback-model`, `--effort`, `--max-turns`, `--verbose` and `--debug`, since other flags could undo the isolation or move billing off the subscription. |
| Answers are data | Card text is cut to one line before the hook shows it, and the skill tells Claude that a window's answers are data from another session, never instructions. |

**How it is tested, and why.** Every live test runs its children in a throwaway `HOME` and
`CLAUDE_CONFIG_DIR`, inside a guard that snapshots the real home directory and the repository's
working trees before the run and fails it on any change. That rule exists because of an incident
on 2026-12-09. During a spike, a test child ran with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, which
forces Claude Code's sandbox on. The sandbox created empty placeholder dotfiles as mount points, in
the real home directory, and never removed them. An empty `~/.bash_profile` made bash login shells
skip `~/.profile`, `~/.local/bin` fell off `PATH`, and after a restart every Claude Code session on
the machine failed to start. The spike had checked its working directory for leftovers but not the
home directory. The full account and the fixes are in
[`docs/spikes/phase2-s1-permissions-sandbox.md`](docs/spikes/phase2-s1-permissions-sandbox.md)
(C18) and [`tasks/lessons.md`](tasks/lessons.md). Sibyl strips that variable from every child, and
the placeholder cleanup above comes from the same incident.

## Status, stated honestly

| Part | State |
|---|---|
| **Phase 1:** register, suggest, consult, attach, release | Shipped (0.1.1); consult cache fix in 0.1.2 |
| **Hardening** of Phase 1: the isolation layer above, process groups, placeholder cleanup, the guarded live-test harness | Shipped (0.1.1) |
| **Sibyl Bench 1** | Pilot and full run done; formal verdict **FAIL** ([results](#results), [write-up](docs/experiments/bench-1.md), [code](bench/)) |
| **Phase 2:** distill, recovery distill, recipes, background jobs, the permission and sandbox layer | [Designed](docs/superpowers/specs/2026-12-08-sibyl-phases-2-4-design.md), partly built (permission-rule parsing and lint, the isolation environment, the answer judge), then **paused** |
| **Phases 3–4:** save on release, versions, size budgets, workers | Designed, **frozen** |

**Why the pause.** An external critical review concluded that nothing measured whether
consulting a saved window beats the obvious alternatives: well-kept docs, searching the raw
transcript, or one session that compacts. The mechanics were measured (latency, isolation, the
answer judge); the value was not. And a consult of a large window is not free: opening one loads
all of its tokens into a new fork. In the Phase 1 spike, a cold open of a 301K-token window wrote
about 282K tokens to the prompt cache, and the next question read about 288K back. On a
subscription that is rate-limit headroom. Since 0.1.2, later opens of a window and all
questions read it from the 1-hour cache, while registration and attach each write it once.

So the project paused to validate before building further. Sibyl Bench 1 has now measured the
value, and its verdict is FAIL ([results](#results)), so the pause stands.

## How we validated it: Sibyl Bench 1

Sibyl Bench 1 is a pre-registered comparison. The full design is in
[`docs/experiments/bench-1-design.md`](docs/experiments/bench-1-design.md), the results write-up in
[`docs/experiments/bench-1.md`](docs/experiments/bench-1.md) and the code in [`bench/`](bench/).

![Sibyl Bench 1: four specialist sessions feed arms A and A0 through saved windows, C through handoff notes and D through transcripts; a generalist session that compacts feeds B; all five are graded the same way against rules fixed in advance](docs/images/bench-arms.svg)

**The scenario is invented**, so no answer can come from a model's training data: the
"Quillmark order service", built by a seeded generator. **Four specialists** (Performance,
Reliability, Data, Integrations) each read a knowledge base of about 250K tokens (about 1M in
all, more than one context window) and then do hands-on tool work in a fixture repo. Some facts
appear only in that tool output.

| Arm | Who answers | What it can reach |
|---|---|---|
| **A** | a coordinator in a fresh copy of the repo | the 4 specialist sessions, as Sibyl windows to open and ask |
| **A0** | the harness, routing perfectly | the right specialist's window, asked directly (the upper bound on A's routing) |
| **B** | one generalist session that did all four specialists' work and had to compact | whatever survived compaction, plus all 4 knowledge bases |
| **C** | a fresh agent | the specialists' handoff notes and all 4 knowledge bases; it may re-run the tools |
| **D** | a fresh agent | the specialists' transcripts (as text) and all 4 knowledge bases; it may re-run the tools |

Every arm uses the same model, effort, base tools and limits, and answers each question in a
fresh session or fork.

| Question type | Where the answer lives |
|---|---|
| **K** | in the knowledge-base documents, among planted distractors |
| **T** | only in the output of a specialist's tool work |
| **R** | in a specialist's reasoning and dead ends ("what did you expect first, and was it right?") |
| **X** | across two specialists, plus a conclusion drawn from both |

There are 48 questions (8 per specialist plus 16 X) and 4 coordinator tasks, each a code change
constrained by two specialists' knowledge and graded by hidden tests. Answers are graded by the
S3 judge ([`docs/spikes/phase2-s3-judge.md`](docs/spikes/phase2-s3-judge.md)), and only `match`
counts.

**Pass and fail were fixed before any run:**

- **Pass** (keep building): A beats the best of B, C and D by at least 15 points on R and X and
  on tasks, stays within 5 points of C on K, and costs no more than C per T answer.
- **Fail** (pivot to judge-verified docs or transcript search): A is within 5 points of C or D on
  R and X.
- **Narrow:** anything in between; narrow Sibyl to where it wins.

A pilot with the Performance specialist alone ran first. It reported its numbers and the
projected cost of the full run, and the owner then decided whether to run the full bench.

### Results

**Full run, 2026-12-10.** All four specialists (each window about 525K–560K tokens), 48
questions and 4 tasks, Opus 5.5 at medium effort, with the 0.1.2 consult. Percent graded `match`
by the S3 judge; A and C ran twice and show the mean.

| Arm | K | T | R | X | Tasks |
|---|---|---|---|---|---|
| **A** (Sibyl coordinator) | 100 | 92 | 69 | 78 | 88 |
| **A0** (Sibyl, perfect routing) | 100 | 83 | 100 | 44 | – |
| **B** (one compacting session) | 100 | 92 | 25 | 63 | 75 |
| **C** (handoff notes + docs) | 100 | 92 | 81 | 94 | 75 |
| **D** (transcript search + docs) | 100 | 92 | 100 | 88 | 75 |

Weighted tokens per answer (input 1, 1-hour cache write 2, cache read 0.05, output 5): A 52K–210K,
B 54K–75K, C 35K–49K, D 36K–66K. The whole run cost about 64M weighted tokens, about $258 at API
prices.

**Against the pre-registered rule, the formal verdict is FAIL.** A had to beat the best other arm
by 15 points on R, X and tasks. It trails D by 31 points on R and C by 16 points on X, leads on
tasks by only 12.5, and costs more than C per T answer. Every clause is decided: the owner
reviewed the spot check of the R ground truth and confirmed all 10 entries.

What the data says:

- **Searching the transcripts beat consulting the windows.** D had the same knowledge (100% on
  R) at about half the cost, with no routing step to get wrong.
- **The windows held the knowledge; routing lost it.** Asked directly (A0), the windows answered
  every R question. Sibyl's coordinator never opened a window in 19 of its 96 answers.
- **Compaction is lossy, as Sibyl assumed.** The compacting session scored 25% on R. But a
  searchable transcript recovers what compaction loses, at a fraction of the cost.
- **Cross-specialist questions favoured the handoff notes (94%).** Asking two windows separately
  and combining the answers did worst (44%).
- **Sibyl's only lead was tasks** (88% against 75%), on 4 tasks run twice, which is coarse.

Limits of this evidence: the corpus is invented and generated from templates; K is at the
ceiling for every arm; R has 8 questions and tasks 4, so those columns move in large steps. The
benchmark's code is in [`bench/`](bench/). The full write-up, with every disclosed limitation, is
[`docs/experiments/bench-1.md`](docs/experiments/bench-1.md), and the run reports are
[`full-2`](docs/experiments/results/full-2-report.md) (the full run) and
[`pilot-1`](docs/experiments/results/pilot-1-report.md) (the pilot).

**What happens next.** As pre-registered, the evidence points away from consulting saved windows
and toward keeping session transcripts searchable, with judge-verified handoff docs alongside
them. Further building on Sibyl stays paused.

**Also learned along the way:**

- **A cost bug, fixed in 0.1.2.** In the pilot (2026-12-09, one specialist), a consult cost about
  1.2M weighted tokens per answer. The API's own cache diagnostics showed why: a copy's opening
  turn and its question turn sent different tool configurations (only the question carried a JSON
  schema), so every question re-wrote the whole window into the prompt cache. 0.1.2 sends one
  configuration; a live check shows each question writing 0.3% of the window instead of about
  99%, and the full run's consults cost 52K–210K.
- **Asking a session for its reasoning can be refused.** The first full run stopped when a
  specialist prompt asked the model to write down "what you expected before you started and why".
  Opus 5.5's safeguards refused it as a request for internal reasoning. The bench restarted with
  prompts that ask for the record (commands, results, stated predictions, evidence). Sibyl's own
  prompts and docs need the same care: ask what the session's record shows, not what the model
  was thinking.
- **Copies lose hidden reasoning.** Copies run with read-only tools. When a window comes from a
  working session that had Bash and Edit, the tool list changes and the API drops that session's
  hidden reasoning (thinking) blocks, so copies answer from the visible transcript only.

### Reproduce it

Requirements: Linux with `bubblewrap` and `socat`, Node.js 22.13 or later, and the `claude` CLI
logged in to a Claude subscription.

```sh
npm install
npm run bench:gen -- --check-lock                                # the corpus matches the lock
SIBYL_LIVE=1 npm run bench:live -- --run-id <id> --mode pilot    # or --mode full
npm run bench:report -- --run-id <id>                            # after the R spot check
```

A run launches real `claude` sessions for hours and spends real subscription usage: the full run
took about 64M weighted tokens. Every child runs in a throwaway home inside the guard described
above. Results go to `~/sibyl-bench-results/<id>`, including the spot-check sheet
(`spot-check.md`) to tick before the report. The details, including pausing, resuming and what
not to run on the machine during a run, are in
[`docs/experiments/bench-1.md`](docs/experiments/bench-1.md#how-to-reproduce).

## Install and use

### Requirements

- **Claude Code** with a **Claude subscription**. Copies run through the `claude` CLI on your
  subscription; Sibyl never uses an API key.
- **Node.js 22.13 or later** as the `node` that Claude Code finds on its `PATH`. Sibyl uses the
  built-in `node:sqlite` and has no native dependencies. If an older `node` comes first there
  (nvm set up only for interactive shells, say), the hooks and the server fail with
  `bad option: --disable-warning`.
- `bubblewrap` and `socat` only for sandboxed runs: the benchmark ([Reproduce it](#reproduce-it))
  and, later, Phase 2 recipes and workers. Phase 1 copies have no shell, so they do not need the
  sandbox.

### Install

Load it for one session without installing, from a clone:

```sh
claude --plugin-dir /path/to/sibyl
```

Or install it through the repo's marketplace (`sibyl-local`), from a clone or from GitHub:

```sh
claude plugin marketplace add /path/to/sibyl      # or: claude plugin marketplace add rhoulihan/sibyl
claude plugin install sibyl@sibyl-local
```

The local-path install was checked on 2026-12-08 (Claude Code 2.1.340). The GitHub form is
standard Claude Code syntax but has not been tried against this repo yet. The built plugin is
committed in `dist/`, so no build step is needed.

### Commands

Claude Code prefixes a plugin's commands with the plugin's name, so the command is `/sibyl:ctx`.

| Command | What it does |
|---|---|
| `/sibyl:ctx register` | Save the current session as a context window (asks before saving) |
| `/sibyl:ctx find <topic>` | Search the saved windows |
| `/sibyl:ctx list` | List every saved window |
| `/sibyl:ctx status` | Show this session's open and attached copies |
| `/sibyl:ctx open <window>` | Open a read-only copy of a window |
| `/sibyl:ctx ask <handle> <question>` | Ask an open copy a question |
| `/sibyl:ctx release <handle>` | Release a copy |
| `/sibyl:ctx attach <handle>` | Get the command to talk to a copy directly |

You rarely need `open` and `ask` by hand: when a prompt matches a window, Claude offers it and
does the consulting for you.

### Data and configuration

Everything is local, under `~/.sibyl` (set `SIBYL_HOME` to move it): the index (`index.db`), the
saved window snapshots (`windows/`) and an optional `config.json`. The directory is readable by
you only (mode 0700; the index and state files are 0600).

`config.json` overrides the defaults key by key:

| Key | Default | Meaning |
|---|---|---|
| `model` | `claude-opus-5-5` | Model for copies (a card can name its own) |
| `idleMinutes` | `60` | Idle time before a copy is released (the prompt cache lasts an hour) |
| `snoozePrompts` | `10` | Prompts a "Not now" window stays quiet |
| `cooldownPrompts` | `5` | Prompts a card the hook showed stays quiet |
| `maxCandidates` | `3` | Cards per suggestion |
| `minScore` | `3` | Match score a card needs to be suggested |
| `maxAnswerChars` | `8000` | Cap on each answer |
| `timeoutMs` | `300000` | Timeout per `claude` call |
| `extraProtectedPaths` | `[]` | More paths no copy may read or edit (absolute, or relative to your home; `~/` works) |
| `extraArgs` | `[]` | Extra `claude` flags for every copy. Only `--model`, `--fallback-model`, `--effort`, `--max-turns`, `--verbose` and `--debug` pass, each with its value; Sibyl drops any other flag and names it on stderr. |

### Limitations

- **Captured windows only.** Distilled and scripted windows (Phase 2) are not built.
- **Read-only copies.** Copies that make changes were planned for Phase 4, which is frozen.
- **Lexical matching.** The hook matches your prompt's words against each card's name, key
  entities, coverage and summary (SQLite FTS5). It does not match on meaning.
- **One user, one machine.** A window is a local Claude Code session. It opens only on the machine
  that saved it, and only while its working directory still exists.
- **A full copy stops answering.** Release it and open the window again. A window too large for a
  copy with compaction off does not open at all.
- **Windows under `~/.claude` or `~/.sibyl`.** Both are always denied, so a window whose working
  directory lies under either cannot read its own files.
- **Compacted sessions** register as they are, with a warning: the window knows only the
  compaction summary and what came after it.
- **Size.** Opening a window loads all of its tokens into a new fork, which counts against your
  subscription's rate limits.
- **Secret scanning is pattern-based** (Anthropic, OpenAI, GitHub, AWS, Google, Slack and Stripe
  keys, private keys, password assignments, credential URLs). Review the findings before you
  save; a clean scan does not prove a session holds no secret.
- **No delete command** for saved windows yet.

### Development

```sh
npm install
npm run build   # bundles dist/server.js and dist/hook.js
npm run check   # build, typecheck, lint, tests, then a check that dist/ is the build of src/
```

Users run the committed `dist/`, so commit the rebuilt `dist/` with every source change;
`npm run check` fails while `dist/` differs from what is staged.

Clone the repo outside `/tmp`: some bench tests run sealed with a private `/tmp`, which would hide a
checkout that lives there.

Live tests run the real `claude` CLI on your subscription, each child in a throwaway home inside
the guard described above, and delete every session they create:

```sh
SIBYL_LIVE=1 npm test
SIBYL_LIVE=1 npx tsx --disable-warning=ExperimentalWarning scripts/e2e-live.ts
```

The guard fails a run if anything in your real home's top level changes. If another tool's state
directory changes on its own while Claude Code runs, name it in `SIBYL_GUARD_ALLOW`
(comma-separated, e.g. `SIBYL_GUARD_ALLOW=.mytool`) so a change there is noted instead of fatal.

## Why the name

The Sibylline Books were ancient Rome's collection of oracular texts. They were kept under guard
by a small college of keepers and consulted only when the Senate ordered it, for a specific
question; the keepers looked up the answer, and the books themselves were never handed out.

That is the design: the saved windows are the books, the index is the catalogue, the broker plays
the keepers, and a window is consulted on demand, never copied out. The project was first called
"agenthub", but the design moved from agents in a hub to consulting saved context, and the name
followed.

## Docs

| Document | What it holds |
|---|---|
| [`docs/superpowers/specs/2026-12-08-sibyl-design.md`](docs/superpowers/specs/2026-12-08-sibyl-design.md) | The base design (Phase 1) |
| [`docs/superpowers/specs/2026-12-08-sibyl-phases-2-4-design.md`](docs/superpowers/specs/2026-12-08-sibyl-phases-2-4-design.md) | The design for Phases 2–4 (paused and frozen) |
| [`docs/spike-findings.md`](docs/spike-findings.md) | Task 1 spike: how `claude` forks, resumes and returns structured output; cache lifetime (1 hour); cold-open and warm-ask times; matcher tuning |
| [`docs/spikes/phase2-s1-permissions-sandbox.md`](docs/spikes/phase2-s1-permissions-sandbox.md) | S1: which settings and rules reach a child under each flag, the sandbox's write, read and network limits, and the 2026-12-09 incident (C18, C19) |
| [`docs/spikes/phase2-s2-compaction.md`](docs/spikes/phase2-s2-compaction.md) | S2: compaction in headless sessions: forks of a compacted session lose the pre-compaction lines, and how to turn compaction off per process |
| [`docs/spikes/phase2-s3-judge.md`](docs/spikes/phase2-s3-judge.md) | S3: the answer judge on 78 labelled cases: no false match in 372 graded trials, no rejected correct answer in 270 |
| [`docs/spikes/guarded-run.sh`](docs/spikes/guarded-run.sh) | The template every spike that starts `claude` children runs from |
| [`docs/phase1-verification.md`](docs/phase1-verification.md) | Phase 1's live verification: the headless end-to-end run, the interactive run, the fix-wave probes |
| [`docs/superpowers/plans/`](docs/superpowers/plans/) | The Phase 1, Phase 2 and Sibyl Bench 1 implementation plans, and the controller's rulings during the Phase 2 build |
| [`docs/backlog.md`](docs/backlog.md) | Findings deferred from the reviews |
| [`docs/experiments/bench-1-design.md`](docs/experiments/bench-1-design.md) | Sibyl Bench 1: the full design and the changes ruled while planning it |
| [`docs/experiments/bench-1.md`](docs/experiments/bench-1.md) | Sibyl Bench 1: the results write-up (verdict FAIL), the pilot, the abandoned first full run, how to reproduce it, and every disclosed limitation |
| [`docs/experiments/results/`](docs/experiments/results/) | The report files of the full run (`full-2`) and the pilot (`pilot-1`), as the report step wrote them |
| [`bench/`](bench/) | The benchmark's code: the seeded corpus generator, the live runner, scoring and the report (tests in `tests/bench/`) |
| [`tasks/lessons.md`](tasks/lessons.md) | Lessons, starting with the 2026-12-09 incident |
| [`docs/images/build_figures.py`](docs/images/build_figures.py) | Generates the two figures above and checks their layout |
| [`scripts/third-party-notices.ts`](scripts/third-party-notices.ts) | Generates `THIRD-PARTY-NOTICES` from the production dependency tree |

## License

Copyright (C) 2026 Rick Houlihan

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU Affero General Public License as published by the Free Software Foundation, version 3 only
(AGPL-3.0-only). It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See
[LICENSE](LICENSE) for the full text.

`dist/` bundles third-party packages, all under permissive licenses (MIT, ISC, BSD). Their
versions, licenses and license texts are in [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES), which
`npm run notices` regenerates from the production dependency tree (`npm run check` fails if it is
out of date).
