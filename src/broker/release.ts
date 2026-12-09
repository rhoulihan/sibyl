import type { Config } from "../core/config";
import type { IndexStore } from "../index/store";
import { holdUntil } from "../match/matcher";
import type { IncarnationRuntime } from "../runtime/types";

/**
 * Releases one incarnation; every releaser uses it: `release`, the idle sweep and the
 * session-end hook. It discards the fork, unless the user attached to it (it is theirs now), and
 * puts the window on the owner's suggestion cooldown in place of its `opened` state, so a session
 * that goes on (or is resumed) can be offered the window again.
 *
 * The release is a compare-and-set on the status it read and, with `idleBefore`, on the idle
 * cutoff: two releasers never both act, and the sweep leaves an incarnation used since it looked.
 * A failed discard puts the status back, so a later release tries again. Returns whether this
 * call released the incarnation.
 */
export async function releaseIncarnation(
  d: { store: IndexStore; runtime: IncarnationRuntime; config: Config },
  handle: string,
  idleBefore: number | null = null,
): Promise<boolean> {
  const { store, runtime, config } = d;
  const incarnation = store.getIncarnation(handle);
  if (!incarnation || incarnation.status === "released") return false;
  if (!store.markReleased(handle, incarnation.status, idleBefore)) return false;
  if (incarnation.status === "open") {
    try {
      await runtime.discard(incarnation.forkSessionId);
    } catch (error) {
      store.setIncarnationStatus(handle, incarnation.status);
      throw error;
    }
  }
  const owner = incarnation.ownerSessionId;
  const until = holdUntil(store.promptCount(owner), config.cooldownPrompts);
  store.setSessionState(owner, incarnation.windowId, "cooldown", until);
  return true;
}
