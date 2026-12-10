import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Registrar } from "../../../src/register/register";
import type { Specialist } from "../core/types";
import { isUsageLimit } from "../harness/meter";
import { roleConfig } from "../harness/runtimes";
import { removeGitEntries, restoreAccess } from "../run/workspace";
import {
  attempt,
  message,
  PausedError,
  pauseFromLog,
  type StepContext,
  transcriptOf,
} from "./context";

// The register step: each built specialist's session is saved as a window, as Sibyl's own
// registration does it (a fork drafts the card, then it is confirmed), under a fixed name so that
// routing in the arms is attributable.

/** The window of specialist `s`: a stable name across runs. */
export const windowName = (s: Specialist) => `${s}-specialist`;

/** Saves the window in the state and its card in `results/cards/<s>.json`. */
function keep(ctx: StepContext, s: Specialist, id: string): void {
  const window = ctx.store.getWindow(id);
  if (!window) throw new Error(`register: window ${id} is not in the store`);
  writeFileSync(
    join(ctx.layout.dirs.cards, `${s}.json`),
    `${JSON.stringify(window.card, null, 2)}\n`,
    { mode: 0o600 },
  );
  ctx.state.windows[s] = { id: window.id, name: window.card.name };
  ctx.saveState();
}

/**
 * Registers each scope specialist that has no window yet: a `Registrar` on the `register` role's
 * runtime, whose current session is the specialist's own (its transcript, its workspace), in an
 * env without `SIBYL_INCARNATION`; then `confirm` with the card's body as drafted, unredacted,
 * named `windowName(s)`. A window of that name a killed run confirmed is adopted, and a
 * registration it left pending is cancelled first. A usage limit pauses (`PausedError`).
 */
export async function registerWindows(ctx: StepContext): Promise<void> {
  const l = ctx.layout;
  for (const s of ctx.scope.specialists) {
    if (ctx.state.windows[s]) continue;
    const st = ctx.state.specialists[s];
    if (st?.handoffWords === undefined) {
      throw new Error(`register: the ${s} specialist is not built`);
    }
    const name = windowName(s);
    const existing = ctx.store.getWindow(name);
    if (existing) {
      if (existing.card.lineage.sourceSessionId !== st.sessionId) {
        throw new Error(`register: window ${name} was saved from another session`);
      }
      keep(ctx, s, existing.id);
      continue;
    }
    const ws = l.ws.specialist(s);
    const transcriptPath = transcriptOf(st.sessionId);
    if (!transcriptPath) throw new Error(`register: no transcript for the ${s} specialist`);
    const tag = attempt({ phase: "register", id: s, role: "register" });
    const runtime = ctx.rt.forRole("register", ws, { tag });
    const env = { ...process.env };
    delete env.SIBYL_INCARNATION;
    const registrar = new Registrar({
      store: ctx.store,
      runtime,
      config: roleConfig(l, "register", ws),
      home: l.sibylHome,
      env,
      currentSession: () => ({ sessionId: st.sessionId, transcriptPath, cwd: ws }),
    });
    for (const pending of ctx.store.listPending()) {
      if (pending.sourceSessionId === st.sessionId) await registrar.cancel(pending.id);
    }
    // The card records the repository holding the cwd: never one a model made.
    restoreAccess(ws);
    for (const path of removeGitEntries(ws)) ctx.log(`removed a .git the model left: ${path}`);
    let pendingId: string;
    try {
      pendingId = (await runtime.withTag(tag, () => registrar.begin())).pendingId;
    } catch (error) {
      pauseFromLog(l, tag);
      if (isUsageLimit(message(error))) throw new PausedError(message(error));
      throw error;
    }
    pauseFromLog(l, tag);
    const record = registrar.confirm(pendingId, { redact: false, edits: { name } });
    keep(ctx, s, record.id);
  }
}
