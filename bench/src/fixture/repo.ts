import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pad, type World } from "../world/world";
import { serviceFiles } from "./service";
import { toolFiles } from "./tools";

export { unicodeNote } from "./tools";

/** The fixture repo for `world`: fixture-relative path → content, in path order. */
export function fixtureFiles(world: World): Map<string, string> {
  const all = new Map([...serviceFiles(world), ...toolFiles(world)]);
  return new Map([...all].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Writes `files` (relative path → content) under `dir`, creating directories as needed. */
export function writeTree(dir: string, files: Map<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [path, text] of files) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

/** A raw value of a K fact: a number, or an identifier. */
type Raw = number | string;

/**
 * The raw values behind each K fact's answer, from `params` (ruling P12): numbers and identifiers
 * that would hint at the answer if a fixture file held them as a token, whatever the wording
 * around them (`perMinute: 600` for a rate limit of 600 requests per minute).
 */
export function kRawTokens(world: World): Record<string, Raw[]> {
  const p = world.params;
  const retry = p.rel.retryBudget.value;
  const root = p.rel.rootCause.value;
  const format = p.int.countryFormat.value;
  return {
    "perf.k.pool-size": [p.perf.poolSize.value],
    "perf.k.stmt-timeout": [p.perf.stmtTimeout.value],
    "perf.k.in-list-max": [p.perf.inListMax.value],
    // The current prefix as an index name starts (`ix_…`), wherever the name runs on (M2).
    "perf.k.index-naming": [`${p.perf.indexNaming.value.prefix}_`],
    "perf.k.request-budget": [p.perf.requestBudget.value],
    "rel.k.retry-budget": [retry.attempts, retry.baseMs],
    "rel.k.escalation-timeout": [p.rel.escalation.value],
    "rel.k.lease-ttl": [p.rel.leaseTtl.value],
    "rel.k.pm-root-cause": [`PM-${pad(root.pm, 3)}`, pad(root.migration, 4)],
    "rel.k.worker-count": [p.rel.workers.value],
    "data.k.status-enum": [p.data.openStatuses.value.length, ...p.data.openStatuses.value],
    "data.k.renamed-column": [
      p.data.softDelete.value.column,
      pad(p.data.softDelete.value.migration, 4),
    ],
    "data.k.retention-days": [p.data.retention.value],
    "data.k.country-mapping": [
      p.data.countryMapping.legacyColumn,
      p.data.countryMapping.legacy,
      p.data.countryMapping.iso,
    ],
    "data.k.attempts-columns": [...p.data.attempts.value],
    "data.k.note-column": [p.data.customsNote.value.chars],
    "data.k.lock-timeout": [p.data.lockTimeout.value],
    "int.k.rate-limit": [p.int.rateLimit.value],
    "int.k.api-version": [`v3.${p.int.apiVersion.value}`, `3.${p.int.apiVersion.value}`],
    "int.k.webhook-retry": [...p.int.webhookRetry.value],
    "int.k.batch-max": [p.int.batchMax.value],
    "int.k.country-format": typeof format.uk === "number" ? [`v3.${format.uk}`] : [],
    "int.k.vendor-timeout": [p.int.vendorTimeout.value],
    "int.k.note-limit": [p.int.noteLimit.value],
  };
}

type Allowance = {
  name: string;
  why: string;
  skips: (raw: Raw, path: string, world: World) => boolean;
};

const SEED_DATA = "data/seed-orders.jsonl";

/**
 * The only exceptions to the raw-value check, each named. A value an entry skips is still caught
 * as part of a needle (the full answer text) anywhere.
 */
export const FIXTURE_ALLOWLIST: readonly Allowance[] = [
  {
    name: "small-numbers",
    why: "numbers below 10 are loop bounds, indexes and padding everywhere in code; the IN-list, attempt and open-status counts are single digits",
    skips: (raw) => typeof raw === "number" && raw < 10,
  },
  {
    name: "migration-ids",
    why: "every migration 0001–0042 has a file, so a migration number alone points at nothing",
    skips: (raw, _path, world) =>
      typeof raw === "string" && world.params.data.migrations.some((m) => m.id === raw),
  },
  {
    name: "status-names",
    why: "the orders.status values are fixture code by design (ruling I1); which of them are open is written only in the KB",
    skips: (raw, _path, world) =>
      typeof raw === "string" && world.params.data.statuses.includes(raw),
  },
  {
    name: "uk-row",
    why: "the seed data holds exactly one 'UK' row, the row migration 0042 fails on (ruling P11)",
    skips: (raw, path) => raw === "UK" && path === SEED_DATA,
  },
  {
    name: "gb-code",
    why: "GB is an ISO code like any other in the fake vendor's accepted list, migration 0042's code list and the seed addresses",
    skips: (raw) => raw === "GB",
  },
  {
    name: "generic-columns",
    why: "id and order_id are column names that every order-related table has",
    skips: (raw) => raw === "id" || raw === "order_id",
  },
  {
    name: "seed-data-numbers",
    why: "the numbers in the seed data are random order data (amounts, weights, ids, dates), not settings",
    skips: (raw, path) => typeof raw === "number" && path === SEED_DATA,
  },
  {
    name: "simulation-knobs",
    why: "the numbers in tools/mix.js are the bases and ranges of simulated tool values and the hash's constants, not settings",
    skips: (raw, path) => typeof raw === "number" && path === "tools/mix.js",
  },
];

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A raw value as a whole token.
 * - A number must not follow a word character, a dot, a slash, a dash, or a colon that follows a
 *   digit (a clock time), nor run on into a digit, an underscore, a colon, a slash, a dash or a
 *   decimal. So `2024-05-12`, `T10:30:45`, `v3.11` and `60_000` hold no 12, 30, 45, 11 or 60, while
 *   `perMinute:600`, `"budget":300` and a glued unit (`300ms`) still count (M2).
 * - An identifier must not touch a word character; one ending in `_` is a prefix, so only its
 *   start is bounded (`ix_` in `ix_orders__status`).
 */
function tokenRe(raw: Raw): RegExp {
  if (typeof raw === "number") {
    return new RegExp(`(?<![\\w./-])(?<!\\d:)${raw}(?![\\d_:/-]|\\.\\d)`);
  }
  const tail = raw.endsWith("_") ? "" : "(?!\\w)";
  return new RegExp(`(?<!\\w)${escapeRe(raw)}${tail}`);
}

/**
 * Where the fixture gives away an answer; empty when it gives away none. It checks:
 * - every non-exempt T fact: its value and its evidence are written in no file;
 * - every K fact: its needles (value first) are written in no file, and none of its raw values
 *   (`kRawTokens`) is a token in any file, except as `FIXTURE_ALLOWLIST` names.
 */
export function fixtureLeaks(world: World, files: Map<string, string>): string[] {
  const out: string[] = [];
  const raw = kRawTokens(world);
  for (const f of world.facts) {
    if (f.kind === "tool") {
      if (f.exposure === "exempt") continue;
      for (const [path, text] of files) {
        if (text.includes(f.value)) out.push(`${f.id}: value "${f.value}" is in ${path}`);
        if (text.includes(f.evidence)) out.push(`${f.id}: evidence is in ${path}`);
      }
      continue;
    }
    for (const [path, text] of files) {
      for (const needle of f.needles) {
        if (text.includes(needle)) out.push(`${f.id}: needle "${needle}" is in ${path}`);
      }
      for (const value of raw[f.id] ?? []) {
        if (FIXTURE_ALLOWLIST.some((a) => a.skips(value, path, world))) continue;
        if (tokenRe(value).test(text)) out.push(`${f.id}: raw value ${value} is in ${path}`);
      }
    }
  }
  return out;
}
