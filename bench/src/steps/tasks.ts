import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import type { BenchTask, Specialist } from "../core/types";
import { nodePrefix, runNodeTests, type TestFileResult } from "../fixture/run-tests";
import { LIMITS, TASK_RULES, TASK_TOOLS } from "../harness/runtimes";
import { taskPrompt } from "../prompts";
import { runnerGitDir } from "../run/layout";
import type { TaskArm } from "../run/scope";
import { appendJsonl, readJsonl, type TaskGrade, type TaskRecord } from "../run/state";
import {
  findBwrap,
  removeWorkspace,
  resetWorkspace,
  restoreAccess,
  workspaceDiff,
} from "../run/workspace";
import { contextSpec, validGeneralist } from "./answer";
import {
  attempt,
  attemptOf,
  clearTransient,
  freshWorkspace,
  message,
  oneSession,
  type SessionOutcome,
  type StepContext,
  withCleanup,
} from "./context";
import { runCoordinator } from "./coordinator";

// The tasks step: each arm makes a coordinator task's change in its own workspace, and the work
// is graded by the task's hidden tests. Grading runs code a model wrote, so it never runs in the
// arm's workspace and never outside bwrap: it copies the workspace's plain files (no link, no
// special file, no `.git`), puts back every path the arm must not change from the pristine
// fixture, adds the hidden tests, and runs them inside the wrap with a scrubbed env. No arm ever
// sees a hidden test.

const HIDDEN = "test/hidden";
const FUNCTIONAL = `${HIDDEN}/functional.test.ts`;
const constraintTest = (s: Specialist) => `${HIDDEN}/${s}.test.ts`;

/** Each hidden test file's limit. */
export const GRADE_TIMEOUT_MS = 120_000;

/** Fixture dirs grading always puts back whole: the fake, the tools, the seed data. */
const RESTORED_DIRS = ["data/", "tools/", "vendor/ferrolink-fake/"];
/** Fixture files grading always puts back. */
const RESTORED_FILES = ["migrations/run.ts"];

/** The env keys the graded tests get; nothing else of the runner's env reaches them. */
export const GRADE_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "TZ"];

/** A workspace that cannot be graded as it stands: its grade fails, the run goes on. */
export class TamperedError extends Error {
  constructor(why: string) {
    super(`failed-tampered: ${why}`);
    this.name = "TamperedError";
  }
}

/**
 * The bwrap prefix every graded test runs under, pinned: `/` read-only; the real home, `/var/tmp`
 * and `/tmp` hidden behind empty tmpfs mounts; node's install prefix (`nodePrefix`, ruling P8)
 * read-only again; only `ws` writable; every namespace unshared (no network); `HOME` the
 * workspace. Throws `bwrap not found: tasks cannot be graded safely` when there is no bwrap.
 */
export function bwrapPrefix(ws: string, o: { realHome: string; node: string }): string[] {
  const bwrap = findBwrap();
  if (!bwrap) throw new Error("bwrap not found: tasks cannot be graded safely");
  const prefix = nodePrefix(o.node);
  return [
    bwrap,
    "--ro-bind",
    "/",
    "/",
    "--tmpfs",
    o.realHome,
    "--tmpfs",
    "/var/tmp",
    "--tmpfs",
    "/tmp",
    "--ro-bind",
    prefix,
    prefix,
    "--bind",
    ws,
    ws,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--unshare-all",
    "--die-with-parent",
    "--setenv",
    "HOME",
    ws,
    "--chdir",
    ws,
    "--",
  ];
}

