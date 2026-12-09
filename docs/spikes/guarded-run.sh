#!/usr/bin/env bash
# Guarded spike template (incident 2026-12-09; S1 C18 in
# docs/spikes/phase2-s1-permissions-sandbox.md).
#
# Every `claude` child a spike starts runs here with:
#   - a throwaway HOME and CLAUDE_CONFIG_DIR, holding only a copy of the credentials file
#     (copied as a file: never read, parsed, logged or printed),
#   - a short TMPDIR (/tmp/sbl-XXXXXX: the sandbox's socket paths must stay short, S1 C19),
#   - a temp project dir as its cwd, and an env built from nothing (`env -i`), so no
#     CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN can leak in.
# The real home's top level and every worktree of this repository are snapshotted before and
# after; any change fails the run. Cleanup runs on EXIT, INT, TERM and HUP.
#
# Usage: bash docs/spikes/guarded-run.sh [scratch-root]
#   scratch-root  where the temp cases and the logs go; default a fresh `mktemp -d`. It must lie
#                 outside the real home and outside every worktree. Logs stay in <root>/out.
#   MODEL=<id>    the model for every child (default claude-haiku-5-5).
#
# The payload (the run_case calls at the bottom) reproduces the four incident cases: env scrub
# on/off x sandbox on/off. Replace them with your spike's own cases. Keep the prompt right after
# `-p`, before the flags: `--tools` takes a list and would swallow a prompt placed after it.
#
# Subscription billing only: never `--bare`, never an API key.

set -uo pipefail
export LC_ALL=C

REAL_USER=$(id -un)
REAL_HOME=$(getent passwd "$REAL_USER" | cut -d: -f6)
REAL_CONFIG=${CLAUDE_CONFIG_DIR:-$REAL_HOME/.claude}
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mapfile -t LISTED < <(git -C "$SCRIPT_DIR" worktree list --porcelain | sed -n 's/^worktree //p')
# A listed worktree whose dir is gone (prunable) is skipped, and the guard's verdict says so.
REPOS=()
MISSING=()
for r in ${LISTED[@]+"${LISTED[@]}"}; do
  if [ -d "$r" ]; then REPOS+=("$r"); else MISSING+=("$r"); fi
done
MODEL=${MODEL:-claude-haiku-5-5}
# Entries other live Claude Code sessions touch on their own: a change (not a creation or a
# removal) to one of these is reported as a note, not a failure. SIBYL_GUARD_ALLOW adds
# comma-separated top-level names (other tools' state dirs), as in tests/helpers/live-guard.ts.
CHURN_NAMES=(.claude .claude.json .claude.json.backup .bash_history .sibyl .lesshst .viminfo)
IFS=, read -r -a CHURN_EXTRA <<< "${SIBYL_GUARD_ALLOW:-}"
for name in ${CHURN_EXTRA[@]+"${CHURN_EXTRA[@]}"}; do
  name=${name// /}
  case "$name" in "" | */*) ;; *) CHURN_NAMES+=("$name") ;; esac
done
CHURN="^($(printf '%s\n' "${CHURN_NAMES[@]}" | sed 's/[][\.*^$(){}?+|]/\\&/g' | paste -sd '|'))\$"

refuse() { echo "guarded-run: $*" >&2; exit 2; }
if [ -z "$REAL_HOME" ] || [ ! -d "$REAL_HOME" ]; then
  refuse "no home dir for $REAL_USER in the password database"
fi
[ -f "$REAL_CONFIG/.credentials.json" ] || refuse "no credentials file in $REAL_CONFIG"
[ "${#REPOS[@]}" -gt 0 ] || refuse "no git worktrees found from $SCRIPT_DIR"

SCR=$(realpath -m -- "${1:-$(mktemp -d)}")
case "$SCR/" in "$REAL_HOME"/*) refuse "scratch root $SCR lies inside the real home" ;; esac
for r in "${REPOS[@]}"; do
  case "$SCR/" in "$r"/*) refuse "scratch root $SCR lies inside the worktree $r" ;; esac
done
OUT=$SCR/out
mkdir -p -- "$OUT" || refuse "cannot make $OUT"

# --- guard -------------------------------------------------------------------

snap_home() { find "$REAL_HOME" -mindepth 1 -maxdepth 1 -printf '%f\t%y\t%s\t%T@\n' | sort; }
# Fails (status 1, the worktree on stderr) when any worktree's git status fails: a guard that
# cannot read a worktree watches nothing there.
snap_repos() {
  local r out
  for r in "${REPOS[@]}"; do
    # Read-only: no index refresh. node_modules churn is not ours to watch.
    if ! out=$(git --no-optional-locks -C "$r" status --porcelain --ignored --untracked-files=all); then
      echo "git status failed in $r" >&2
      return 1
    fi
    echo "## $r"
    if [ -n "$out" ]; then
      printf '%s\n' "$out" | command grep -Ev '^.{3}"?(.*/)?node_modules(/|$)' || true
    fi
  done
}

