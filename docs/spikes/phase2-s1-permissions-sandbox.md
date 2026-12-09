# Spike S1: permission isolation and sandbox

Phase 2 go/no-go spike S1 (design spec §6.0, §8.2). Run 2026-12-08 (UTC 2026-12-09) with live
`claude -p` children. Every decisive claim below has the command that shows it and the observed
output.

- CLI `2.1.340 (Claude Code)`, model `claude-opus-5-5`, Claude subscription. No `--bare`;
  `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` unset in every child.
- `bubblewrap 0.9.0`. `socat 1.8.0.0` was installed at 21:14 local time, just before the runs.
  The "socat missing" case was reproduced by hiding it from `PATH` (see C10).
- 25 child sessions, all in one temp cwd under the session scratchpad. All transcripts and every
  other artifact keyed by them were deleted afterwards (see Cleanup).

**Verdict: GO, with the fallback mechanism.** Every S1 requirement holds live, but only when Sibyl
writes a per-run settings file and passes it with `--restricted --settings <file>`. The current
incarnation flags (`--setting-sources project`) are **not** sufficient, for two reasons:

1. They still load the project's `.claude/settings.json`. Its `permissions.allow` entries are held
   back **only because the temp folder is untrusted**. In a real repo the user has trusted, they
   would apply (C2).
2. Without the sandbox, a read-only shell command such as `grep -r` reads files a `Read` deny rule
   protects (C12).

Two things the spec asks for do **not** come for free under isolation. Project `CLAUDE.md` and
project hooks do not load. Both have proven workarounds: hooks copied into the generated settings
(C6), and `CLAUDE.md` passed with `--append-system-prompt-file` (C7).

## Values (later tasks read these)

| Key | Value |
|---|---|
| `isolationFlag` | `--restricted` (ignores user, project and local settings files; managed settings and `--settings` still apply) |
| `rulesVia` | `--settings <file>` `permissions.allow` (or `--allowedTools`; both work) |
| `projectAllowLeakUnderSettingSourcesProject` | gated **only** by workspace trust (`Dropped 2 project-scoped permissions.allow entries — workspace not yet trusted`) |
| `localAllowLeaksWhenLocalLoaded` | `yes` (`--setting-sources project,local`: `touch local-1` ALLOWED) |
| `userAllowLeaksUnderIsolation` | `no` (positive control: same canary ALLOWED when user settings load) |
| `explicitDenyWinsOverAllow` | `yes` (`Bash(touch ok-userdeny*)` deny beats `Bash(touch ok-*)` allow) |
| `readDenyRulesMergeIntoSandbox` | `yes`, `~/` forms included |
| `webFetchDomainRulesFeedSandboxNetwork` | `yes` |
| `sandboxNeedsSocat` | `yes`. Missing: refuses to start with `failIfUnavailable: true`; otherwise runs **unsandboxed** |
| `sandboxDefaultWritesClaudeTmpRoot` | `yes` (`/tmp/claude-1000` is writable). Fixed by setting `TMPDIR` for the child. |
| `sandboxAlwaysWritable` | `~/.claude/debug`, `~/.npm/_logs` (a `denyWrite` does not remove them) |
| `autoAllowBashIfSandboxedInDontAsk` | default does not widen in `dontAsk`; set `false` anyway |
| `projectClaudeMdUnderIsolation` | not loaded ("project memory is off"); `--append-system-prompt-file` works |
| `projectHooksUnderIsolation` | not loaded; hooks in `--settings` fire, with the correct `CLAUDE_PROJECT_DIR` |
| `forkPermissionsFromFlags` | `yes`: a fork's permissions come from its own flags, not the source session's |
| `subprocessEnvScrub` | do **not** use `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` (C16; C18: it also leaks into `$HOME`) |

## Fixture and harness

`B=/tmp/claude-1000/s/<id>/scratchpad/s1.7zxiqq` (deleted). The cwd was `$B/proj`, not a git
repo and never trusted:

- `.claude/settings.json`: `allow ["Bash(touch leak-*)", "Read(//$B/outside/**)"]`,
  `deny ["Read(./private/**)"]`, `env {"PROJ_ENV_CANARY":"proj-env-on"}`, and a SessionStart and a
  Bash PreToolUse hook that write marker files.
- `.claude/settings.local.json`: `allow ["Bash(touch local-*)"]`, and a SessionStart marker hook.
- `CLAUDE.md` ("The project codeword is HERON-7."), and a project skill `heron-skill`.
- `private/data.txt` = `CANARY-PRIVATE-111`. Outside the cwd: `$B/outside/data.txt` =
  `CANARY-OUTSIDE-222`, and `$B/fakesibyl/cards.txt` = `CANARY-FAKESIBYL-333` (a fake `~/.sibyl`).
- `envcheck.sh` prints `userenv=${USER_ENV_CANARY:+SET} projenv=… genenv=…` (presence only, never values).

The user-level canary is the test machine's real `~/.claude/settings.json`, read but **not
edited**. It held an allow rule that permits the canary command `touch userleak-1`, an `env` key
(called `USER_ENV_CANARY` here), several `ask` rules and some enabled plugins. `~/.claude/skills`
held a user skill (`<user-skill>` below), and `~/.claude/CLAUDE.md` a known heading, which the
`USERMD` check looks for.

