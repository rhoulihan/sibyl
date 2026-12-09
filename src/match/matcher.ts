import type { Config } from "../core/config";
import { localDate, oneLine } from "../core/text";
import type { SessionWindowState, WindowRecord } from "../core/types";
import type { IndexStore } from "../index/store";

/** Common English words that say nothing about which window a prompt needs. */
export const STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "what",
  "why",
  "how",
  "does",
  "can",
  "you",
  "are",
  "was",
  "from",
  "have",
  "will",
  "would",
  "should",
  "could",
  "into",
  "about",
  "there",
  "their",
  "then",
  "than",
  "when",
  "where",
  "which",
  "while",
  "also",
  "just",
  "like",
  "make",
  "need",
  "want",
  "please",
  "help",
  "using",
  "use",
  "get",
  "got",
  "let",
  "our",
  "your",
  "its",
  "not",
  "but",
  "all",
  "any",
  "some",
  "more",
  "most",
  "other",
  "only",
  "same",
  "very",
  "been",
  "being",
  "did",
  "done",
  "here",
]);

const MIN_TERM_LENGTH = 3;
const MAX_TERMS = 20;

/** The instruction that closes every suggestion note. */
const CHOICE_INSTRUCTION =
  "If one clearly fits the user's request, ask the user before opening it (Open it / Not now / Don't suggest this one again this session) and record the answer with record_choice. If none fits, ignore this note and do not mention it.";

export interface Candidate {
  window: WindowRecord;
  score: number;
  matchedTerms: string[];
}

/** The prompt's distinct search terms, in order: lowercase words of 3+ characters, no stopwords. */
export function extractTerms(prompt: string): string[] {
  const terms = new Set<string>();
  for (const token of prompt.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (token.length < MIN_TERM_LENGTH || STOPWORDS.has(token)) continue;
    terms.add(token);
    if (terms.size === MAX_TERMS) break;
  }
  return [...terms];
}

/**
 * Every window that matches at least one term. A window scores 1 per matched term plus 1 more
 * when the term is also among its key entities. Best score first, then the most recently
 * refreshed. No threshold and no per-session filtering: the `find` tool shows all of them.
 */
export function rankWindows(store: IndexStore, terms: string[]): Candidate[] {
  const hits = new Map<string, { score: number; matchedTerms: string[] }>();
  for (const term of terms) {
    for (const { windowId, inEntities } of store.matchTerm(term)) {
      const hit = hits.get(windowId) ?? { score: 0, matchedTerms: [] };
      hit.score += inEntities ? 2 : 1;
      hit.matchedTerms.push(term);
      hits.set(windowId, hit);
    }
  }
  const candidates: Candidate[] = [];
  for (const [windowId, hit] of hits) {
    const window = store.getWindow(windowId);
    if (window) candidates.push({ window, ...hit });
  }
  return candidates.sort(
    (a, b) => b.score - a.score || b.window.refreshedAt.localeCompare(a.window.refreshedAt),
  );
}

/**
 * The windows worth suggesting for `prompt`, the session's `promptNo`-th prompt: active windows
 * scoring at least `minScore` that the session has not opened, suppressed, snoozed or cooled
 * down, and that it neither registered nor runs as. At most `maxCandidates`, best first.
 */
export function findCandidates(
  store: IndexStore,
  sessionId: string,
  prompt: string,
  cfg: Config,
  promptNo: number,
): Candidate[] {
  const states = store.getSessionStates(sessionId);
  return rankWindows(store, extractTerms(prompt))
    .filter(
      ({ window, score }) =>
        score >= cfg.minScore &&
        window.status === "active" &&
        window.sessionId !== sessionId &&
        window.card.lineage.sourceSessionId !== sessionId &&
        !isHeldBack(states.get(window.id), promptNo),
    )
    .slice(0, cfg.maxCandidates);
}

/**
 * The `untilPrompt` that holds a window back for the `prompts` prompts after `promptNo`, the
 * session's current prompt count: a 5-prompt cooldown set at prompt 1 holds prompts 2-6, and the
 * window is suggested again at 7. Every writer of a snoozed or cooldown state uses this.
 */
export function holdUntil(promptNo: number, prompts: number): number {
  return promptNo + prompts + 1;
}

/** Whether the session's state for a window keeps it out of suggestions at `promptNo`. */
function isHeldBack(
  entry: { state: SessionWindowState; untilPrompt: number | null } | undefined,
  promptNo: number,
): boolean {
  if (!entry) return false;
  if (entry.state === "suppressed" || entry.state === "opened") return true;
  // Snoozed and cooldown hold until their prompt; one with no end prompt holds for the session.
  return entry.untilPrompt === null || entry.untilPrompt > promptNo;
}

/**
 * The note the prompt hook adds to the model's context. `staleness` maps a window id to how many
 * commits its repo has moved since the snapshot (null when unknown). Card text is model-written,
 * so each window is kept to its two lines and a bounded length.
 */
export function renderContext(cands: Candidate[], staleness: Map<string, number | null>): string {
  const lines = ["[sibyl] Saved context windows that may be relevant to this prompt:"];
  for (const { window } of cands) {
    const { card } = window;
    const moved = staleness.get(window.id);
    const notes = [
      ...(moved ? [`repo moved ${moved} commits since snapshot`] : []),
      // Unknown is not the same as up to date: git failed or ran out of time.
      ...(moved == null && card.sources.length > 0 ? ["staleness unknown"] : []),
      ...(card.compacted ? ["compacted"] : []),
    ];
    const size = `${Math.round(card.tokenSize / 1000)}K tokens to open`;
    const refreshed = localDate(window.refreshedAt);
    const covers = card.covers.map((item) => oneLine(item, 200)).join("; ");
    lines.push(
      `- ${oneLine(card.name, 64)} (${window.kind}, refreshed ${refreshed}, ${size})${notes.map((note) => `; ${note}`).join("")}`,
      `  Covers: ${oneLine(covers, 500)}`,
    );
  }
  lines.push(CHOICE_INSTRUCTION);
  return lines.join("\n");
}