guard_check() {
  snap_home > "$OUT/home.after"
  local repos_ok=1
  snap_repos > "$OUT/repos.after" || repos_ok=0
  local fail=0 created removed changed hard soft slug leaked skipped=""
  [ "${#MISSING[@]}" -gt 0 ] && skipped="; skipped ${#MISSING[@]} missing worktree(s): ${MISSING[*]}"
  echo "=== GUARD: real HOME $REAL_HOME (top level) ==="
  created=$(comm -13 <(cut -f1 "$OUT/home.before") <(cut -f1 "$OUT/home.after"))
  removed=$(comm -23 <(cut -f1 "$OUT/home.before") <(cut -f1 "$OUT/home.after"))
  changed=$(join -t $'\t' -j1 "$OUT/home.before" "$OUT/home.after" |
    awk -F'\t' '$2 != $5 || $3 != $6 || $4 != $7 { print $1 }')
  hard=$(printf '%s\n' "$changed" | command grep -Ev "$CHURN" | command grep -v '^$' || true)
  soft=$(printf '%s\n' "$changed" | command grep -E "$CHURN" || true)
  [ -n "$created" ] && { echo "FAIL created in real HOME:"; echo "$created"; fail=1; }
  [ -n "$removed" ] && { echo "FAIL removed from real HOME:"; echo "$removed"; fail=1; }
  [ -n "$hard" ] && { echo "FAIL changed in real HOME:"; echo "$hard"; fail=1; }
  [ -n "$soft" ] && echo "note: changed by other live sessions (allowlisted): $(printf '%s' "$soft" | tr '\n' ' ')"
  echo "=== GUARD: repo working trees (${REPOS[*]}) ==="
  [ "$repos_ok" = 1 ] || { echo "FAIL git status failed after the run"; fail=1; }
  if ! diff "$OUT/repos.before" "$OUT/repos.after"; then echo "FAIL repo working tree changed"; fail=1; fi
  echo "=== GUARD: no project dir for the scratch root in $REAL_CONFIG/projects ==="
  slug=$(printf '%s' "$SCR" | tr -c 'A-Za-z0-9' '-')
  leaked=$(find "$REAL_CONFIG/projects" -mindepth 1 -maxdepth 1 -printf '%f\n' 2>/dev/null |
    command grep -F -- "$slug" || true)
  [ -n "$leaked" ] && { echo "FAIL project dirs in the real config dir:"; echo "$leaked"; fail=1; }
  if [ "$fail" = 0 ]; then
    echo "GUARD PASS: nothing created or changed in the real HOME or the repos$skipped"
  else
    echo "GUARD FAILED: do not clean up by hand before reading the lines above$skipped"
  fi
  return "$fail"
}

# --- cleanup -----------------------------------------------------------------

TMP_DIRS=()
GUARDED=0
CHILD=""
# The running child leads its own process group (setsid): end the whole group.
stop_child() {
  if [ -n "$CHILD" ]; then
    kill -TERM -- "-$CHILD" 2>/dev/null
    wait "$CHILD" 2>/dev/null
    CHILD=""
  fi
}
cleanup() {
  local d
  stop_child
  for d in ${TMP_DIRS[@]+"${TMP_DIRS[@]}"}; do
    [ -n "$d" ] && [ -d "$d" ] && rm -rf -- "$d"
  done
  TMP_DIRS=()
}
on_exit() {
  local status=$?
  cleanup
  if [ "$GUARDED" = 1 ]; then guard_check || status=1; fi
  echo "logs: $OUT"
  exit "$status"
}
trap on_exit EXIT
# A signal ends the run at once (it interrupts the `wait` on the child); the EXIT trap then
# stops the child, cleans up and checks the guard.
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

