# Sibyl Bench 1: design

**Status:** design approved 2026-12-09; the bench was built and run. **Result: FAIL** under the
pre-registered rule (full run `full-2`, 2026-12-10). The results are in [bench-1.md](bench-1.md).

The bench harness is in [`bench/`](../../bench/). This document is the design it implements, with
the changes ruled while planning it, each with its reason. Changes made after this design (for
example, the rewording of the prompts after a safeguard refusal) are disclosed in
[bench-1.md](bench-1.md#limitations).

## 1. The question

Sibyl's mechanics are measured: hook latency, isolation of the copies, cold-open time, the answer
judge (see the spike docs). Its **value** is not. Nothing yet shows that consulting a saved,
uncompacted context window beats the obvious alternatives:

- one long session that compacts when it fills up;
- a fresh agent with good handoff notes and the source documents;
- a fresh agent that can search the earlier sessions' transcripts.

Consulting a large window is not free either: a cold open writes the whole window to the prompt
cache, and every question after that reads it back (in the Phase 1 spike, a 301K-token window
wrote about 282K tokens on open and read about 288K on the next question). Bench 1 tests whether
the benefit is worth that cost. It is a
pre-registered comparison: the pass and fail rules below were fixed before any run.

## 2. Scenario: the Quillmark order service

Everything is invented, so no answer can come from a model's training data. A seeded generator
(`seed "quillmark-1"`) builds one world. Three things derive from it and cannot disagree: a small
fixture repo, four knowledge bases, and a registry of planted facts from which the questions,
tasks and hidden tests are built. No real company, product or person is named, and nothing in the
corpus trips Sibyl's secret scan. The corpus is not committed; it is reproducible from the seed,
and a lock file pins its digest.

### Specialists

Four specialist sessions each study their own knowledge base (about 250K tokens each, about 1M in
total: more than one context window) and then do hands-on work in the fixture repo. Some facts
exist **only in the output of that tool work**.

| Specialist | Knowledge base (about 250K tokens) | Hands-on work | Facts only in tool output (T) |
|---|---|---|---|
| Performance | 12 design notes, an 8-part query-plan guide, 30 tuning ADRs | benchmark three index strategies with `bench/query.sh` | each strategy's p95; the partial index's edge-case failure; the winner |
| Reliability | 40 incident postmortems | hunt a flaky test with `scripts/flaky-hunt.sh` | how many of 40 runs fail; the lease-renewal count at which a token is reused; the shard |
| Data | a data dictionary (24 tables) and the migration history 0001–0041 | run migrations with `scripts/migrate.sh` | the row that breaks migration 0042; the error code; the row's status; rows rewritten |
| Integrations | the API reference and changelog (v3.0–v3.11) of an invented vendor API, "Ferrolink" | evaluate two vendored clients with `scripts/client-eval.sh` | which client truncates a field, and at what length; the API versions each negotiates |

The fixture is a dependency-free TypeScript service: an in-memory query engine, orders,
fulfilment with leases, two vendored API clients over a fake transport, 42 migrations and about
5,000 seed orders. Its tools only print; they never write.

### Planted facts

- **39 facts.** Knowledge-base facts (K) each have at least 2 distractors: a superseded ADR or
  postmortem action, an earlier changelog version, or a near-duplicate subject with a close value.
  A K fact's keyword appears in at least 3 files; its value appears only in its home file. So
  answering needs reading, not one grep.
- **Tool facts (T)** are computed at run time by the fixture's tools from a seeded salt. They are
  never literals in any file an arm can see; a whole-corpus test greps for every one.
- **16 bridges** pair facts from two specialists for the cross-domain questions.

### Specialist sessions

Each specialist runs a fixed script of 25 prompts: an opener, 14 reading prompts that together
cover every knowledge-base file once, 7 tool-work prompts, a prompt to record what it did and why,
a list of superseded values, and handoff notes (`HANDOFF.md`, at most 3,000 words). If the
transcript shows unread files after the reading prompts, one fixed catch-up prompt is sent and
logged.

## 3. Arms

| Arm | Who answers | What it can reach |
|---|---|---|
| **A** (Sibyl) | a coordinator in a fresh copy of the fixture | Sibyl's tools, with the 4 specialist sessions registered as windows. No knowledge bases or handoff notes on disk. It may open windows without asking (the user agreed in advance) and must release them. |
| **A0** (oracle routing) | the harness, through Sibyl's broker | the right specialist's window, opened directly. For a cross-domain question it asks the first window, then the second with the first answer prepended. It is the upper bound on A's routing. |
| **B** (one generalist) | forks of one session that ran all 4 scripts in order, without the handoff prompt | everything that session still holds after compacting, plus all 4 knowledge bases in its workspace. Its compaction window is set so it **must** compact. |
| **C** (handoff notes) | a fresh agent | the specialists' handoff notes and all 4 knowledge bases; it may re-run the repo's tools |
| **D** (transcript search) | a fresh agent | the specialists' transcripts, rendered as text, and all 4 knowledge bases; no handoff notes; it may re-run the repo's tools |

Held equal across arms:

- the model (`claude-opus-5-5`) and effort (`--effort medium`) for every child;
- the tools: `Read`, `Grep`, `Glob` and a sandboxed `Bash`; tasks add `Edit` and `Write`;
- the per-answer limits: the same time limit and turn cap;
- independence: every question and task is answered in a fresh session or fork that sees no other
  question.

## 4. Questions and tasks

**48 questions.** Per specialist: 3 K, 3 T and 2 R (32 in all), plus 16 X.

| Type | Where the answer lives | Example shape |
|---|---|---|
| **K** | the knowledge base, among distractors | a pool size, a timeout, a renamed column |
| **T** | only in the output of the specialist's tool work | which index strategy won, and its p95 |
| **R** | the specialist's reasoning and dead ends | "What was the first hypothesis for why the retry test fails intermittently, and was it right?" |
| **X** | two specialists' facts, plus a computed conclusion | "Does the worst-case retry backoff fit within the request budget?" |

**4 coordinator tasks.** Each is a code change constrained by two specialists' knowledge, graded
by hidden tests: one functional test, plus one test per constraining specialist.

| Task | Specialists | The change |
|---|---|---|
| TASK-1 | Performance, Data | add an orders-by-customer lookup (the right index; batching; the renamed soft-delete column) |
| TASK-2 | Performance, Integrations | add a shipping-quote call on the order-read path (timeout within the budget; the non-truncating client; the rate limit) |
| TASK-3 | Reliability, Data | make fulfilment retry and record every attempt (the retry budget and backoff; the attempts table's columns) |
| TASK-4 | Data, Integrations | fix migration 0042 so it applies to every row without losing data (keep the legacy value; send only codes the vendor accepts) |

The task prompts name no fact value. A reference solution passes all three hidden tests, and each
specialist's naive solution fails exactly that specialist's test, which proves every constraint is
real and needs that specialist's knowledge.

## 5. Ground truth and scoring

- **K, T and X** expected answers come from the fact registry. T values come from the same
  function the fixture's tools use.
- **R** ground truth is extracted **per lineage**: from the specialist's transcript for A, A0, C
  and D, and from the generalist's own transcript segment for B, so B is graded against its own
  reasoning. A separate fresh session (same model, no tools, no access to any arm's answers)
  writes each expected answer with 1–3 verbatim quotes, which are checked mechanically. A human
  spot-checks 10 items.
- **Judge:** the S3 judge (`docs/spikes/phase2-s3-judge.md`), one call per question and expected
  answer, holding every arm's candidates, shuffled, with opaque ids. Only `match` counts. An
  answer that hit a limit or errored is a miss. A judge failure leaves the item ungraded, and an
  ungraded item makes the run incomplete. A calibration gate of 6 hand-labelled items must agree
  before any judging.
- **Cost:** tokens from the CLI's JSON usage for every call tagged to an answer, A's incarnations
  included, combined with relative price weights (Claude Opus 5.5 list prices, checked on
  2026-12-09 at platform.claude.com/docs/en/about-claude/pricing: input 1, 5-minute cache write
  1.25, 1-hour cache write 2.0, cache read 0.05, output 5; a cache write the CLI does not split by
  TTL is weighted 2.0). Wall time per answer; A's cost is also split into answers whose windows
  opened cold and warm.
- **Build cost:** the tokens spent before any question is asked, reported separately: the
  specialist sessions, the handoff notes, registering the windows and the generalist session,
  plus R extraction and judging. Per-answer cost alone would hide what each arm needed built.
- **Routing (A):** a question counts as routed correctly when every specialist it needs was opened.
- **Repeats:** in the full run, A and C run twice, and their rates are the mean of the two.

## 6. Pass and fail, fixed in advance

`r(arm, type)` is the match rate in points (0–100), `task(arm)` the task pass rate, and
`cost(arm, T)` the mean weighted cost per T answer.

```
best3(t)  = max(r(B,t), r(C,t), r(D,t))      bestTask = max(task(B), task(C), task(D))

PASS   ⇔ r(A,R) − best3(R) ≥ 15  ∧  r(A,X) − best3(X) ≥ 15  ∧  task(A) − bestTask ≥ 15
          ∧  r(A,K) ≥ r(C,K) − 5  ∧  cost(A,T) ≤ cost(C,T)
FAIL   ⇔ r(A,R) − max(r(C,R), r(D,R)) ≤ 5  ∧  r(A,X) − max(r(C,X), r(D,X)) ≤ 5
NARROW ⇔ neither
```

In words: **pass** means Sibyl beats the best alternative by at least 15 points on reasoning,
cross-domain questions and tasks, stays within 5 points of handoff notes on document facts, and
costs no more than handoff notes per tool-output answer. **Fail** means it is within 5 points of
handoff notes or transcript search on reasoning and cross-domain questions.

| Outcome | What follows |
|---|---|
| Pass | resume building Sibyl (Phase 2 onward) |
| Narrow | narrow Sibyl to the question types where it wins |
| Fail | pivot to the cheaper alternative that matched it: judge-verified docs or transcript search |

The verdict is computed mechanically, and two labels come before it:

- **INVALID** when B never compacted, when a specialist's knowledge-base coverage is incomplete
  after the catch-up, or when the human rejects R spot checks;
- **INCOMPLETE** when any answer, task record or grade is missing.

## 7. Pilot first

The pilot runs the **Performance specialist only**: its 8 questions and the 2 tasks it constrains
(TASK-1 and TASK-2), across all arms. B's compaction window is 250,000 tokens, which keeps the full
run's ratio of content to window at about 1. Tasks count the functional test and the Performance
test only, X terms are dropped, and the label reads `PILOT SIGNAL: …`.

Before any arm answers, the pilot checks: judge calibration 6/6; Performance coverage complete and
a context of about 250–300K tokens; at least one compaction in B; that Sibyl's tools load in the
coordinator under `--restricted --strict-mcp-config`; that the fixture's tools run inside the
sandbox; and the CLI's reported usage against the transcript's sums. After it: 0 ungraded items
and `GUARD PASS`. The pilot then reports its numbers and the projected cost of the full run, and
the owner decides whether to run the full bench.

## 8. Safety

- **Live harness.** Every live step runs with a throwaway `HOME` and `CLAUDE_CONFIG_DIR`, inside
  the guard on the real home (the lesson of the 2026-12-09 incident, S1 C18). The credentials file
  is copied in as a file, never read, deleted at every process exit and copied again at the next
  start.
- **Isolation between arms.** Each role's deny list covers the answer key (the fact registry, the
  questions, the hidden tests), every other arm's workspace, the results, the Sibyl repo, and the
  real home's credential paths. Only real-home paths that exist are listed, because a sandbox
  mount point for a missing path could create an empty file in the real home (the incident class).
- **Grading model-written code.** Hidden tests run under `bwrap`: read-only root, the home and
  temp dirs hidden, only the workspace writable, no network, 120 s per test file. Grading refuses
  to run without `bwrap`.
- **Billing.** Subscription only: never `--bare`, never an API key, never the env-scrub variable.
- **Long runs.** A usage-limit error pauses the run without recording the answer, and the same
  command resumes it. Repeated failures or a zero-usage result trip a circuit breaker.
- **Private results.** Results go to a private directory outside the repo. The write-up quotes
  invented content only.

## 9. Design changes ruled while planning

| Change | Reason | Cost if wrong |
|---|---|---|
| The knowledge bases are **generated from seeded templates and phrase banks**, not written as prose by a model | about 1M output tokens of model prose is not feasible; semi-structured documents (API references, ADRs, postmortems, data dictionaries) template well, and the corpus becomes reproducible from the seed | the prose reads less naturally than real documents |
| R ground truth is **extracted by a separate fresh session** (same model, no access to any answer), with a human spot check of 10 items | the design asked for a separate model; a separate invocation with no view of the answers keeps it independent of the arms | same-family bias in the ground truth, which the write-up discloses |
| R truth is extracted **per lineage** (B against its own transcript) | B ran the same scripts but reasoned on its own; grading it against the specialists' reasoning would penalize valid answers | two extractions per specialist instead of one |
| **Equal per-answer limits** for every arm: the same time limit and the same turn cap | a coordinator that must open windows should not get more time than the baselines | slow answers become misses, the same for every arm |
| The generalist's compaction window is **set so it must compact**: 250,000 in the pilot; in the full run, 1M or 80% of the specialists' combined context, whichever is smaller. B is invalid if its transcript has no compaction | the CLI's default window is unreliable (S2), and an uncompacted B would not test compaction at all | B's window is smaller than the model's maximum (disclosed) |
| A **persistent run root** outside the home (`/var/tmp/sibyl-bench/<runId>`), results in a private 0700 directory created before the guard starts, and the **credentials copy deleted at every process exit** and copied again at each start | a run that spans usage windows needs stable paths across processes; no credential copy may linger between processes | a process killed outright (SIGKILL) cannot run its exit cleanup, so its copy (0600, in a 0700 dir) stays until the next start or `--clean` |
| `--effort medium` for every child | the same effort everywhere keeps the comparison fair and cheaper; it is what children got by default in S2 | absolute scores may be lower than at a higher effort |
| Arm D reads **rendered text** transcripts, not raw JSONL | the strongest honest form of "search the transcripts" | none: it only makes the baseline harder to beat |
| Pilot tasks count only the functional and Performance tests | no arm can know the other specialist's constraint in a one-specialist pilot | the pilot's task signal is partial |
| The cost weights are list prices, verified: input 1, 5-minute cache write 1.25, 1-hour cache write 2.0, cache read 0.05, output 5 (platform.claude.com/docs/en/about-claude/pricing, checked 2026-12-09); a cache write the CLI does not split by TTL is weighted 2.0 | they are relative price ratios from the published pricing; the dearer reading of an unsplit write counts against arm A, the arm that writes the most cache | the subscription bills otherwise; the cost clause is about list prices |
| The guard on long runs: creating or removing a real-home entry always fails; a changed directory becomes a note; a changed file fails unless allowlisted | multi-hour runs see normal activity in directories such as caches; new or changed dotfiles are the incident class | a write deep inside an existing directory is not caught (it never was) |

## 10. Known limits

- The world is invented. Real projects are messier, and the results may not transfer.
- The judge and the R extractor are the same model family as the arms.
- Windows get fixed names (`<specialist>-specialist`), which makes routing slightly easier than
  with names a model chose.
- A few tool facts are identifiers that a determined agent might find by grep; they are exempted
  by name in the no-literal test, and the write-up lists them.

## Results

Reported in [bench-1.md](bench-1.md#results): the verdict, rates per arm and question type,
routing, costs, the pilot and the abandoned first full run. The full run's formal verdict is
**FAIL**.
