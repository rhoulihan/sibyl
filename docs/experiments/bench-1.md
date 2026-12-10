# Sibyl Bench 1

Status: done. The full run, `full-2` (2026-12-10), gives the formal verdict **FAIL** under the
pre-registered rule: consulting saved windows did not beat the alternatives, and searching the
session transcripts matched or beat it on every question type at less than half the cost per
answer. See [Results](#results).

| | |
|---|---|
| Design | [bench-1-design.md](bench-1-design.md) |
| Plan | [`docs/superpowers/plans/2026-12-09-sibyl-bench-1.md`](../superpowers/plans/2026-12-09-sibyl-bench-1.md) |
| Code | [`bench/`](../../bench/) (generator, live runner, scoring and report) and its tests in [`tests/bench/`](../../tests/bench/) |
| Reports | [full-2](results/full-2-report.md) (the full run) and [pilot-1](results/pilot-1-report.md) (the pilot), as the report step wrote them |

## Question

Does a collection of focused, uncompacted context windows, which a coordinator consults on demand
(Sibyl), answer questions and make changes better than the obvious alternatives: one session that
compacts as it fills, handoff documents, or grep over transcripts?

## Scenario (invented)

Everything is invented and generated from a seed: the "Quillmark order service", a small
TypeScript repository, and four knowledge bases of about 250K tokens each (about 1M in all), so no
single session holds them all without compacting.

| Specialist | Knowledge base | Tool work (facts only visible in tool output) |
|---|---|---|
| Performance | database design notes, query-plan guide, tuning ADRs | `bench/query.sh` on three index strategies; one fails a planted edge case |
| Reliability | incident postmortems | a flaky test whose cause shows only after many runs with a debug flag |
| Data | data dictionary and migration history | a migration that fails on a planted row |
| Integrations | vendor API reference and changelog | two client libraries; one silently truncates a field |

Each specialist works through a fixed script of 25 prompts (reading, tool work, a work log of the
hands-on steps, the superseded values, and handoff notes of at most 3,000 words), headless, with
Opus 5.5.

## Arms

All arms use the same model (`claude-opus-5-5`) at the same effort (`medium`).

- **A, Sibyl:** the four specialist sessions saved as windows; a fresh coordinator with Sibyl's
  tools decides which windows to open, asks them, and answers.
- **A0, direct:** each question sent straight to the right window (X: the first window, then the
  second with the first answer relayed). It separates routing errors from answer quality.
- **B, generalist:** one session runs all four scripts in turn and compacts as it fills; each
  question goes to a fresh fork of its final session.
- **C, docs:** a fresh session with the repository, the handoff notes and all four knowledge bases.
- **D, transcript grep:** a fresh session with the repository, the knowledge bases and the
  specialists' transcripts rendered as text.

## Question types and tasks

48 questions: per specialist 3 K (knowledge-base facts), 3 T (tool-output facts) and 2 R (what
the session recorded: its stated predictions, dead ends and the evidence for them), plus 16 X
(cross-domain, needing two specialists). Four coordinator tasks: small code changes that must
respect a constraint from each of two specialists, graded by hidden tests (a functional test and
one per constraint) inside bubblewrap.

## Scoring (judge v3, R ground truth and the spot check)

- **Judge:** the S3 judge, rubric v3 (`src/verify/judge.ts`): one call per question and expected
  answer, holding every arm's and rep's candidate, shuffled by a seed from the question id. Only
  `match` passes. A 6-item hand-labelled calibration set (`bench/data/judge-calibration.json`)
  must agree 6/6 before anything else is judged. A judge failure leaves the items ungraded, never a
  miss; a rerun judges only those.
- **K, T, X ground truth:** the planted facts, exact.
- **R ground truth:** extracted per lineage by a separate, fresh, tool-less session of the same
  model that sees no arm's answer: from each specialist's transcript for A, A0, C and D, and from
  the generalist's own segment for B, with `Read` results elided in both. Every answer needs one to
  three verbatim quotes of at most 300 characters, checked mechanically, with one rerun; a failed
  extraction is retried on the next run. A human then checks up to 10 of them; an unfinished
  check means no verdict, and a rejected one makes the run invalid. A truth that failed, or that
  the session's transcript does not answer, also holds the verdict until a human sets `override`
  or `exclude` on it in `r-truth.json`; an excluded R question leaves every arm, so all arms are
  scored on the same questions. A grade records the hash of the answer it was judged against
  and the answer's attempt, so an override or a re-recorded answer is judged again.
- **Cost:** weighted tokens per answer, input = 1 (Opus 5.5 prices on 2026-12-09: 5-minute cache
  write 1.25, 1-hour cache write 2.0, cache read 0.05, output 5; a cache write the CLI does not
  split by TTL is weighted 2.0). Raw token counts are reported beside them.

## Pre-registered pass/fail rule

Verbatim from the approved design:

> Pass: A beats the best of B, C, D by ≥15 points on R and X and on tasks, while staying within 5
> points of C on K and costing no more than C per T answer. Fail: A within 5 points of C or D on R
> and X → pivot to judge-verified docs or transcript search. In between: narrow, and say so.

Mechanically (`bench/src/score/verdict.ts`), with `r(arm, t)` the match rate (the mean of the
reps' rates where an arm runs twice), `task(arm)` the task pass rate and `cost(arm, "T")` the mean
weighted cost per T answer:

```
best3(t)  = max(r(B,t), r(C,t), r(D,t));   bestTask = max(task(B), task(C), task(D))
PASS   ⇔ r(A,R) − best3(R) ≥ 15  ∧  r(A,X) − best3(X) ≥ 15  ∧  task(A) − bestTask ≥ 15
          ∧  r(A,K) ≥ r(C,K) − 5  ∧  cost(A,T) ≤ cost(C,T)
FAIL   ⇔ r(A,R) − max(r(C,R), r(D,R)) ≤ 5  ∧  r(A,X) − max(r(C,X), r(D,X)) ≤ 5
NARROW ⇔ neither
INVALID    when B never compacted (full run), a knowledge base was not read in full (by a
           specialist or the generalist), a handoff is missing, empty or a link, or a spot check
           was rejected (checked first); the build step stops the run at once on the build ones
           (exit 1, results kept)
INCOMPLETE when an answer or task is missing or ungraded, R ground truth is missing or failed, or
           the spot check is unfinished (checked second)
pilot: every X term dropped; the label is "PILOT SIGNAL: …", a signal, not a verdict
```

## Pilot protocol

The Performance specialist only: its 8 questions and 2 tasks (TASK-1 and TASK-2, counted on the
functional and Performance tests only), every arm once, and arm B's compaction window at 250,000
tokens. It reports a pilot signal (no X clause) and the projected cost of the full run, and checks
what stage 1 could not: that no copy of the answer key lies in `/tmp` or `/var/tmp` outside the
run root, the CLI's usage against the transcripts' sums, that a coordinator under `--restricted
--strict-mcp-config` can open, ask and release a throwaway window through the bench MCP server,
that the fixture's tools run in the specialist sandbox, and how the CLI reports a `--max-turns`
stop. The preflight runs again on resume when the `claude` version changed.

## How to reproduce

Requirements: Linux with `bubblewrap` and `socat`, Node.js 22.13 or later, and the `claude` CLI
logged in to a Claude subscription (the bench never uses an API key). A live run starts real
`claude` sessions for hours and spends real subscription usage: `full-2` used about 64M weighted
tokens and `pilot-1` about 28M (see [Cost](#cost)). Every child runs in a throwaway home inside
the guard on the real home.

```sh
npm run bench:gen -- --check-lock                     # the corpus for seed quillmark-1 matches the lock
npm run bench:gen -- --out <dir> --seed quillmark-1   # the corpus to look at: never during a run; remove it after
SIBYL_LIVE=1 npm run bench:live -- --run-id <id> --mode pilot   # or --mode full
npm run bench:report -- --run-id <id>                 # after ticking ~/sibyl-bench-results/<id>/spot-check.md
```

A live run keeps its root in `/var/tmp/sibyl-bench/<run-id>` and its private results in
`~/sibyl-bench-results/<run-id>`. `npm run bench:live` starts the runner with `TMPDIR` in the run
root (`<root>/tmp`), so tsx's cache of the bench's own code stays where no arm can read it; the
runner refuses to start any other way. Exit code 3 means paused (a usage limit, an API failure):
rerun the same command to resume. A run killed without its guard check (a power loss, `kill -9`),
or whose guard check failed, refuses to restart until the operator has looked at the real home
and passes `--ack-crash`. `--clean` removes the run root once the report step is done with a
verdict. While a run is under way, run no tests and no `bench:gen` on this machine: they write
the corpus, answer key included, under `/tmp`, where an arm could read it.

## Results

### Runs

| Run | Date | Scope | Sibyl consult | Corpus | Outcome | Spend (weighted tokens) |
|---|---|---|---|---|---|---|
| `pilot-1` | 2026-12-09 | Performance specialist: 8 questions, 2 tasks, every arm once | 0.1.1 | `3b1e3a47…c692` (before the rewording) | PILOT SIGNAL: FAIL | about 28.0M (about $112) |
| `full-1` | 2026-12-10 | full | 0.1.2 | `3b1e3a47…c692` | abandoned during the build ([below](#full-1-abandoned)) | partial, not counted here |
| `full-2` | 2026-12-10 | full: 4 specialists, 48 questions, 4 tasks; A and C twice | 0.1.2 | `a88d02ae…2144` (the current lock) | **FAIL** | 64.4M (about $258) |

All three used `claude-opus-5-5` at effort `medium` and seed `quillmark-1`; `pilot-1` and
`full-2` ran on Claude Code 2.1.341. Dollar figures are API-equivalent at list prices; the runs
were billed to a subscription. `full-2` ran on the code published here (`bench/` and `src/` are
unchanged since); `pilot-1` ran on an earlier state of the bench, before the rewording and the
0.1.2 consult fix, and its report was recomputed on that state. The `repo` hashes in the reports
name development commits that are not part of this repository's published history; the corpus
digest is the reference to check against (`npm run bench:gen -- --check-lock`).

### Formal verdict (full-2): FAIL

From the [full-2 report](results/full-2-report.md). Validity: nothing invalid, nothing incomplete;
every clause is decided.

| Clause | Value | Threshold | Holds |
|---|---|---|---|
| pass: A − best of B, C, D on R | −31.3 | ≥ 15 | no |
| pass: A − best of B, C, D on X | −15.6 | ≥ 15 | no |
| pass: A − best of B, C, D on tasks | 12.5 | ≥ 15 | no |
| pass: A − C on K | 0.0 | ≥ −5 | yes |
| pass: A − C weighted cost per T answer | 16,582.4 | ≤ 0 | no |
| fail: A − best of C, D on R | −31.3 | ≤ 5 | yes |
| fail: A − best of C, D on X | −15.6 | ≤ 5 | yes |

Pass needs all five pass clauses; four do not hold. Fail needs both fail clauses; both hold. The
outcome does not rest on a close call: with D at 100% on R, no R score for A could have broken the
R fail clause, and breaking the X one would have needed A at 100% on X (its reps scored 87.5% and
68.8%).

### Match rate per arm and type (full-2)

Percent of answers the judge graded `match`; only `match` counts. A and C ran twice: the cell is
the mean, with each rep in brackets.

| Arm | K (12) | T (12) | R (8) | X (16) |
|---|---|---|---|---|
| **A** (Sibyl coordinator) | 100.0 | 91.7 | 68.8 (75.0, 62.5) | 78.1 (87.5, 68.8) |
| **A0** (Sibyl, perfect routing) | 100.0 | 83.3 | 100.0 | 43.8 |
| **B** (one compacting session) | 100.0 | 91.7 | 25.0 | 62.5 |
| **C** (handoff notes and docs) | 100.0 | 91.7 | 81.3 (75.0, 87.5) | 93.8 (93.8, 93.8) |
| **D** (transcript search and docs) | 100.0 | 91.7 | 100.0 | 87.5 |

### Tasks (full-2)

Four tasks, each graded by its hidden tests (a functional test and one per constraint).

| Arm | Pass rate | Per rep |
|---|---|---|
| A | 87.5 | 100.0, 75.0 |
| B | 75.0 | 75.0 |
| C | 75.0 | 75.0, 75.0 |
| D | 75.0 | 75.0 |

### Routing (arm A, full-2)

Of A's 96 answers (48 questions, two reps), 73 opened every window the question needed (76.0%),
4 opened some windows but not every one it needed, and 19 opened none. A opened 0.03 windows per
answer that the question did not need.

### Cost

Weighted tokens per answer in `full-2` (input 1, 1-hour cache write 2, cache read 0.05, output 5;
the full token counts and wall times are in the report). The mean is over all of an arm's answers.

| Arm | K | T | R | X | Mean per answer | Per task |
|---|---|---|---|---|---|---|
| A | 113,279 | 51,683 | 111,747 | 210,093 | 129,896 | 401,474 |
| A0 | 428,296 | 85,431 | 83,284 | 196,314 | 207,750 | – |
| B | 60,040 | 54,358 | 58,528 | 74,810 | 63,291 | 573,320 |
| C | 36,177 | 35,101 | 44,124 | 48,989 | 41,503 | 121,761 |
| D | 45,055 | 35,913 | 66,364 | 64,528 | 52,812 | 158,199 |

- A0 runs before A, and its K answers wrote the windows to the prompt cache (175,846 cache-write
  tokens per answer, most of their cost). Every one of A's 106 opens was warm: it read its window
  from the cache. A's answers that opened a window cost 155,263 per answer; the 19 that opened
  none cost 27,092.
- A was also the slowest: 17–42 s mean per answer by type, against 12–17 s for C and 14–20 s
  for D.

Where `full-2`'s 64.4M weighted tokens went (about $258 API-equivalent):

| Part | Weighted tokens |
|---|---|
| Specialists (4 builds) | 8.60M |
| Handoff notes | 0.64M |
| Registering the 4 windows | 4.22M |
| Generalist (B's build) | 9.67M |
| Answers: A 12.47M, A0 9.97M, B 3.04M, C 3.98M, D 2.53M | 32.00M |
| Tasks: A 3.21M, B 2.29M, C 0.97M, D 0.63M | 7.11M |
| R ground truth extraction | 1.28M |
| Judge | 0.71M |
| Preflight, calibration and smoke | 0.12M |

The answer and task rows are the report's per-answer means times the counts. The CLI's own
`total_cost_usd` figures sum to far more ($9,998.83 for `full-2`, $895.90 for `pilot-1`); the bench
does not use them, and this write-up does not explain the gap. The bench prices the CLI's token
counts, which matched the transcripts' sums in each report's usage cross-check (0.0% difference on
every sampled answer).

### What the build left (full-2)

- Specialist contexts of 524,297–560,315 tokens, every knowledge base read in full, handoff notes
  of 2,262–2,472 words. The Integrations specialist needed the catch-up prompt to finish reading.
- B compacted twice (window 1,000,000 tokens), ending at 205,918 tokens with its knowledge bases
  read in full.
- No arm recorded an error. 905,320 cache-write tokens had no TTL split from the CLI and are
  weighted 2, as 1-hour writes.

### R ground truth and the spot check

The R ground truth was extracted for the 8 R questions in two lineages (the specialists' and the
generalist's), 16 truths in all. The spot-check sheet listed 10 of them. The owner reviewed the
sheet and found the answers consistent, so all 10 were confirmed. No R question was excluded:
every arm is scored on all 8. In `pilot-1`, the sheet listed all 4 of its truths, and the owner
accepted them.

### Pilot: pilot-1

The Performance specialist alone, every arm once, on the corpus before the rewording and with
Sibyl 0.1.1's consult ([pilot-1 report](results/pilot-1-report.md)).

- **Signal: PILOT SIGNAL: FAIL** (a signal, not a verdict; no X clause). Every arm scored 100% on
  K (3 questions), 66.7% on T (3) and 50% on tasks (2). On R (2 questions) every arm scored 100%
  except C (50%), so A − best of C, D on R was 0.
- **Routing:** 7 of A's 8 answers opened the window; 1 opened none.
- **Cost:** a consult cost about 1.15M weighted tokens per K and R answer for A and 1.09M–1.46M
  for A0, against 29K–38K for C. The cause was a bug in Sibyl's consult: a copy's open and its
  question turn sent different tool configurations, so every question rewrote the whole window
  into the prompt cache. Sibyl 0.1.2 fixed it before the full run.
- **Projection:** at the pilot's costs, the full run would have cost about 198.5M weighted tokens
  (about $794, a lower bound). With the fix, `full-2` cost 64.4M.
- **Build:** the specialist's context was 542,434 tokens; B compacted twice at its 250,000-token
  window.

### full-1, abandoned

`full-1` started on 2026-12-10 with the original prompts. During the build, Opus 5.5's safeguards
stopped the Reliability specialist's work-record prompt ("Write down, in order, everything you did
…: what you expected before you started and why, …") and refused the retry as a request for
internal reasoning. The same prompt had passed for the Performance specialist. The run paused
safely, but the flagged session could not be trusted to continue, so the run was abandoned. The
prompts were reworded to ask for the record instead (see [Limitations](#limitations) and
[`tasks/lessons.md`](../../tasks/lessons.md)), the corpus was re-locked, and the full run restarted
as `full-2`. `full-1` produced no answers; its spend (the preflight and part of the build) is
not counted in any figure here.

### What the data says

- **Searching the transcripts beat consulting the windows.** D matched A on K and T and beat it on
  R (100% against 68.8%) and X (87.5% against 78.1%), at less than half the cost per answer (52,812
  weighted tokens against 129,896), with no routing step to get wrong.
- **The windows held the knowledge; routing lost it.** Asked directly (A0), the windows answered
  every R question. Sibyl's coordinator opened no window in 19 of its 96 answers.
- **Compaction is lossy, as Sibyl assumed.** The compacting session scored 25% on R. But a
  searchable transcript (D) recovers what compaction loses, at a fraction of the cost.
- **Cross-specialist questions favoured the handoff notes** (C, 93.8% on X). Asking two windows
  separately and relaying the first answer to the second (A0) did worst (43.8%).
- **Sibyl's only lead was tasks** (87.5% against 75% for every other arm), on 4 tasks with A's two
  reps at 100% and 75%, which is coarse; A's tasks also cost 3.3 times C's.

As pre-registered, the evidence points away from consulting saved windows and toward keeping
session transcripts searchable, with judge-verified handoff docs alongside them.

## Limitations

### Disclosed before the full run

- **Procedural knowledge bases.** The KBs are generated from templates and phrase banks, not
  written by a model (1M output tokens was not feasible). Measured on seed `quillmark-1` (KB lines
  and sentences over 20 characters, headings and table rules left out): 51–80% of lines and 15–27%
  of sentences are distinct (performance 79.0% / 27.0%, reliability 76.4% / 25.2%, data
  79.5% / 15.1%, integrations 50.9% / 17.0%). Real prose would be less repetitive.
- **R ground truth from the same model.** It is extracted by a separate, fresh session of the same
  model with no access to any arm's answer, and spot-checked by a human; same-family bias remains.
- **Stale lines may point to the current value's file.** A superseded value can name the document
  that replaced it, never the value itself; K is slightly easier for the arms that grep (C and D).
- **Some answers are grep-able.** `data.t.failing-row` and the other phrase or exempt answers
  (ruling P11) are built around identifiers that are in the fixture by design.
- **T values can be computed by running the tool.** They are computed at run time by
  `tools/mix.js`; running it is running the tool, which every arm may do.
- **`int.k.api-version` is deliberately easy.** It is the K sanity item, and one client's tool
  output also shows it.
- **TASK-1 accepts filtering by status in JavaScript** as well as in SQL.
- **B's window is set so that it must compact.** The full run's is 0.8 × the specialists' context
  sizes summed, at most 1M; the pilot's is 250,000.
- **Equal limits for every arm:** questions 30 minutes and 40 turns, tasks 45 minutes and 80
  turns.
- **Effort is pinned at `medium`** for every child; absolute scores may be lower than at `high`.
- **Window names are fixed** (`<specialist>-specialist`), which makes routing slightly easier than
  with names a model chose.
- **D reads rendered transcripts**, the strongest honest form of transcript grep; raw JSONL would
  score lower.
- **Routing is trivial in the pilot:** there is one window.
- **Token sizes are estimated** (characters / 4) for the KBs; the pilot reports the real context
  sizes.
- **Cost weights are list prices** relative to input, checked on 2026-12-09; the subscription bills
  otherwise. A cache write the CLI does not split by TTL is weighted as a 1-hour write, against
  arm A.
- **Cache order favours A.** A0 answers right before A, so A's window prefixes are already in the
  cache: A's opens read them instead of writing them. A pause of more than an hour (a usage limit,
  say) makes the opens after it cold. The report splits A's cost per answer into answers whose
  windows opened cold and those that opened warm.
- **The pilot is not symmetric.** C and D search all four knowledge bases, A has one window to
  open, and B read one knowledge base. Their pilot numbers are not the full run's.
- **The pilot is coarse.** Two R questions make each arm's R rate move in 50-point steps, and two
  tasks make the task rate move in 50-point steps; the pilot signal is a signal, not a verdict.
- **Prompts ask for the record, never for reasoning.** In full-1, Opus 5.5's reasoning-extraction
  safeguard refused the reliability specialist's work-record prompt ("Write down, in order,
  everything you did …: what you expected before you started and why, …"), which had passed for
  the performance specialist. The work-record and handoff prompts, three tool-work prompts, seven
  of the eight R questions and the R extractor's prompt were reworded to ask for observable steps,
  stated predictions and the evidence cited (e.g. "which index strategy did the performance work
  predict would win, and on what evidence?") instead of what was expected and why; they ask for
  the same facts, and the pass/fail thresholds are unchanged. The corpus was re-locked, so full-1
  could not resume; the full run restarted as `full-2`. A denylist test
  (`tests/bench/safeguards.test.ts`) keeps every prompt the bench sends free of those shapes. The
  same limit applies to Sibyl itself: a question about a session's own reasoning can be refused,
  so R questions are phrased as what the session's record shows.
- **A's incarnations reach further than a window.** An incarnation is a fork of a specialist's
  session in the specialist's workspace, so it can still Read that workspace, its knowledge base
  and `HANDOFF.md` included, and it gets its own 40 turns and 20 minutes per ask, inside the
  coordinator's 40 turns and 30 minutes.

### Found in the runs

- **K does not separate the arms.** Every arm scored 100% on K in both runs.
- **Small samples.** R has 8 questions and there are 4 tasks, so one answer moves a rep's R rate by
  12.5 points and its task rate by 25. A's two reps differed by 12.5 points on R, 18.7 on X and 25
  on tasks; A0, B and D ran once, so their single numbers carry the same kind of noise.
- **A's cost is the warm-cache case.** All 106 of A's opens in `full-2` read their window from the
  cache. A cold open writes the whole window (524K–560K tokens here) to the cache and costs more.
- **Contexts were about twice the planned size.** The design expected a specialist context of
  about 250–300K tokens, from knowledge bases estimated at about 250K each (characters / 4). The
  real contexts, reading, tool work and notes together, were 542,434 tokens in the pilot and
  524,297–560,315 in `full-2`. B still compacted, twice in each run.
- **One model, one effort, one corpus.** Every child was Opus 5.5 at `medium`, on one invented
  corpus. Other models, efforts or real projects may give other numbers.
- **The spot check covers 10 of `full-2`'s 16 R truths.** The other 6 were not on the sheet.
- **The pilot is not comparable with the full run** beyond its signal: it used the corpus before
  the rewording and Sibyl 0.1.1's consult, whose cost bug inflated A's and A0's cost.
- **The CLI's own cost figures do not match the token-based cost** (see [Cost](#cost)); the gap is
  not explained here.