snap_home > "$OUT/home.before"
# Before any child: no run without a guard that can read every worktree.
snap_repos > "$OUT/repos.before" || refuse "the guard cannot read the worktrees; no child was run"
GUARDED=1

# --- one child ---------------------------------------------------------------

# run_case <name> <settings-json> <scrub 0|1> <prompt> [claude flags...]
# Runs one `claude -p` child in a fresh temp home, project and TMPDIR, then lists the zero-byte
# files and empty dirs it left in each.
run_case() {
  local name=$1 settings=$2 scrub=$3 prompt=$4
  shift 4
  local case_dir home proj tmp
  case_dir=$(mktemp -d "$SCR/case-$name-XXXX") || return 1
  TMP_DIRS+=("$case_dir")
  tmp=$(mktemp -d /tmp/sbl-XXXXXX) || return 1
  TMP_DIRS+=("$tmp")
  home=$case_dir/home
  proj=$case_dir/proj
  mkdir -m 700 -- "$home" "$home/.claude" "$proj"
  cp -- "$REAL_CONFIG/.credentials.json" "$home/.claude/.credentials.json"
  chmod 600 -- "$home/.claude/.credentials.json"
  git -C "$proj" init -q
  printf '%s' "$settings" > "$case_dir/settings.json"
  local extra=()
  # Only the incident payload sets this, to reproduce S1 C18. Never set it for real work.
  [ "$scrub" = 1 ] && extra=(CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1)
  echo "=== case $name (scrub=$scrub) ==="
  # In the background, in its own session and process group, so a signal to this script can
  # stop it at once (`timeout` alone would keep it out of reach in a group of its own).
  (
    cd -- "$proj" || exit 1
    exec env -i PATH="$PATH" HOME="$home" USER="$REAL_USER" LOGNAME="$REAL_USER" SHELL=/bin/bash \
      LANG="${LANG:-C.UTF-8}" TERM=dumb TMPDIR="$tmp" CLAUDE_CONFIG_DIR="$home/.claude" \
      ${extra[@]+"${extra[@]}"} \
      setsid --wait timeout 300 claude -p "$prompt" --output-format json --model "$MODEL" \
      --permission-mode dontAsk --strict-mcp-config --settings "$case_dir/settings.json" "$@"
  ) > "$OUT/$name.json" 2> "$OUT/$name.err" < /dev/null &
  CHILD=$!
  wait "$CHILD"
  local status=$?
  CHILD=""
  echo "exit=$status result=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("is_error"), repr(d.get("result"))[:80], "denials=", len(d.get("permission_denials") or []))' "$OUT/$name.json" 2>/dev/null || head -c 300 "$OUT/$name.err")"
  echo "-- temp HOME: zero-byte files and empty dirs (excluding .claude/) --"
  (cd -- "$home" && find . -mindepth 1 -path ./.claude -prune -o \( -type f -size 0 -o -type d -empty \) -printf '%y %p\n' | sort)
  echo "-- temp project (cwd): zero-byte files and empty dirs (excluding .git/) --"
  (cd -- "$proj" && find . -mindepth 1 -path ./.git -prune -o \( -type f -size 0 -o -type d -empty \) -printf '%y %p\n' | sort)
}

# --- payload: the four incident cases (replace with your spike's) ------------

SANDBOX_ON='{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":false},"permissions":{"allow":["Bash(true)"]}}'
SANDBOX_OFF='{"permissions":{"allow":["Bash(true)"]}}'
PROMPT="Run the bash command: true   Then reply with the single word: done"

run_case scrub-sandbox "$SANDBOX_ON" 1 "$PROMPT" --tools Bash
run_case noscrub-sandbox "$SANDBOX_ON" 0 "$PROMPT" --tools Bash
run_case scrub-nosandbox "$SANDBOX_OFF" 1 "$PROMPT" --tools Bash
run_case noscrub-nosandbox "$SANDBOX_OFF" 0 "$PROMPT" --tools Bash