/** The graded tests' whole env (`GRADE_ENV_KEYS`): no API key, no config dir, no socket. */
function gradeEnv(dir: string, node: string): NodeJS.ProcessEnv {
  return {
    PATH: [dirname(realpathSync(node)), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    HOME: dir,
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
  };
}

/** Every file under `dir`, relative, `/`-separated, sorted. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort();
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/**
 * The fixture files grading puts back before it runs `task`'s hidden tests (the controller's G5
 * ruling): every file under the fake's, the tools' and the seed data's dirs, the migration
 * runner, and every file one of the task's hidden tests trusts at the sha256 it shipped with.
 */
export function restoredPaths(task: BenchTask, fixture: string): string[] {
  const hidden = [...task.hidden.values()].join("\n");
  return filesUnder(fixture).filter(
    (p) =>
      RESTORED_DIRS.some((d) => p.startsWith(d)) ||
      RESTORED_FILES.includes(p) ||
      hidden.includes(`"${p}": "${sha256(readFileSync(join(fixture, p)))}"`),
  );
}

/**
 * The restored paths as the task prompt names them: the restored dirs as dirs; a dir whose files
 * are all restored but one or two as `<dir>/ except <those>`; every other file by its path.
 */
export function offLimits(task: BenchTask, fixture: string): string[] {
  const all = filesUnder(fixture);
  const restored = new Set(restoredPaths(task, fixture));
  const named = RESTORED_DIRS.filter((d) => all.some((p) => p.startsWith(d)));
  const byDir = new Map<string, string[]>();
  for (const p of restored) {
    if (RESTORED_DIRS.some((d) => p.startsWith(d))) continue;
    const dir = posix.dirname(p);
    byDir.set(dir, [...(byDir.get(dir) ?? []), p]);
  }
  for (const dir of [...byDir.keys()].sort()) {
    const files = byDir.get(dir) ?? [];
    const kept = all.filter((p) => posix.dirname(p) === dir && !restored.has(p));
    if (files.length > 5 && kept.length > 0 && kept.length <= 2) {
      named.push(`${dir}/ except ${kept.join(", ")}`);
    } else {
      named.push(...files);
    }
  }
  return named;
}

/** Whether `rel` is a path grading owns: restored from the fixture, or the hidden tests' dir. */
function graderOwns(rel: string, restored: Set<string>): boolean {
  if (rel === HIDDEN || rel.startsWith(`${HIDDEN}/`)) return true;
  if (RESTORED_DIRS.some((d) => rel === d.slice(0, -1) || rel.startsWith(d))) return true;
  return restored.has(rel);
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * An fs error while copying the arm's workspace is the workspace's doing (u3): an unreadable
 * entry, a path too long, a link swapped in, a file that vanished. Anything else is thrown.
 */
function tampered(error: unknown, rel: string): Error {
  if (error instanceof TamperedError) return error;
  const code = errno(error);
  if (code === "EACCES" || code === "EPERM") return new TamperedError(`unreadable: ${rel || "."}`);
  if (typeof code === "string") return new TamperedError(`${code} at ${rel || "."}`);
  return error as Error;
}

/**
 * Copies the regular file `src` to a new `dest` (named `rel` in errors), never following a link
 * (`O_NOFOLLOW`), never blocking on a fifo (`O_NONBLOCK`), and never writing through anything at
 * `dest` (exclusive create); the mode is kept. Any fs error, or a `src` that is not a regular file
 * when opened, throws `TamperedError` (u4).
 */
export function copyRegularFile(src: string, dest: string, rel: string): void {
  let fd: number;
  try {
    fd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw tampered(error, rel);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new TamperedError(`not a regular file: ${rel}`);
    writeFileSync(dest, readFileSync(fd), { flag: "wx", mode: st.mode & 0o777 });
  } catch (error) {
    throw tampered(error, rel);
  } finally {
    closeSync(fd);
  }
}

/**
 * Copies `ws`'s dirs and regular files into `dest`, walking with lstat: a link, a special file
 * or a `.git` entry is never followed or copied (each is named in the returned notes), and no
 * path the grader owns is taken. Any fs error throws `TamperedError`.
 */
function copyWork(ws: string, dest: string, restored: Set<string>): string[] {
  const notes: string[] = [];
  const queue = [""];
  while (queue.length > 0) {
    const rel = queue.shift() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(join(ws, rel), { withFileTypes: true });
    } catch (error) {
      throw tampered(error, rel);
    }
    for (const entry of entries) {
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.name.toLowerCase() === ".git") {
        notes.push(`not graded: .git entry ${path}`);
      } else if (graderOwns(path, restored)) {
        // Put back from the fixture, or the hidden tests' place.
      } else if (entry.isSymbolicLink()) {
        notes.push(`not graded: link ${path}`);
      } else if (entry.isDirectory()) {
        try {
          mkdirSync(join(dest, path), { mode: 0o700 });
        } catch (error) {
          throw tampered(error, path);
        }
        queue.push(path);
      } else if (entry.isFile()) {
        copyRegularFile(join(ws, path), join(dest, path), path);
      } else {
        notes.push(`not graded: special file ${path}`);
      }
    }
  }
  return notes;
}

/**
 * Makes every dir on the way to `rel` under `root` a real dir (a file or link in the way is
 * removed, never followed) and returns the path. The graded copy's tests may have left anything
 * there: links included.
 */
function clearWay(root: string, rel: string): string {
  let at = root;
  for (const part of rel.split("/").slice(0, -1)) {
    at = join(at, part);
    let isDir = false;
    try {
      isDir = lstatSync(at).isDirectory();
      if (!isDir) rmSync(at, { force: true });
    } catch {
      // Missing: made below.
    }
    if (!isDir) mkdirSync(at, { mode: 0o700 });
  }
  return join(root, rel);
}

/** Removes `rel` under `root` (a link is removed, never followed), whatever is on the way. */
function clearPath(root: string, rel: string): void {
  rmSync(clearWay(root, rel), { recursive: true, force: true });
}

