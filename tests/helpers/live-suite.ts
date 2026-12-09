import { afterAll, beforeAll } from "vitest";
import { type LiveSession, startLiveSession } from "./live";
import type { LiveHome } from "./live-home";

/**
 * For a live test file, inside its `describe.skipIf(!LIVE)`: a live session (`startLiveSession`)
 * from before the first test to after the last. The guard's report is printed; a guard failure
 * fails the file. Returns a getter for the live home, for checks on where sessions landed.
 */
export function useLiveHome(): () => LiveHome {
  let session: LiveSession | undefined;
  beforeAll(() => {
    session = startLiveSession();
  });
  afterAll(() => {
    for (const line of session?.end() ?? []) console.log(line);
  });
  return () => {
    if (!session) throw new Error("no live session: call useLiveHome() inside the live describe");
    return session.live;
  };
}
