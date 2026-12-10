/** The seed of the committed corpus lock (ruling P3: defined here, re-exported by generate). */
export const DEFAULT_SEED = "quillmark-1";

export const SPECIALISTS = ["performance", "reliability", "data", "integrations"] as const;
export type Specialist = (typeof SPECIALISTS)[number];

/** Short names, used as fact id and question id prefixes. */
export const SHORT: Record<Specialist, "perf" | "rel" | "data" | "int"> = {
  performance: "perf",
  reliability: "rel",
  data: "data",
  integrations: "int",
};

/** K knowledge-base facts, T tool-output facts, R the session's record, X cross-domain. */
export type QType = "K" | "T" | "R" | "X";

export const ARMS = ["A", "A0", "B", "C", "D"] as const;
export type Arm = (typeof ARMS)[number];

/** A wrong value planted in the KB near a fact, so that answering needs reading, not one grep. */
export type Distractor = {
  value: string;
  /** Workspace-relative KB path, e.g. `kb/performance/adr/ADR-004.md`. */
  file: string;
  kind: "superseded" | "near-duplicate" | "earlier-version";
  /** The exact text planted in `file`; it contains `value`. */
  evidence: string;
};

/**
 * Where a fact's answer may surface in files an arm can see (rulings P11, P12 and I1). The terms
 * mean the same for K and T facts:
 * - `hidden`: nothing outside the KB holds the answer. A K fact's value and needles are written
 *   only in the KB, never in the fixture; a T fact's value and evidence are computed by its tool at
 *   run time and written nowhere.
 * - `phrase`: the value is a phrase that no fixture file holds, built around identifiers that are
 *   in the fixture by design (`literals`). A T fact's tool renders the phrase at run time; a K
 *   fact's phrase would be written in the KB. The identifiers can be grepped (a disclosed
 *   limitation).
 * - `exempt`: the value is itself an identifier in files the arms see. The no-literal checks skip
 *   the fact by name.
 * Every scored K fact is `hidden` with no literals: none can be answered from the fixture (I1).
 */
export type Exposure = "hidden" | "phrase" | "exempt";

/** A planted fact: a K fact is written in the KB, a T fact is printed only by a fixture tool. */
export type Fact = {
  id: string;
  specialist: Specialist;
  kind: "kb" | "tool";
  /** What the fact is about, as a noun phrase that never contains the value. */
  subject: string;
  keyword: string;
  /** The canonical answer text. */
  value: string;
  /** The exact text in the home file (K) or in the tool output (T). */
  evidence: string;
  /** Workspace-relative KB path of a K fact, e.g. `kb/performance/adr/ADR-019.md`; null for T. */
  home: string | null;
  /** The command, run from the fixture root, that prints a T fact's evidence; null for K. */
  tool: string | null;
  distractors: Distractor[];
  exposure: Exposure;
  /**
   * Strings that answer the fact on their own, `value` first (for example a renamed column's new
   * name). The fixture must not hold a K fact's needles (ruling P12).
   */
  needles: string[];
  /** Identifiers of the answer that are in the fixture by design; empty for `hidden` facts. */
  literals: string[];
};

export type Bridge = {
  id: string;
  factIds: [string, string];
  relation: "membership" | "fits" | "compare" | "derive";
  question: string;
  expected: string;
};

export type Registry = { version: 1; seed: string; facts: Fact[]; bridges: Bridge[] };

export type Question = {
  id: string;
  type: QType;
  specialists: Specialist[];
  question: string;
  /** Null for R questions until their ground truth is extracted. */
  expected: string | null;
  factIds: string[];
};

export type TaskId = "TASK-1" | "TASK-2" | "TASK-3" | "TASK-4";

/** A coordinator task. Every map is an overlay: fixture-relative path → content. */
export type BenchTask = {
  id: TaskId;
  title: string;
  specialists: [Specialist, Specialist];
  prompt: string;
  hidden: Map<string, string>;
  reference: Map<string, string>;
  /** One naive overlay per constraining specialist, so only the task's two keys (ruling P15). */
  naive: Partial<Record<Specialist, Map<string, string>>>;
};

export type Corpus = {
  seed: string;
  fixture: Map<string, string>;
  kb: Record<Specialist, Map<string, string>>;
  registry: Registry;
  questions: Question[];
  scripts: Record<Specialist, string[]>;
  tasks: BenchTask[];
};

/**
 * Token counts of one or more model calls, as the CLI's JSON `usage` reports them. Defined once
 * here (ruling P15): the transcript tools and the meter both use it. The cache writes' split by
 * TTL is there when the CLI gave it (`usage.cache_creation.ephemeral_5m/1h_input_tokens`).
 */
export type Usage = {
  input: number;
  cacheRead: number;
  cacheCreation: number;
  output: number;
  cacheCreation5m?: number;
  cacheCreation1h?: number;
};
