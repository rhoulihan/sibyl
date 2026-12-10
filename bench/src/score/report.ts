import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARMS, type QType, SPECIALISTS } from "../core/types";
import {
  type CostWeights,
  DEFAULT_COST_WEIGHTS,
  type MeterEntry,
  sameAttempt,
  sumUsage,
  type Usage,
} from "../harness/meter";
import type { RunLayout } from "../run/layout";
import { type RunManifest, readManifest } from "../run/manifest";
import type { Scope } from "../run/scope";
import {
  type AnswerRecord,
  type GradeRecord,
  loadState,
  readJsonl,
  type TaskRecord,
} from "../run/state";
import { transcriptUsage } from "../run/transcripts";
import { readRTruth, readSpotCheck, truthKey } from "../steps/extract";
import { BUILD_KEYS, type CostCell, computeMetrics, type Metrics, QTYPES } from "./metrics";
import { decide, type VerdictResult } from "./verdict";

// The report: markdown for people, JSON for tools. Both go to the private results dir only.

const f1 = (n: number) => n.toFixed(1);
const int = (n: number) => Math.round(n).toLocaleString("en-US");
const row = (cells: Array<string | number>) => `| ${cells.join(" | ")} |`;
const head = (cells: string[]) => [row(cells), row(cells.map(() => "---"))];

function tokens(u: Usage): string {
  const split =
    u.cacheCreation5m !== undefined || u.cacheCreation1h !== undefined
      ? ` (5m ${int(u.cacheCreation5m ?? 0)}, 1h ${int(u.cacheCreation1h ?? 0)})`
      : "";
  return `in ${int(u.input)}, write ${int(u.cacheCreation)}${split}, read ${int(u.cacheRead)}, out ${int(u.output)}`;
}

function costRow(label: string[], c: CostCell): string {
  return row([
    ...label,
    c.n,
    int(c.cost),
    tokens(c.tokens),
    f1(c.secondsMean),
    f1(c.secondsMedian),
  ]);
}

/**
 * The verdict line, its label said once (m4): a pilot's `PILOT SIGNAL: …` as it is, any other
 * pilot label as `Pilot signal: <label>`, a full run's as `Verdict: <label>`.
 */
export function headline(mode: RunManifest["mode"], label: VerdictResult["label"]): string {
  if (mode !== "pilot") return `Verdict: ${label}`;
  return label.startsWith("PILOT SIGNAL") ? label : `Pilot signal: ${label}`;
}

/**
 * The run's report: markdown and JSON (`{ manifest, verdict, metrics }`). The markdown leads with
 * the verdict (a pilot's signal, which is not a verdict), then validity, the pre-registered
 * clauses with their numbers, every arm × type rate, tasks, routing, cost per answer and task,
 * build cost, what the build left, errors per arm with every message, the cost weights and their
 * source, and for a pilot the projected full-run cost.
 */
