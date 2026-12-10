import {
  ARMS,
  type Arm,
  type BenchTask,
  type Question,
  SPECIALISTS,
  type Specialist,
  type TaskId,
} from "../core/types";
import type { LoadedCorpus } from "../generate";

export type Mode = "pilot" | "full";

/** The arms that run coordinator tasks (A0 answers questions only). */
export const TASK_ARMS = ["A", "B", "C", "D"] as const;
export type TaskArm = (typeof TASK_ARMS)[number];

/** What a run covers. The values are pinned per mode by `scopeFor`. */
export type Scope = {
  mode: Mode;
  specialists: Specialist[];
  questions: Question[];
  tasks: BenchTask[];
  /** Per task in scope: the specialists whose constraint test counts. */
  taskScope: Partial<Record<TaskId, Specialist[]>>;
  questionArms: Arm[];
  taskArms: Arm[];
  reps: Record<Arm, number>;
  /** Arm B's `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. */
  autoCompactWindow: number;
  /** How the prompts name the specialists' team. */
  team: string;
};

const PILOT_TASKS: TaskId[] = ["TASK-1", "TASK-2"];

/**
 * The pinned scope of a pilot or full run.
 * - pilot: the Performance specialist, its 8 questions, TASK-1 and TASK-2 counted on the
 *   Performance constraint only, every arm once, a 250,000-token window for B;
 * - full: all 4 specialists, all 48 questions and 4 tasks, A and C twice, a 1,000,000 window.
 * Throws when the corpus does not hold what the mode pins.
 */
export function scopeFor(mode: Mode, corpus: Pick<LoadedCorpus, "questions" | "tasks">): Scope {
  const refuse = (why: string): never => {
    throw new Error(`${mode} scope: ${why}`);
  };
  if (mode === "pilot") {
    const questions = corpus.questions.filter(
      (q) => q.specialists.length === 1 && q.specialists[0] === "performance",
    );
    if (questions.length !== 8) refuse(`${questions.length} performance questions, not 8`);
    const tasks = PILOT_TASKS.map(
      (id) => corpus.tasks.find((t) => t.id === id) ?? refuse(`no ${id} in the corpus`),
    );
    for (const t of tasks) {
      if (!t.specialists.includes("performance")) refuse(`${t.id} is not a performance task`);
    }
    return {
      mode,
      specialists: ["performance"],
      questions,
      tasks,
      taskScope: Object.fromEntries(tasks.map((t) => [t.id, ["performance"]])),
      questionArms: [...ARMS],
      taskArms: [...TASK_ARMS],
      reps: { A: 1, A0: 1, B: 1, C: 1, D: 1 },
      autoCompactWindow: 250_000,
      team: "A performance specialist",
    };
  }
  if (corpus.questions.length !== 48) refuse(`${corpus.questions.length} questions, not 48`);
  if (corpus.tasks.length !== 4) refuse(`${corpus.tasks.length} tasks, not 4`);
  return {
    mode,
    specialists: [...SPECIALISTS],
    questions: corpus.questions,
    tasks: corpus.tasks,
    taskScope: Object.fromEntries(corpus.tasks.map((t) => [t.id, [...t.specialists]])),
    questionArms: [...ARMS],
    taskArms: [...TASK_ARMS],
    reps: { A: 2, A0: 1, B: 1, C: 2, D: 1 },
    autoCompactWindow: 1_000_000,
    team: "Four specialists (performance, reliability, data and integrations)",
  };
}