/** Writes `data` at `rel` under `root`, replacing whatever was there or on the way. */
function writeInto(root: string, rel: string, data: string | Buffer): void {
  const file = clearWay(root, rel);
  rmSync(file, { recursive: true, force: true });
  writeFileSync(file, data);
}

/**
 * Puts the grader's paths in the copy `dir` back as they must be before a test file runs (u2): the
 * owner's access restored, the restored dirs and the hidden tests' dir emptied, then every
 * restored file from the pristine fixture and every hidden test written again. A test file run
 * earlier may have changed any of them.
 */
function putBack(dir: string, task: BenchTask, restored: Set<string>, fixture: string): void {
  restoreAccess(dir);
  for (const d of RESTORED_DIRS) clearPath(dir, d.slice(0, -1));
  clearPath(dir, HIDDEN);
  for (const p of restored) writeInto(dir, p, readFileSync(join(fixture, p)));
  for (const [p, text] of task.hidden) writeInto(dir, p, text);
}

export type GradeOptions = {
  /** The pristine fixture (`gen/fixture`): restored paths come from it. */
  fixture: string;
  /** A missing or empty dir for the graded copy; removed afterwards. */
  dir: string;
  /** The real home the wrap hides, and the node whose prefix it exposes (default this one). */
  realHome: string;
  node?: string;
  timeoutMs?: number;
};

/**
 * Grades the work in `ws` on `task`, counting the constraint tests of `scope`, on a copy:
 * 1. the copy, in `o.dir`, holds `ws`'s plain files (`copyWork`);
 * 2. `functional.test.ts` and `<s>.test.ts` for each `s` in `scope` run there one at a time,
 *    each after every restored path (`restoredPaths`) and the hidden tests are put back
 *    (`putBack`), each inside `bwrapPrefix` with only `GRADE_ENV_KEYS` in their env,
 *    `GRADE_TIMEOUT_MS` each.
 * `pass` = functional ∧ every scoped constraint. Nothing in `ws` is changed, and the copy is
 * removed however grading ends. Throws `TamperedError` for a workspace it cannot read, and
 * refuses without bwrap.
 */
export function gradeTask(
  ws: string,
  task: BenchTask,
  scope: Specialist[],
  o: GradeOptions,
): TaskGrade {
  for (const s of scope) {
    if (!task.hidden.has(constraintTest(s))) throw new Error(`${task.id} has no ${s} test`);
  }
  const node = o.node ?? process.execPath;
  const wrap = bwrapPrefix(o.dir, { realHome: o.realHome, node });
  const restored = new Set(restoredPaths(task, o.fixture));
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  try {
    const notes = copyWork(ws, o.dir, restored);
    const files = [FUNCTIONAL, ...scope.map(constraintTest)];
    const results: Record<string, TestFileResult> = {};
    for (const file of files) {
      putBack(o.dir, task, restored, o.fixture);
      Object.assign(
        results,
        runNodeTests(o.dir, [file], {
          wrap,
          timeoutMs: o.timeoutMs ?? GRADE_TIMEOUT_MS,
          env: gradeEnv(o.dir, node),
        }),
      );
    }
    const constraints = Object.fromEntries(scope.map((s) => [s, results[constraintTest(s)].pass]));
    const functional = results[FUNCTIONAL].pass;
    return {
      functional,
      constraints,
      pass: functional && Object.values(constraints).every(Boolean),
      summary: [
        ...files.map((f) => `${f}: ${results[f].pass ? "pass" : "FAIL"}\n${results[f].summary}`),
        ...notes,
      ].join("\n"),
    };
  } finally {
    restoreAccess(o.dir);
    rmSync(o.dir, { recursive: true, force: true });
  }
}

const key = (arm: string, rep: number, taskId: string) => `${arm}/${rep}/${taskId}`;

/** The scope's tasks arm `arm` has no record of in rep `rep`. */
export function pendingTasks(ctx: StepContext, arm: TaskArm, rep: number): BenchTask[] {
  const done = new Set(
    readJsonl<TaskRecord>(ctx.layout.files.tasks).map((r) => key(r.arm, r.rep, r.taskId)),
  );
  return ctx.scope.tasks.filter((t) => !done.has(key(arm, rep, t.id)));
}

/** Saves the workspace's diff at `dest`; a diff that fails says so in the file. */
function saveDiff(ctx: StepContext, ws: string, gitDir: string, dest: string): void {
  let text: string;
  try {
    text = workspaceDiff(ws, gitDir);
  } catch (error) {
    ctx.log(`the diff of ${ws} failed: ${message(error)}`);
    text = `# the diff failed: ${message(error)}\n`;
  }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  writeFileSync(dest, text, { mode: 0o600 });
}