export function renderReport(
  m: Metrics,
  v: VerdictResult,
  manifest: RunManifest,
): { markdown: string; json: object } {
  const pilot = m.mode === "pilot";
  const out: string[] = [];
  out.push(`# Sibyl Bench 1: ${manifest.runId} (${manifest.mode})`, "");
  out.push(
    `**${headline(m.mode, v.label)}**${pilot ? " (a signal, not a verdict: the pilot drops the X clause)" : ""}`,
    "",
  );
  out.push(
    `Seed ${manifest.seed}, corpus ${manifest.corpusDigest}, repo ${manifest.repoCommit}, ${manifest.claudeVersion}, model ${manifest.model}, effort ${manifest.effort}, started ${manifest.startedAt}, ${manifest.processes.length} process(es).`,
    "",
  );

  out.push("## Validity", "");
  const list = (title: string, xs: string[]) => {
    out.push(`${title}: ${xs.length === 0 ? "none" : ""}`);
    for (const x of xs) out.push(`- ${x}`);
    out.push("");
  };
  list("Invalid (no verdict)", m.validity.invalid);
  list("Incomplete (no verdict until done)", m.validity.incomplete);
  list("Notes", m.validity.notes);

  out.push("## Pre-registered rule", "");
  if (v.clauses.length === 0) out.push(`No clauses: the run is ${v.label}.`, "");
  else {
    out.push(...head(["Clause", "Value", "Threshold", "Holds"]));
    for (const c of v.clauses)
      out.push(row([c.name, f1(c.value), c.threshold, c.holds ? "yes" : "no"]));
    out.push("");
  }

  out.push("## Match rate per arm and type (%)", "");
  out.push(
    "Only `match` counts. Each cell: the mean over reps, then each rep and the questions counted.",
    "",
  );
  out.push(...head(["Arm", ...QTYPES]));
  for (const arm of ARMS) {
    const cells = QTYPES.map((t: QType) => {
      const c = m.rates[arm]?.[t];
      if (!c) return "–";
      const reps = c.perRep.map((x, i) => `r${i + 1} ${f1(x)}`).join(", ");
      const ungraded = c.ungraded > 0 ? `, ${c.ungraded} ungraded` : "";
      return `${f1(c.rate)} (${reps}; n ${c.n}${ungraded})`;
    });
    out.push(row([arm, ...cells]));
  }
  out.push("");

  out.push("## Task pass rate (%)", "");
  out.push(...head(["Arm", "Rate", "Per rep", "Tasks"]));
  for (const arm of ARMS) {
    const t = m.tasks[arm];
    if (t) out.push(row([`${arm} task`, f1(t.rate), t.perRep.map(f1).join(", "), t.n]));
  }
  out.push("");

  out.push("## Routing (arm A)", "");
  out.push(
    `${m.routing.correct} of ${m.routing.n} answers opened every window the question needs (${f1(m.routing.accuracy)}%); ${m.routing.noOpen} opened none; ${m.routing.meanExtraOpens.toFixed(2)} extra windows per answer on average.`,
    "",
  );

  out.push("## Cost and time per answer", "");
  out.push(
    "Weighted tokens (input = 1; weights below), mean tokens and wall seconds per answer.",
    "",
  );
  out.push(
    ...head(["Arm", "Type", "Answers", "Weighted", "Tokens", "Seconds mean", "Seconds median"]),
  );
  for (const arm of ARMS) {
    for (const t of QTYPES) {
      const c = m.perAnswer[arm]?.[t];
      if (c) out.push(costRow([`${arm} cost`, t], c));
    }
  }
  out.push("");
  const o = m.aOpens;
  out.push("## Arm A: cold and warm opens", "");
  out.push(
    "A0 runs right before A, so A's windows open warm: the window prefix is read from the cache, not written. A pause longer than the cache's lifetime (an hour at most) makes the next opens cold. An open is warm when it read more of its window from the cache than it wrote; an answer is cold when any of its opens was.",
    "",
  );
  out.push(...head(["Answers", "n", "Weighted cost per answer"]));
  for (const k of ["cold", "warm", "none"] as const) {
    out.push(row([k === "none" ? "no open" : k, o.answers[k].n, int(o.answers[k].cost)]));
  }
  out.push(
    "",
    `Opens: ${o.opens.cold.n} cold (${int(o.opens.cold.cost)} weighted each, mean), ${o.opens.warm.n} warm (${int(o.opens.warm.cost)} weighted each, mean).`,
    "",
  );
  out.push("## Cost and time per task", "");
  out.push(...head(["Arm", "Tasks", "Weighted", "Tokens", "Seconds mean", "Seconds median"]));
  for (const arm of ARMS) {
    const c = m.perTask[arm];
    if (c) out.push(costRow([`${arm} task cost`], c));
  }
  out.push("");

  out.push("## Build and scoring cost", "");
  out.push(...head(["Phase", "Weighted", "Tokens"]));
  for (const k of BUILD_KEYS) out.push(row([k, int(m.buildCost[k]), tokens(m.build[k])]));
  out.push("");
  out.push(
    `Whole run: ${int(m.cost.weightedTotal)} weighted tokens, ${f1((m.cost.weightedTotal * m.weights.inputUsdPerMTok) / 1e6)} USD API-equivalent; the CLI's own cost figures sum to ${m.cost.cliCostUsd.toFixed(2)} USD.`,
    "",
  );

  out.push("## What the build left", "");
  for (const s of SPECIALISTS) {
    const c = m.context.specialists[s];
    if (!c) continue;
    out.push(
      `- ${s}: context ${c.contextTokens === undefined ? "?" : int(c.contextTokens)} tokens, KB coverage ${c.coverage ?? "?"}, handoff ${c.handoffWords ?? "?"} words${c.catchUp ? ", needed the catch-up prompt" : ""}`,
    );
  }
  const g = m.context.generalist;
  out.push(
    `- B compactions: ${g.compactions ?? "?"} (window ${g.window === undefined ? "?" : int(g.window)} tokens, final context ${g.contextTokens === undefined ? "?" : int(g.contextTokens)} tokens, KB coverage ${g.coverage ?? "?"})`,
    "",
  );

  out.push("## Errors per arm", "");
  for (const arm of ARMS) {
    const kinds = Object.entries(m.errors[arm] ?? {});
    if (kinds.length === 0) continue;
    out.push(`- ${arm}: ${kinds.map(([k, n]) => `${k} ${n}`).join(", ")}`);
    for (const line of m.errorMessages[arm]) out.push(`  - ${line}`);
  }
  if (ARMS.every((arm) => Object.keys(m.errors[arm] ?? {}).length === 0)) out.push("None.");
  out.push("");

  const w = m.weights;
  out.push("## Cost weights", "");
  out.push(
    `input ${w.input}, cache write 5m ${w.cacheWrite5m}, cache write 1h ${w.cacheWrite1h}, cache write without a TTL split ${w.cacheWriteUnsplit}, cache read ${w.cacheRead}, output ${w.output}; input at ${w.inputUsdPerMTok} USD per million tokens. Source: ${w.source}.`,
    "",
    m.cost.unsplitCacheWrites > 0
      ? `Assumption: ${int(m.cost.unsplitCacheWrites)} cache-write tokens had no TTL split from the CLI and are weighted ${w.cacheWriteUnsplit}, as 1-hour writes (the dearer reading, against arm A).`
      : "Every cache write had its TTL split from the CLI.",
    "",
  );

  if (m.projection) {
    const p = m.projection;
    out.push("## Projected full-run cost", "");
    out.push(...head(["Part", "Weighted tokens"]));
    const cell = (name: string, n: number) =>
      row([name, `${int(n)}${p.lowerBounds.includes(name) ? " (lower bound)" : ""}`]);
    for (const k of BUILD_KEYS) out.push(cell(k, p.build[k]));
    for (const arm of ARMS) {
      if (p.answers[arm] !== undefined) out.push(cell(`${arm} answers`, p.answers[arm] ?? 0));
      if (p.tasks[arm] !== undefined) out.push(cell(`${arm} tasks`, p.tasks[arm] ?? 0));
    }
    out.push(row(["total", `${int(p.total)}${p.dropped.length > 0 ? " (lower bound)" : ""}`]), "");
    for (const arm of p.dropped) {
      out.push(`- ${arm}: not measured (left out of the pilot); the total is a lower bound`);
    }
    out.push(`About ${f1(p.usd)} USD API-equivalent.`, "");
    for (const note of p.notes) out.push(`- ${note}`);
    out.push("");
  }

  return {
    markdown: `${out.join("\n").trimEnd()}\n`,
    json: { manifest, verdict: v, metrics: m },
  };
}