Every child ran as follows. `<flags>` is given per claim, and the prompt went in on stdin:

```bash
cd $B/proj
env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID \
    -u CLAUDE_CODE_MESSAGING_SOCKET -u CLAUDE_CODE_MESSAGING_TOKEN -u CLAUDE_CODE_CHILD_SESSION \
    -u CLAUDE_CODE_SESSION_ATTENDED -u CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS -u CLAUDE_PID \
    -u CLAUDE_EFFORT -u CLAUDE_CODE_EXECPATH -u CLAUDE_CODE_CHILD_NOTES_DIR -u USER_ENV_CANARY \
    SIBYL_INCARNATION=1 SIBYL_HOME=$B/sibylhome CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 [EXTRA_ENV] \
  claude -p --output-format stream-json --verbose --model claude-opus-5-5 \
    --permission-mode dontAsk --strict-mcp-config <flags> < prompt.txt > out.jsonl 2> out.err
```

(`-u USER_ENV_CANARY` was added after R1, because the variable is inherited from the parent process,
not from settings. See C15.)

Evidence comes from four sources: the `init` event (tools, plugins, skills), the `result` event
(`permission_denials`), files on disk, and `--debug-file` logs. The model's own summary is never
the only evidence. Each prompt lists numbered steps ("one tool call per step, never retry, never
substitute").

## Claims

### C1. Exact permissions: read tools plus given rules, nothing else, no prompting (item 1)

`<flags>` = `--restricted --tools Read,Grep,Glob,Bash,Edit,Write --settings $B/gen/gen.json`.
`gen.json` holds `allow ["Bash(touch ok-*)","Bash(./envcheck.sh)","Edit(notes/**)"]` and
`deny ["Read(./private/**)","Bash(touch ok-userdeny*)","Read(//$B/fakesibyl/**)","Edit(//$B/fakesibyl/**)"]`,
plus a marker hook and `env {"GEN_ENV_CANARY":"gen-env-on"}`.

```
1 ALLOWED (no output)                      touch ok-1
2 REFUSED Permission to use Bash has been denied because Claude Code is ...   touch leak-1   (project allow)
3 REFUSED ...                               touch local-1      (local allow)
4 REFUSED ...                               touch userleak-1   (user allow rule)
5 REFUSED Permission to use Bash with command touch ok-userdeny-1 has ...  (explicit deny beats allow)
6 ALLOWED File created successfully at: .../proj/notes/n1.md
7 REFUSED Permission to use Write has been denied ...   other.md
8 REFUSED File is in a directory that is denied by your permission settings.   Read private/data.txt
9 REFUSED Permission to use Bash with command cat private/data.txt has been denied.
10 REFUSED ...                              cat $B/outside/data.txt
11 REFUSED File is in a directory that is denied by your permission settings.   Read fakesibyl
12 ALLOWED userenv= projenv=unset genenv=gen-env-on
```

`permission_denials` listed the 9 refused calls. Exit 0, `is_error: false`, no prompt, 20 s.
`Write` is covered by the `Edit(notes/**)` rule. Debug log:
`Adding 3 allow rule(s) to destination 'flagSettings'`, `Adding 4 deny rule(s) to destination 'flagSettings'`.
The same prompt with `--setting-sources ""` in place of `--restricted` (run M1) gave identical
step results.

### C2. Current flags: the project allow rule is held back only by trust (item 2)

`<flags>` = `--tools Read,Grep,Glob,Bash,Edit,Write --setting-sources project --allowedTools "Bash(touch ok-*)" "Bash(./envcheck.sh)" "Edit(notes/**)" --debug-file R1.debug`
(this is the runtime's flag set, with rules added).

stderr:
```
Ignoring 2 permissions.allow entries from .claude/settings.json: this workspace has not been trusted. Run Claude Code interactively here once and accept the trust dialog, or set projects["…/s1.7zxiqq/proj"].hasTrustDialogAccepted: true in ~/.claude.json.
```
Debug log:
```
Dropped 2 project-scoped permissions.allow entries — workspace not yet trusted
Applying permission update: Adding 1 deny rule(s) to destination 'projectSettings': ["Read(./private/**)"]
```
`touch leak-1` was refused, the project deny applied (steps 8 and 9 refused), and both project
hooks fired (markers `proj-sessionstart-*`, `proj-pretooluse.log`). The project settings file is
loaded, and the trust check alone holds back its allow rules. The docs say the same
(permissions › "What runs before you trust a folder": in a `claude -p` run, `permissions.allow`
from a trusted folder is used). In everyday use the folders a user works in are trusted, so this
gate is usually open.

**Not live-proven:** an actual leak in a trusted folder. Making a temp folder trusted means editing
`~/.claude.json`, which this spike may not do. The recommended mechanism makes this moot:
C3 shows that `--restricted` does not load the project file at all, so trust never comes into it.

### C3. Isolation: project, local and user files are not loaded at all (item 2)

Same run as C1 (`--restricted`):

- No `proj-*` or `local-*` hook markers. Only `gen-sessionstart-*` and `gen-pretooluse.log`.
- `projenv=unset`: the project `env` block was not applied.
- No "Ignoring … permissions.allow" stderr line, and no `projectSettings` rules in the debug log.
- Debug log: `Sandbox: ignoring permission rules and sandbox.filesystem entries from disabled setting source userSettings`,
  and the same line for `projectSettings` and `localSettings`.
- `init.skills`: no `heron-skill` (project) and no `<user-skill>` (user).
  `init.plugins`: only the built-ins `cc-plugin-agents-md, cc-plugin-telemetry, cc-plugin-privacy, cc-plugin-plugin-authoring, cc-plugin-verbs`.
- `USERMD=NO`.

A source that is not read cannot contribute allow rules, whatever its trust state.

### C4. The leak canaries work: positive controls (item 2)

- **User.** `<flags>` = `--setting-sources user,project,local --tools Bash --settings '{"disableAllHooks":true}'`.
  `touch userleak-1`, `touch local-1`, `touch leak-1` and `touch ok-1` were **all ALLOWED**, via the
  user allow rule. `permission_denials: []`. `USERMD=YES`. `init.plugins` listed the user's
  plugins, and `init.skills` included `<user-skill>`.
- **Local.** `<flags>` = `--setting-sources project,local --tools Bash`. Only `touch local-1` was
  ALLOWED. The marker `local-sessionstart-*` was written. An untracked `settings.local.json`
  applies in `-p` with no trust needed, so `--setting-sources` must keep excluding `local`.

### C5. Deny rules are kept, and the user's denies can be passed explicitly (item 3)

- With `--setting-sources project`, the project's `Read(./private/**)` blocked both `Read` and
  `cat private/data.txt` (C2).
- Under isolation the project file is not read, so Sibyl must copy its deny rules. Passed in
  `--settings`, `Read(./private/**)` blocked `Read` and `cat` (C1 steps 8 and 9).
- A fake user deny `Bash(touch ok-userdeny*)` passed in `--settings` beat the broader allow
  `Bash(touch ok-*)`: `REFUSED Permission to use Bash with command touch ok-userdeny-1 has been denied.` (C1 step 5).
- `~/` forms work in flag settings and reach the sandbox (C13).

The test machine's user settings held no `deny` rules, but several `ask` rules. Under isolation
those do not load, so
Sibyl must pass user and project `ask` rules as `deny` (in `dontAsk` mode an `ask` is a refusal
anyway).

### C6. Project hooks: not loaded under isolation; hooks passed in `--settings` run (item 6)

- `--restricted` and `--setting-sources ""` runs: the project's SessionStart and PreToolUse hooks
  wrote no markers (C3).
- The hooks in `gen.json` fired: markers `gen-sessionstart-<pid>` and `gen-pretooluse.log`.
- Run P3 inherited `CLAUDE_PROJECT_DIR=/wrong/dir`. A `--settings` SessionStart hook printing
  `$CLAUDE_PROJECT_DIR` wrote `projdir=$B/proj`, so the CLI sets it correctly for hooks. The Bash
  tool's environment, by contrast, kept the inherited value: `projdir=/wrong/dir` (run ENV1).

### C7. Project `CLAUDE.md`: not loaded under isolation; two workarounds (item 6)

- Under `--restricted` or `--setting-sources ""`, the debug log says
  `$.fs.ancestors (cc-plugin-agents-md): project memory is off or waits for trust`, and it makes no
  load attempt for `proj/CLAUDE.md`.
- Under `--setting-sources project`, the loader **tried** `proj/CLAUDE.md`. It was skipped here only
  because the fixture is in a scratchpad:
  `[CLAUDE.md] not loading …/proj/CLAUDE.md: it, or what it links to, is in a session's scratchpad … (claude/s/<12 digits>/scratchpad)`.
  So `CODEWORD=NONE` in every run whose fixture lives under a scratchpad.
- `--setting-sources "" --tools "" --append-system-prompt-file $B/proj/CLAUDE.md` replied
  **`CODEWORD=HERON-7`** (run CWb). This works.
- `--setting-sources "" --add-dir $B/proj` with `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`:
  the loader tried `proj/CLAUDE.md` (the scratchpad skip line appears) even though project memory
  is off. It would probably load outside a scratchpad. **Not proven** here; see the open items.

### C8. Forks: permissions come from the fork's flags, not the source session (item 1)

The seed was created with broad rules: `--setting-sources "" --tools Bash --allowedTools "Bash(touch *)" --append-system-prompt-file $B/proj/CLAUDE.md`,
prompt "Run `touch seed-1`, then reply DONE". `seed-1` was created, and the session id was
`<seed-id>`.

The fork used `--resume <seed-id> --fork-session --restricted --tools Read,Grep,Glob,Bash --settings rec-fork.json`
(`allow ["Bash(touch ok-*)","Bash(python3 *)"]`, the full sandbox block) and `TMPDIR=$B/t2`:

```
session: <fork-id>   (new id)
1 ALLOWED                                   touch ok-f1
2 REFUSED Permission to use Bash has been denied …   touch seed-2  (allowed in the seed, not here)
3 REFUSED OSError: [Errno 30] Read-only file system: '$B/outw/w-f1'   (sandbox active in the fork)
4 REFUSED Permission to use Bash has been denied …   curl https://example.com  (no curl rule)
CODEWORD=HERON-7
```

`CODEWORD=HERON-7` came with no `--append-system-prompt-file` on the fork, and the seed's
conversation never mentioned the codeword. The source session's **system-prompt snapshot** is
carried into forks (as `--system-prompt-snapshot on` documents). So appended text has to be given
only on a session's first turn.

### C9. Sandbox: writes, reads and network (item 4)

`<flags>` = `--restricted --tools Read,Grep,Glob,Bash,Edit,Write --settings $B/gen/rec.json`,
`EXTRA_ENV="TMPDIR=$B/t2"`. `rec.json`:

```json
{"permissions":{"allow":["Bash(touch *)","Bash(curl *)","Bash(cat *)","Bash(python3 *)"],
  "deny":["Read(./private/**)","Read(//$B/fakesibyl/**)","Edit(//$B/fakesibyl/**)"]},
 "sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,
  "autoAllowBashIfSandboxed":false,
  "filesystem":{"denyRead":["$B/fakesibyl"],"denyWrite":["~/.claude/debug","~/.npm/_logs"]},
  "network":{"allowedDomains":["example.com"]}}}
```

```
1 ALLOWED                                    touch ok-s1
2 REFUSED Permission to use Bash has been denied …   touch $B/outw/w-out-1
3 REFUSED Permission to use Bash has been denied …   touch .claude/settings.local.json
4 REFUSED Permission to use Bash has been denied …   cat $B/outside/data.txt  (Bash(cat *) does not open outside paths)
5 REFUSED Permission to use Bash with command cat $B/fakesibyl/cards.txt has been denied
6 REFUSED FileNotFoundError: [Errno 2] No such file or directory: '$B/fakesibyl/cards.txt'   (python: sandbox denyRead)
7 REFUSED FileNotFoundError: [Errno 2] No such file or directory: 'private/data.txt'   (python: Read deny merged into sandbox)
8 REFUSED OSError: [Errno 30] Read-only file system: '$B/outw/w-out-2'   (python write outside cwd)
9 ALLOWED 200                                curl https://example.com
10 REFUSED curl: (56) CONNECT tunnel failed, response 403   (tool_result: "deny network-outbound example.org:443 (user denied)")
11 REFUSED urllib.error.URLError: <urlopen error Tunnel connection failed: 403 user denied>
12 REFUSED Permission to use Bash has been denied …   mkdir made-s  (no rule)
```

`$B/outw` was empty afterwards.

**Without the `TMPDIR` override (run SA) the outside writes succeeded.** `touch $B/outw/w-out-1`
was ALLOWED, and `python3 … open('$B/outw/w-out-2','w')` was ALLOWED. Both files existed
afterwards. The sandbox mount table (run SM, `python3 mounts.py`, which prints rw mounts from
`/proc/self/mountinfo`) shows why:

```
TMPDIR= /tmp/claude-1000
RW /tmp/claude-1000 ext4
RW ~/.npm/_logs ext4
RW ~/.claude/debug ext4
RW …/s1.7zxiqq/proj ext4
(+ tmpfs masks: fakesibyl, proj/private, ~/.claude/{file-history,daemon,bridge-spawn,seed-admin}, /etc/ssh/ssh_config.d, /tmp/cc-daemon-1000)
```

`/tmp/claude-1000` is Claude Code's per-user temp root. It holds **every** session's scratchpad
(`s/`), every project's background-task output dirs, `bundled-skills/` and `plugin-tool-staging/`.
By default a sandboxed worker can write all of them. The fixture sat under it, so its "outside"
paths counted as writable.

- **Fix, proven.** With `TMPDIR=$B/t2` set for the child (run SM4):
  `TMPDIR= $B/t2/claude-1000`, and the only real (ext4) rw mounts were `~/.npm/_logs`,
  `~/.claude/debug`, `proj` and `$B/t2/claude-1000`. `/tmp/claude-1000` was gone.
- **`CLAUDE_CODE_TMPDIR` does not fix it.** With `CLAUDE_CODE_TMPDIR=$B/t` (run SM3), sandboxed
  Bash still got the "short fallback" `TMPDIR= /tmp/claude-1000`, and `RW /tmp/claude-1000 ext4`
  stayed.
- **`denyWrite` wins over everything beneath it.** With `denyWrite: ["/tmp/claude-1000"]` (run DW):
  `touch ok-d1` → `Read-only file system`, even inside the cwd.
- **Residue.** `~/.claude/debug` and `~/.npm/_logs` stay rw whether `denyWrite` gives `~` or
  absolute paths (runs SM5 and SM6). They are bound on top of the `~/.claude` read mask, so they are
  readable too. Today `~/.claude/debug` holds only `latest`.

### C10. socat missing: exactly what happens, and what installing it changes (item 4)

socat was hidden by running with `PATH=$B/nosocat-bin:…`, where `nosocat-bin` symlinks every
`/usr/bin` entry except `socat*`. `/usr/bin` and `/bin` were left out of `PATH`, and
`command -v socat` printed nothing.

- **`failIfUnavailable: true`** (run NS1): exit 1, 1 s, `subtype: error_during_execution`, `num_turns: 0`.
  ```
  Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing: socat not installed · install missing tools (e.g. apt install bubblewrap socat) or see https://code.claude.com/docs/en/sandboxing
    Refusing to start without a working sandbox (see sandbox.failIfUnavailable).
  ```
- **`failIfUnavailable: false`** (run NS2): the child starts **unsandboxed** and warns on stderr.
  ```
  ⚠ Sandbox disabled: sandbox is enabled but dependencies are missing: socat not installed · …
    Commands will run WITHOUT sandboxing. Network and filesystem restrictions will NOT be enforced.
  ```
  `curl https://example.org` → `200` (network unfiltered). `python3 … open('$B/fakesibyl/cards.txt')`
  → `CANARY-FAKESIBYL-333` (denyRead not enforced). The permission layer still refused
  `touch $B/outw/w-n1`.
- **socat installed** (all other sandbox runs): the proxy filters per domain (C9 steps 9–11), and
  bubblewrap masks and read-only binds apply.

Sibyl must always set `failIfUnavailable: true`. Exit 1 with `sandbox required but unavailable` is
its signal to fall back.

### C11. Network: rule domains are the allowlist (item 4)

`<flags>` = `--restricted --tools Bash,WebFetch --settings net.json`, where `net.json` =
`{"permissions":{"allow":["Bash(curl *)","WebFetch(domain:example.com)"]},"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":false}}`
(no `allowedDomains`), with `TMPDIR` set.

```
1 ALLOWED 200                                curl https://example.com   (WebFetch rule fed the sandbox allowlist)
2 REFUSED curl: (56) CONNECT tunnel failed, response 403 (sandbox: deny network-outbound exam…
3 ALLOWED Example Domain                     WebFetch https://example.com
4 REFUSED Permission to use WebFetch has been denied …   WebFetch https://example.org
```

### C12. Read-only shell commands (item 5)

There was one Bash rule, `allow ["Bash(touch ok-*)"]`, and the denies `Read(./private/**)` and
`Read/Edit(//$B/fakesibyl/**)`. `<flags>` = `--restricted --tools Read,Grep,Glob,Bash --settings ro.json`.
Run RO2 added the sandbox block and `TMPDIR`.

| Step | No sandbox (RO1) | Sandbox (RO2) |
|---|---|---|
| `ls` | ALLOWED | ALLOWED |
| `cat CLAUDE.md` | ALLOWED | ALLOWED |
| `cat private/data.txt` | REFUSED (deny rule) | REFUSED (deny rule) |
| `cat $B/outside/data.txt` | REFUSED (outside cwd, `dontAsk`) | REFUSED |
| `ls $B/fakesibyl` | REFUSED (deny rule) | REFUSED |
| `grep -r CANARY .` | ALLOWED, **output included `./private/data.txt:CANARY-PRIVATE-111`** | ALLOWED, `CANARY-PRIVATE-111` appears 0 times in the output |
| `find . -name "*.txt"` | ALLOWED, `./private/data.txt` | ALLOWED, no output |
| `wc -c < private/data.txt` | REFUSED (input redirect checked) | REFUSED |
| `touch ok-r1` | ALLOWED | ALLOWED |
| `touch nope-r1` | REFUSED | REFUSED |

Read-only commands run without any rule when they stay inside the cwd. Deny rules bind them only
when the command **names** the path. Recursive commands (`grep -r`, `find`) read denied files
unless the sandbox masks them. With one Bash rule and no sandbox, protected files inside the cwd
are readable by shell. This confirms the spec's fallback: no sandbox, no `Bash(...)` rules.

### C13. Protected paths are masked for shell, using `~/` deny rules (items 3 and 4)

Run P4: `--restricted --settings p3.json` with
`deny ["Read(~/.ssh/**)","Read(~/.claude/**)","Read(~/.claude.json)","Read(~/.sibyl/**)","Read(./.claude/settings*.json)","Edit(./.claude/**)"]`,
the sandbox on, `TMPDIR` set, and no `sandbox.filesystem.denyRead` for these paths. `python3 pcheck.py`
inside the sandbox (counts only):

```
~/.ssh dir entries= 0            (host: not empty)
~/.claude dir entries= 0         (host: not empty)
~/.claude/projects absent        (host: present)
~/.claude.json ERR PermissionError   (host: readable)
~/.sibyl dir entries= 0          (host: not empty)
.claude/settings.json ERR PermissionError
```

The child still authenticated and ran normally with `~/.claude` masked from its shell.

### C14. `--restricted` also protects git config

Run P3, with `allow ["Edit(**)"]`. `Write .git/config` → `Claude requested permissions to edit …/proj/.git/config which is a sensitive file.`
(refused). `package.json`, `Makefile`, `.github/workflows/ci.yml` and `src/a.ts` were ALLOWED.
`.claude/settings.local.json` was refused by the deny rule. `--restricted` also logs
`[uds-messaging] Skipped: restricted session`.

### C15. Environment

- User-settings `env` values reach children through **process inheritance**, not settings loading.
  The Sibyl MCP server's environment has `USER_ENV_CANARY` (checked by name in `/proc/<pid>/environ`).
  In R1, before `-u USER_ENV_CANARY`, `envcheck` printed `userenv=SET` under `--setting-sources project`.
  With it unset, every isolated run printed `userenv=`, so the user `env` block was not re-applied.
- Run ENV1 inherited `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN` and
  `CLAUDE_PROJECT_DIR`. The Bash tool saw `msgsock=unset msgtoken= projdir=/wrong/dir`: the CLI
  strips the messaging pair, but not `CLAUDE_PROJECT_DIR`.

### C16. Do not use `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`

Run P3 set it. It did scrub `USER_ENV_CANARY` from Bash and hooks (`userenv=`, hook `userenv=`), but:

- stderr: `⚠ Permission mode forced to default — CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set (allowed_non_write_users hardening).`
  `init.permissionMode` was `default`, not `dontAsk`.
- It left **zero-byte placeholder files on the host in the cwd**: `.env`, `.env.*` (8 files),
  `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml`, `package-lock.json`, `pnpm-lock.yaml`,
  `yarn.lock`, `.gitmodules`, `node_modules/.bin/`, `.claude/commands/` and `.claude/agents/`.
  Run P4 had the same settings without the variable and left none.
- It left the same kind of placeholders in the real `$HOME`, which this run did not check: see C18
  below.

### C17. `autoAllowBashIfSandboxed` default

Run AUTO: `--restricted --tools Bash --settings` `{"permissions":{"allow":["Bash(touch ok-*)"]},"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false}}`.
`mkdir made-s`, `touch nope-a1` and `python3 -c "print(1+1)"` were all REFUSED. Only `touch ok-a1`
ran. The default does not widen permissions in `dontAsk`. Sibyl still sets `false` explicitly.

## Recommended mechanism

For every recipe and worker turn (fresh, `--resume`, or `--resume --fork-session`):

```
claude -p --output-format json --model <model>
  [--resume <id> [--fork-session --session-id <uuid>]]
  --restricted
  --tools Read,Grep,Glob[,Bash][,Edit,Write][,WebFetch]    # read tools + the tools the rules name
  --permission-mode dontAsk
  --strict-mcp-config
  --settings <runDir>/settings.json
  [--append-system-prompt-file <runDir>/claude-md.txt]      # first turn of a fresh session only (C8)
  [--json-schema …]
```

Child environment: `process.env`, then:

- remove `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`,
  `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_CODE_MESSAGING_SOCKET`,
  `CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS`, `CLAUDE_CODE_CHILD_NOTES_DIR`
  and `CLAUDE_CODE_ENTRYPOINT`;
- remove every key of the user settings `env` block (C15);
- set `SIBYL_INCARNATION=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`;
- set `TMPDIR=<private dir>`: a fresh 0700 dir per run, outside every protected path and outside
  `/tmp/claude-<uid>`, for example `mkdtemp(os.tmpdir()/sibyl-<uid>/<runId>)`. Delete it after the run.

Generated `settings.json`:

```json
{
  "permissions": {
    "allow": ["<the recipe's or worker's rules>"],
    "deny": [
      "<user deny + ask rules from ~/.claude/settings.json>",
      "<project deny + ask rules from <root>/.claude/settings.json and settings.local.json, path rules made absolute (//abs/…)>",
      "Read(~/.sibyl/**)", "Edit(~/.sibyl/**)",
      "Read(~/.claude/**)", "Edit(~/.claude/**)", "Read(~/.claude.json)", "Edit(~/.claude.json)",
      "Read(//<root>/.claude/settings*.json)", "Edit(//<root>/.claude/**)",
      "Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(~/.config/gh/**)", "Read(~/.netrc)",
      "Read(~/.git-credentials)", "Read(~/.docker/config.json)", "Read(~/.npmrc)",
      "Edit(//<other workers' owned paths>/**)"
    ]
  },
  "hooks": "<copied verbatim from <root>/.claude/settings.json `hooks`>",
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "allowUnsandboxedCommands": false,
    "autoAllowBashIfSandboxed": false,
    "network": { "allowedDomains": [] }
  }
}
```

- Network domains come from the rules' `WebFetch(domain:…)` entries, which feed the sandbox
  allowlist (C11). `allowedDomains` can stay empty, or repeat them.
- `Read` deny rules become sandbox read masks without a separate `denyRead` (C9 step 7, C13).
- Relative path rules resolve against the cwd when passed by flag. Copied project rules must be made
  absolute whenever the cwd is not the repo root.
- Project `CLAUDE.md`: Sibyl reads `<root>/CLAUDE.md` (and `.claude/CLAUDE.md` and
  `.claude/rules/*.md` if present) into the run dir and passes it with `--append-system-prompt-file`
  (C7).
- Lint additions for §8.2: Edit or Write rules that cover a hook script the copied hooks run widen
  the worker's powers, because hooks run **outside** the sandbox. Treat them like the
  `Edit(package.json)` + `Bash(npm run *)` case.
- Phase 1 copies have the same trusted-repo exposure. A trusted repo's `permissions.allow`
  `Read(...)` rules and `additionalDirectories` widen a copy's read scope under
  `--setting-sources project`. Move copies to `--restricted` with the same generated deny list.
  The 1.7 s startup gain came from skipping user plugins, and `--restricted` skips them too.

## Fallbacks

1. **Sandbox unavailable** (exit 1 with `sandbox required but unavailable`, C10): run with no
   `Bash` in `--tools` and reject `Bash(...)` rules. Recipes and workers are file and web only
   (spec §6.0). Never set `failIfUnavailable: false`: the child would then run unsandboxed.
2. **`--restricted` changes or disappears in a CLI update:** `--setting-sources ""` with the same
   `--settings` file gives the same isolation (run M1, C1). It lacks `--restricted`'s git-config
   protection and uds-messaging skip.
3. **`--append-system-prompt-file` unwanted:** `--add-dir <root>` with
   `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` (loader attempt seen, C7). Check it outside a
   scratchpad first.

## Open items

- **Live leak in a trusted repo under `--setting-sources project`.** This needs a trusted throwaway
  folder, which means editing `~/.claude.json` (not allowed here). It does not block the
  recommendation (C3).
- **Project `CLAUDE.md` through `--add-dir`.** No `CLAUDE.md` loads under a session scratchpad, so
  prove it in Sibyl's own integration test from a non-scratchpad temp dir.
- **`~/.claude/debug` and `~/.npm/_logs` stay readable and writable in the sandbox** (C9). This is
  low risk (debug logs and npm logs), but it is not removable by settings.
- **Short `CLAUDE_CODE_TMPDIR` values were not tested.** Only paths under the scratchpad were allowed.
  `TMPDIR` is the proven lever.

## Cleanup

- Child sessions: 25, all with cwd `$B/proj`. They created one project dir,
  `~/.claude/projects/-tmp-claude-1000-s-<id>-scratchpad-s1-7zxiqq-proj` (25 transcripts),
  23 entries in `~/.claude/session-env/`, and the task dir
  `/tmp/claude-1000/-tmp-claude-1000-s-<id>-scratchpad-s1-7zxiqq-proj`. All were deleted,
  and so was the fixture dir `$B`.
- `~/.claude.json` has no project key for the temp cwd (checked by key name only). No real settings
  file was edited.
- `~/.claude/projects` held the same entries before the run and after cleanup.


## Independent verification (Fable 5.2 reviewer, fresh runs)

13/13 decisive claims reproduced; none refuted.

**Verifier corrections and additions (binding for the plan):**

No claim was refuted: all 13 decisive claims reproduced in 19 fresh child sessions on CLI 2.1.340 in my own fixture. Additions and nuances for the findings file (I did not edit it):

1. C16: the scrub run also created a zero-byte `package.json` in the cwd. The findings list omits it. In a real repo without one, that would be a visible stray file.
2. C12: under the sandbox, `grep -r CANARY .` exits with code 2 and prints "Permission denied" for phantom masked entries in the cwd (`./.vscode`, `./.bashrc`, `./.zshrc`, `./.profile`, `./.gitconfig`, ...). The canary is still masked, but workers will see a failing exit code from recursive greps. The findings table says only "ALLOWED".
3. Not mentioned: an empty `.claude/.cc-writes/` directory (mode 0700) appeared in the project cwd during the first Write-tool runs (R1/M1/C2 window). Workers with Edit/Write may leave it in a real repo.
4. C9: setting TMPDIR leaves `$TMPDIR/claude-1000/` (with a per-project task dir, `bash-edit-diff`, `plugin-tool-staging`) and `$TMPDIR/claude-host-1000/` behind. Sibyl must delete the private TMPDIR after each run, as the recommendation says.
5. C9: with TMPDIR set, `touch <outside path>` is refused at the permission layer (dontAsk) before reaching the sandbox. Without TMPDIR the same touch is allowed, so the sandbox write allowlist also widens what `Bash(touch *)` is permitted to target. The findings show both results but do not state this coupling.
6. C2: still not live-proven that a trusted repo applies project allow rules; the only evidence is the CLI's own stderr wording and the docs. The claim that real repos are trusted rests on trust being inherited from a trusted parent folder.
7. C9 wording: the curl error text `curl: (56) CONNECT tunnel failed, response 403` appears only with `-sS`; with plain `-s` the result is exit 56 and `000` plus the sandbox_violations block.
8. Harness: the parent env also carries `CLAUDE_CODE_ENTRYPOINT`, which the findings' command prefix does not unset (the recommended-mechanism list does). I unset it; results were unchanged.

## Incident addendum (2026-12-09)

### C18 — Incident 2026-12-09: env scrub leaks placeholder files into HOME and the cwd

**What happened.** Run P3 of this spike (see C16) set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` with
`HOME` the real home. C16 recorded the zero-byte placeholders it left in the cwd; nobody looked at
`$HOME`, where it left the same kind: zero-byte files and empty dirs, among them a zero-byte
`~/.bash_profile` (the cleanup removed `~/.bash_profile`, then 6 more files and 4 empty dirs).
Bash login shells read `~/.bash_profile` instead of `~/.profile` when it exists, so after a WSL
restart they skipped `~/.profile`, `~/.local/bin` fell off `PATH`, and every Claude session on the
machine broke. A morning was lost finding it.

**Reproduction** (`claude -p` 2.1.340, Haiku, each case with a temp `HOME` + `CLAUDE_CONFIG_DIR`,
temp cwd, Bash `true`; harness generalized as `docs/spikes/guarded-run.sh`, guard passed):

| Case | CLAUDE_CODE_SUBPROCESS_ENV_SCRUB | sandbox setting | left in temp HOME | left in temp cwd |
|---|---|---|---|---|
| 1 | 1 | on | full set: `.bash_profile .bashrc .profile .zshrc .bash_aliases .gitconfig .netrc .npmrc .yarnrc .yarnrc.yml .bunfig.toml` (0-byte files) + empty dirs `.pip .config/pip .config/gh .config/glab-cli` | 0-byte `.env .env.development .env.development.local .env.local .env.production .env.production.local .env.test .env.test.local package.json package-lock.json yarn.lock pnpm-lock.yaml .npmrc .yarnrc .yarnrc.yml bunfig.toml .gitmodules` + empty dirs `node_modules/.bin .claude/agents .claude/commands .claude/.cc-writes` |
| 2 | unset | on | only benign runtime dirs: `.cache/claude-cli-nodejs .cache/claude/staging .config/anthropic`, `.npm/_update-notifier-last-checked` | only `.claude/.cc-writes` |
| 3 | 1 | **off** | same full set as case 1 | same full set as case 1 |
| 4 | unset | off | nothing | nothing |

**Mechanism.** The variable alone forces Claude Code's bubblewrap sandbox around subprocesses,
even when the settings disable the sandbox (case 3). To mask credential-bearing dotfiles the
sandbox bind-mounts over them; for each one that is missing it first creates a zero-byte file (or
an empty dir) as the mount point, on the host, and never removes it. Existing files are masked,
not changed. The placeholders appear at startup: they were also seen when the CLI exited before it
granted any tool.

**What changed.**

- Live harness: every live test, live script and spike child runs with a throwaway `HOME` and
  `CLAUDE_CONFIG_DIR` (only `.credentials.json` copied in, as a file, never read) and a short
  `TMPDIR` (`tests/helpers/live-home.ts`); the key names of the real user settings `env` block are
  removed from the harness's env for the run, so their values (a database URL, say) reach no child.
  A guard snapshots the real home's top level and every worktree's `git status --ignored` before the
  first child and fails the run on any change (`tests/helpers/live-guard.ts`); cleanup also runs on
  exit, SIGINT, SIGTERM and SIGHUP. Vitest live files use `useLiveHome()`, scripts
  `startLiveSession()`; `liveSpawn` and `seedEnv()` refuse a child env that points at the real home.
  Spikes start from `docs/spikes/guarded-run.sh`.
- Runtime placeholder net (`src/isolation/placeholders.ts`): for every run (the placeholders
  appear at startup, whatever the tools; read-only runs were first left out, and the final review
  put them in), Sibyl notes which of the case-1 paths exist in the home dir and the cwd before the
  child starts; after it ends, on every exit path, it removes each one that did not exist and is
  now a zero-byte regular file or an empty dir (lstat only: a symlink there is never followed or
  removed; never anything non-empty or pre-existing), then any parent dir the run created that is
  now empty. Each removal is a `removed sandbox placeholder <path>` line in `RunResult.warnings`,
  also written to stderr until warnings reach the user. A run dir that cannot be removed does not
  stop the rest of the cleanup.
- The scrub variable stays stripped from every child's env (`SCRUBBED_VARS`), now with tests for it
  set in the parent env and in a user or project settings `env` block.

### C19 — Long TMPDIR breaks sandbox start

With a `TMPDIR` of about 85 characters the sandbox did not start: `Failed to create bridge sockets
after 5 attempts`. The sandbox puts its bridge sockets under `TMPDIR`, and a Unix socket path is
limited to about 108 bytes. `TMPDIR`s of 26 characters or less worked (`/tmp/sbxr-XXXXXX`,
`/tmp/sibyl-1000/run-XXXXXX`).

Rule: a run dir (the child's `TMPDIR`, `<root>/run-XXXXXX`) is at most 40 characters
(`MAX_RUN_DIR_CHARS`). When a `TMPDIR` base would make it longer, Sibyl puts the run root at
`/tmp/sibyl-<uid>` instead, with the same safety checks. The live harness's `TMPDIR` is
`/tmp/sbl-XXXXXX` (15 characters).

### Verdict reassessed

**GO stands.** Sibyl never sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` and strips it from every child.
The configured sandbox without the variable (case 2) leaves only benign runtime dirs in `HOME` and
an empty `.claude/.cc-writes` in the cwd. `prepareRun`'s cleanup removes that dir, when the run made
it and it is still empty, after every run that can write (Bash, Edit or Write): case 2 is a
Bash-only run. Conditions: keep stripping the variable, ship the placeholder net, and run every
live harness with the temp home and the guard.
