# Lessons

## 2026-12-09 — A spike child wrote empty dotfiles into the real home and broke login shells

**What happened.** During the Phase 2 S1 spike, a child `claude -p` ran with
`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` against the real `$HOME`. That variable
forces Claude Code's bubblewrap sandbox around subprocesses, and the sandbox
creates zero-byte mount-point files for the dotfiles it masks when they do not
exist. An empty `~/.bash_profile` appeared; bash login shells then skipped
`~/.profile`/`~/.bashrc`, `~/.local/bin` fell off PATH, and every Claude
session broke after a WSL restart. The spike noticed the placeholders in its
cwd and cleaned those, but never looked at `$HOME`.

**Rules.**
- Never run a test, spike or probe child against the real home. Every child
  gets a throwaway `HOME` and `CLAUDE_CONFIG_DIR` (only `.credentials.json`
  copied in, never read or printed) and a short `TMPDIR`.
- Every harness snapshots the real `$HOME` top level and the repo working
  trees before the run, diffs after, and fails loudly on any change.
- Cleanup runs from an exit trap (exit, INT, TERM, HUP) so a crash or kill
  leaves nothing behind.
- When a spike finds a side effect in one place (the cwd), check every place
  the same mechanism can reach (`$HOME`, config dirs) before moving on.
- Never set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` for any child; strip it.

## 2026-12-09 — A RED refusal test ran the live entry point for real

**What happened.** A new test spawned `bench/run-live.ts` as a script, opted in with the real
default layout, to prove it refuses a wrong `TMPDIR`. Run RED (before the refusal existed), the
entry point went on: it made `~/sibyl-bench-results/<id>` and `/var/tmp/sibyl-bench/<id>` (with a
corpus copy), copied the credentials file into the run's live home, and ran the preflight against
a stub `claude` until it failed. The live harness held (stub only, copy deleted, GUARD PASS) and
both dirs were removed at once, but the test was one missing line away from real damage.

**Rules.**
- A test that proves a refusal on a live entry point with the real layout runs it sealed: bwrap
  with the real home read-only and `/tmp` and `/var/tmp` private, so a regression (or the RED run)
  can write nothing real.
- Before running any RED test, ask what the code does when the check under test is missing.

## 2026-12-10 — A benchmark prompt was refused as "reasoning extraction"

**What happened.** In the full Sibyl Bench 1 run, a specialist script prompt asked the
model to "write down … what you expected before you started and why … what you rejected
and why". Opus 5.5's safeguards stopped the reply, then refused the retry with
`[reasoning_extraction]` ("It looked like a request for Claude's internal reasoning …
Start a new session, or later messages can be flagged too"). The identical prompt had
passed for another specialist: the classifier is probabilistic. The run paused safely, but
the flagged session could no longer be trusted, so the run restarted under a new id.

**Rules.**
- Never phrase a prompt as a request for the model's thinking, internal reasoning,
  "what you expected and why", a context dump, or a reproduced transcript. Ask for the
  record instead: commands run, results, predictions as stated, evidence, decisions.
- This applies to Sibyl itself: questions to a saved window about "why it did X" should
  ask what the session's record shows, not what the model was thinking.
- Keep a denylist test over every prompt source (tests/bench/safeguards.test.ts) — and
  remember that passing it does not prove a live prompt will get through.