/**
 * The pilot's first check (stage 2): for up to 3 answers of arms C and D (each one fresh session),
 * the CLI-JSON usage the meter summed against the sums of the session's own transcript. Reads
 * only those transcripts, by name: never a glob, so the smoke check's never feeds a number.
 */
function usageCrossCheck(l: RunLayout, answers: AnswerRecord[], usage: MeterEntry[]): string[] {
  const total = (u: Usage) => u.input + u.cacheRead + u.cacheCreation + u.output;
  const lines: string[] = [];
  for (const a of answers.filter((x) => x.arm === "C" || x.arm === "D")) {
    if (lines.length === 3) break;
    const path = join(l.dirs.transcripts, a.arm, `r${a.rep}`, `${a.qid}.jsonl`);
    if (!existsSync(path)) continue;
    const tag = { phase: "answer" as const, arm: a.arm, rep: a.rep, id: a.qid, attempt: a.attempt };
    const cli = sumUsage(usage.filter((e) => sameAttempt(e, tag)).map((e) => e.usage));
    const seen = transcriptUsage(path);
    const off = total(seen) === 0 ? 0 : (100 * Math.abs(total(cli) - total(seen))) / total(seen);
    lines.push(row([`${a.arm} r${a.rep} ${a.qid}`, tokens(cli), tokens(seen), `${f1(off)}%`]));
  }
  if (lines.length === 0) return [];
  return [
    "## Usage cross-check (CLI JSON against transcript sums)",
    "",
    ...head(["Answer", "CLI usage", "Transcript usage", "Difference in total tokens"]),
    ...lines,
    "",
  ];
}

