import type { Specialist } from "../core/types";
import type { KbBuilder } from "./compose";
import { buildDataKb } from "./data";
import { buildIntegrationsKb } from "./integrations";
import { buildPerformanceKb } from "./performance";
import { buildReliabilityKb } from "./reliability";

/** One KB builder per specialist; paths are relative to `kb/<specialist>/`. */
export const KB_BUILDERS: Record<Specialist, KbBuilder> = {
  performance: buildPerformanceKb,
  reliability: buildReliabilityKb,
  data: buildDataKb,
  integrations: buildIntegrationsKb,
};
