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