/** One file per arm in `results/per-arm/`: each answer with its grade and the judge's reason. */
function writePerArm(
  l: RunLayout,
  scope: Scope,
  answers: AnswerRecord[],
  grades: GradeRecord[],
  rTruth: ReturnType<typeof readRTruth>,
): void {
  const dir = join(l.results, "per-arm");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const last = new Map(grades.map((g) => [`${g.arm}/${g.rep}/${g.qid}`, g]));
  const quote = (text: string) =>
    text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
  for (const arm of ARMS) {
    const mine = answers.filter((a) => a.arm === arm);
    if (mine.length === 0) continue;
    const out = [`# Arm ${arm}: answers and the judge's reasons`, ""];
    for (const q of scope.questions) {
      for (const a of mine.filter((x) => x.qid === q.id)) {
        const g = last.get(`${a.arm}/${a.rep}/${a.qid}`);
        const lineage = arm === "B" ? "generalist" : "specialist";
        const t = rTruth[truthKey(lineage, q.id)];
        const expected = q.type === "R" ? (t?.override ?? t?.expected ?? "(none)") : q.expected;
        out.push(
          `## ${q.id} r${a.rep} (${q.type}): ${g ? (g.grade ?? "ungraded") : "not judged"}`,
          "",
          `Question: ${q.question}`,
          "",
          `Expected: ${expected}`,
          "",
          "Candidate:",
          "",
          quote(a.candidate ?? `(no answer: ${a.error ?? "none"})`),
          "",
          `Judge: ${g ? g.reason : "not judged"}${g?.judgeError ? ` (${g.judgeError})` : ""}`,
          "",
        );
      }
    }
    writeFileSync(join(dir, `${arm}.md`), out.join("\n"), { mode: 0o600 });
  }
}

/**
 * Scores the run whose results are in `l.results` and writes `report.md`, `report.json` and
 * `per-arm/<arm>.md` there (0600), never anywhere else. `weights` default to the manifest's, else
 * `DEFAULT_COST_WEIGHTS`. Returns the verdict. Throws when there is no manifest or state.
 */
export function writeReport(
  l: RunLayout,
  o: {
    scope: Scope;
    fullScope?: Pick<Scope, "specialists" | "questions" | "tasks" | "reps">;
    weights?: CostWeights;
  },
): VerdictResult {
  const manifest = readManifest(l.files.manifest);
  if (!manifest) throw new Error(`no manifest at ${l.files.manifest}: run bench:live first`);
  const state = loadState(l.files.state);
  if (!state) throw new Error(`no run state at ${l.files.state}`);
  const answers = readJsonl<AnswerRecord>(l.files.answers);
  const grades = readJsonl<GradeRecord>(l.files.grades);
  const usage = readJsonl<MeterEntry>(l.files.usage);
  const rTruth = readRTruth(l.files.rTruth);
  const m = computeMetrics({
    scope: o.scope,
    answers,
    grades,
    tasks: readJsonl<TaskRecord>(l.files.tasks),
    usage,
    state,
    spot: existsSync(l.files.spotcheck) ? readSpotCheck(l.files.spotcheck) : null,
    rTruth,
    weights: o.weights ?? manifest.costWeights ?? DEFAULT_COST_WEIGHTS,
    fullScope: o.fullScope,
  });
  const v = decide(m, o.scope.mode);
  const { markdown, json } = renderReport(m, v, manifest);
  const check = usageCrossCheck(l, answers, usage);
  writeFileSync(l.files.reportMd, `${markdown}${check.length > 0 ? `\n${check.join("\n")}` : ""}`, {
    mode: 0o600,
  });
  writeFileSync(l.files.reportJson, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600 });
  writePerArm(l, o.scope, answers, grades, rTruth);
  return v;
}