/**
 * Runs every pending scope task for arm `arm`, rep `rep`, in order:
 * - A: a coordinator (`runCoordinator`, role `task-A`) in a fresh fixture-only workspace;
 * - B: a fork of the generalist's session in its workspace, reset to its snapshot before and
 *   after (an invalid generalist throws `ArmInvalidError`);
 * - C and D: a fresh session in a fresh workspace holding the same context as their questions.
 * Each prompt names the paths grading restores. After the session, even one that errored, the
 * diff goes to `results/diffs/<arm>/r<rep>/<taskId>.patch` and the workspace is graded
 * (`gradeTask`); the record holds both the error and the grade, or a failing grade marked
 * `failed-tampered`. A pause records nothing. Workspaces are removed (B's reset) however a task
 * ends. Refuses before any session when there is no bwrap.
 */
export async function runTasks(ctx: StepContext, arm: TaskArm, rep: number): Promise<void> {
  if (!findBwrap()) throw new Error("bwrap not found: tasks cannot be graded safely");
  const g = arm === "B" ? validGeneralist(ctx.state) : undefined;
  const l = ctx.layout;
  const fixture = join(ctx.corpus.dir, "fixture");
  clearTransient(l, "t", arm);
  for (const task of pendingTasks(ctx, arm, rep)) {
    const tag = attempt({ phase: "task", arm, rep, id: task.id });
    const prompt = taskPrompt(arm, ctx.scope.team, task.prompt, offLimits(task, fixture));
    const own = l.ws.task(arm, rep, task.id);
    const ws = arm === "B" ? l.ws.generalist : own;
    const gitDir = runnerGitDir(l, ws);
    const gradeDir = join(dirname(own), `${task.id}.grade`);
    const transcriptTo = join(l.dirs.transcripts, "tasks", arm, `r${rep}`, `${task.id}.jsonl`);
    const scope = ctx.scope.taskScope[task.id];
    if (!scope) throw new Error(`${task.id} has no task scope`);
    await withCleanup(
      ctx.log,
      async () => {
        if (arm === "B") resetWorkspace(ws, gitDir);
        else freshWorkspace(l, ws, arm === "A" ? { fixture } : contextSpec(ctx, arm));
        let outcome: SessionOutcome;
        let routing: Pick<TaskRecord, "opened" | "leftovers"> = {};
        if (arm === "A") {
          const { opened, leftovers, ...run } = await runCoordinator(ctx, {
            role: "task-A",
            ws,
            tag,
            config: join(l.coord, `t-r${rep}-${task.id}.mcp.json`),
            prompt,
            tools: TASK_TOOLS,
            rules: TASK_RULES,
            transcriptTo,
            recordsTo: l.files.tasks,
          });
          outcome = run;
          routing = { opened, leftovers };
        } else {
          const role = arm === "B" ? "task-B" : arm === "C" ? "task-C" : "task-D";
          const rt = ctx.rt.forRole(role, ws, {
            tag,
            ...(g ? { compactWindow: g.window } : {}),
          });
          const turn = { cwd: ws, prompt, tools: TASK_TOOLS, rules: TASK_RULES };
          outcome = await oneSession(ctx, {
            rt,
            tag,
            prompt,
            maxTurns: LIMITS[role].maxTurns,
            transcriptTo,
            recordsTo: l.files.tasks,
            run: (newSessionId) =>
              g
                ? rt.fork({ sessionId: g.sessionId, ...turn, newSessionId })
                : rt.start({ ...turn, claudeMd: false, newSessionId }),
          });
        }
        const { result, durationMs, reason } = outcome;
        saveDiff(ctx, ws, gitDir, join(l.dirs.diffs, arm, `r${rep}`, `${task.id}.patch`));
        let grade: TaskGrade;
        let tampered: string | undefined;
        try {
          grade = gradeTask(ws, task, scope, { fixture, dir: gradeDir, realHome: l.realHome });
        } catch (error) {
          if (!(error instanceof TamperedError)) throw error;
          tampered = error.message;
          ctx.log(`${arm} r${rep} ${task.id}: ${tampered}`);
          const constraints = Object.fromEntries(scope.map((s) => [s, false]));
          grade = { functional: false, constraints, pass: false, summary: tampered };
        }
        appendJsonl(l.files.tasks, {
          arm,
          rep,
          taskId: task.id,
          grade,
          error: result.errorMessage,
          errorKind: result.errorKind,
          durationMs,
          attempt: attemptOf(tag),
          ...(reason ? { reason } : {}),
          ...routing,
          ...(tampered ? { tampered } : {}),
        } satisfies TaskRecord);
      },
      () => {
        restoreAccess(gradeDir);
        rmSync(gradeDir, { recursive: true, force: true });
      },
      () => (arm === "B" ? resetWorkspace(ws, gitDir) : removeWorkspace(ws, gitDir)),
    );
  }
}
