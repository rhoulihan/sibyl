import type { Distractor, Fact } from "../core/types";
import { apiReference, changelog } from "../world/world";
import {
  addDays,
  type DocSection,
  type DocSpec,
  docAt,
  forbiddenValues,
  type KbBuilder,
  kFactsOf,
  localPath,
  plantFact,
  plantMentions,
  renderKb,
  sectionOf,
} from "./compose";
import { BANKS, SLOTS, SUBJECTS } from "./phrases";

/**
 * The Integrations KB: our mirror of the Ferrolink API reference, one page per resource (18, ~8K
 * tokens each), and the Ferrolink changelog v3.0..v3.11 (~8.5K each). Reference pages state the
 * values in force as of the latest version; a changelog entry states a value as of its release
 * and, once it changed, the release that superseded it. Examples use placeholders only.
 */

const REFERENCE_TOKENS = 8000;
const CHANGELOG_TOKENS = 8500;
const BASE_URL = "https://api.ferrolink.example/v3";

/** Request fields of each resource, after the common ones. */
const RESOURCE_FIELDS: Record<string, string[]> = {
  addresses: ["line1", "city", "postal_code", "country_code"],
  batches: ["shipments", "label_format", "callback_url"],
  cancellations: ["shipment_id", "reason"],
  carriers: ["code", "services", "regions"],
  customs: ["contents_type", "customs_note", "origin_country", "hs_code"],
  documents: ["shipment_id", "kind", "format"],
  events: ["type", "occurred_at", "resource_id"],
  invoices: ["period", "currency", "total"],
  labels: ["shipment_id", "format", "size"],
  manifests: ["carrier_code", "pickup_date", "shipment_ids"],
  pickups: ["address_id", "window_start", "window_end"],
  quotes: ["origin", "destination", "parcels", "service_level"],
  rates: ["carrier_code", "service_level", "zone"],
  returns: ["shipment_id", "reason", "label_format"],
  shipments: ["quote_id", "reference", "delivery_instructions", "parcels"],
  tracking: ["tracking_number", "status", "checkpoints"],
  webhooks: ["url", "events", "signature_header"],
  zones: ["code", "countries", "surcharge"],
};
/** Resources that can only be read. */
const READ_ONLY = new Set(["carriers", "events", "rates", "tracking", "zones"]);
const ARRAYS = new Set([
  "shipments",
  "services",
  "regions",
  "shipment_ids",
  "countries",
  "checkpoints",
  "events",
  "parcels",
]);
const NUMBERS = new Set(["total", "surcharge"]);
const ERRORS: Array<[string, string, string]> = [
  ["400", "invalid_request", "The request is malformed; fix it before retrying."],
  ["401", "unauthenticated", "The API key is missing or not valid."],
  ["404", "not_found", "No such object in this account."],
  ["409", "conflict", "The idempotency key was used with a different body."],
  ["422", "validation_failed", "One or more fields failed validation; see details."],
  ["429", "rate_limited", "Too many requests; wait for Retry-After before retrying."],
  ["503", "unavailable", "Ferrolink or a carrier is unavailable; retry later."],
];

function fieldType(f: string): string {
  if (ARRAYS.has(f)) return "array";
  if (NUMBERS.has(f)) return "number";
  if (f.endsWith("_at") || f.endsWith("_date") || f.startsWith("window_"))
    return "string (ISO 8601)";
  return "string";
}

function endpoints(r: string): string {
  const rows = [
    `| GET | /v3/${r} | List objects, newest first. |`,
    `| GET | /v3/${r}/<id> | Retrieve one object. |`,
  ];
  if (!READ_ONLY.has(r)) {
    rows.splice(1, 0, `| POST | /v3/${r} | Create an object. |`);
    rows.push(`| PATCH | /v3/${r}/<id> | Update the fields you send. |`);
  }
  if (r === "labels")
    rows.push("| POST | /v3/labels/batch | Create labels in one batch request. |");
  return ["| Method | Path | Description |", "|---|---|---|", ...rows].join("\n");
}

function fieldTable(r: string): string {
  const fields = RESOURCE_FIELDS[r];
  if (!fields) throw new Error(`no fields for resource ${r}`);
  const rows = fields.map(
    (f, i) =>
      `| ${f} | ${fieldType(f)} | ${i === 0 ? "yes" : "no"} | The ${f.replace(/_/g, " ")}. |`,
  );
  return [
    "| Field | Type | Required | Description |",
    "|---|---|---|---|",
    "| id | string | read-only | Identifier set by Ferrolink. |",
    ...rows,
    "| metadata | object | no | Your own string keys and values. |",
    "| created_at | string (ISO 8601) | read-only | When the object was created. |",
  ].join("\n");
}

function example(r: string, latest: number): string {
  const [a, b] = RESOURCE_FIELDS[r] ?? [];
  const request = READ_ONLY.has(r)
    ? [`curl ${BASE_URL}/${r}?page_size=20 \\`, `  -H "Authorization: Bearer <your-api-key>" \\`]
    : [
        `curl -X POST ${BASE_URL}/${r} \\`,
        `  -H "Authorization: Bearer <your-api-key>" \\`,
        `  -H "Idempotency-Key: <unique-key>" \\`,
        `  -H "Content-Type: application/json" \\`,
      ];
  request.push(`  -H "Ferrolink-Version: 3.${latest}"`);
  if (!READ_ONLY.has(r)) {
    request[request.length - 1] += " \\";
    request.push(`  -d '{"${a}": "<${a}>", "${b}": "<${b}>"}'`);
  }
  const response = [
    "{",
    `  "id": "<${r}-id>",`,
    `  "${a}": "<${a}>",`,
    `  "created_at": "2025-06-02T10:15:00Z"`,
    "}",
  ];
  return ["```bash", ...request, "```", "", "Response:", "", "```json", ...response, "```"].join(
    "\n",
  );
}

function errorTable(): string {
  const rows = ERRORS.map(([status, code, meaning]) => `| ${status} | ${code} | ${meaning} |`);
  return ["| Status | Code | Meaning |", "|---|---|---|", ...rows].join("\n");
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const minorOf = (path: string) => Number(/changelog\/v3\.(\d+)\.md$/.exec(path)?.[1] ?? Number.NaN);

/** How a reference-page fact is worded, and what the changelog says when its value changes. */
const REFERENCE_FACTS: Record<
  string,
  { clause: (ev: string) => string; change: string; noun: string }
> = {
  "int.k.webhook-retry": {
    clause: (ev) => ev,
    change: "the retry schedule for failed webhook deliveries",
    noun: "schedule",
  },
  "int.k.batch-max": {
    clause: (ev) => `POST /v3/batches ${ev}`,
    change: "the largest batch request that POST /v3/batches accepts",
    noun: "limit",
  },
  "int.k.country-format": {
    clause: (ev) => ev,
    change: "the validation of country codes",
    noun: "rule",
  },
  "int.k.vendor-timeout": {
    clause: (ev) => ev,
    change: "the timeout of quote requests",
    noun: "timeout",
  },
  "int.k.note-limit": {
    clause: (ev) => ev,
    change: "the size limit of customs_note",
    noun: "limit",
  },
};

/**
 * How each home states its value: dated by version and worded per fact, so no fixed phrase marks
 * the answers (ruling I2). `v` is the version: the latest for reference pages, the release for
 * changelog homes.
 */
const HOME_LINE: Record<string, (v: string, text: string) => string> = {
  "int.k.webhook-retry": (v, t) => `Effective ${v}: ${t}.`,
  "int.k.batch-max": (v, t) => `In ${v}, ${t}.`,
  "int.k.country-format": (v, t) => `Validation rule, ${v}: ${t}.`,
  "int.k.vendor-timeout": (v, t) => `Timeout documented for ${v}: ${t}.`,
  "int.k.note-limit": (v, t) => `Size limit, ${v}: ${t}.`,
  "int.k.rate-limit": (v, t) => `- New limit from ${v} on: ${t}.`,
  "int.k.api-version": (v, t) => `This release, ${v}: ${t}.`,
};

/** A near-duplicate's sentence on a reference page. */
function nearSentence(f: Fact, d: Distractor): string {
  if (f.id === "int.k.batch-max") return `For comparison, POST /v3/labels/batch ${d.evidence}.`;
  if (f.id === "int.k.country-format") return `For customs declarations, ${d.evidence}.`;
  if (f.id === "int.k.api-version") return `For early access only, ${d.evidence}.`;
  return `For comparison, ${d.evidence}.`;
}

export const buildIntegrationsKb: KbBuilder = (world, rng) => {
  const s = "integrations";
  const p = world.params.int;
  const bank = BANKS[s];
  const slots = SLOTS[s];
  const forbidden = forbiddenValues(world);
  const facts = kFactsOf(world, s);
  const local = (path: string | null) => localPath(s, path ?? "");
  const latest = p.latestMinor;

  const reference: DocSpec[] = p.resources.map((r) => {
    const meta = rng.fork(`meta/${apiReference(r)}`);
    return {
      // The page's own resource is "this resource"; {resource} names the others.
      slots: { resource: p.resources.filter((x) => x !== r) },
      path: localPath(s, apiReference(r)),
      title: `Ferrolink API reference: ${r}`,
      description: `Ferrolink API reference for ${r}, with our integration notes.`,
      meta: [
        ["Resource", r],
        ["Reference version", `v3.${latest}`],
        ["Base URL", BASE_URL],
        ["Mirrored by", meta.pick(slots.team)],
      ],
      sections: [
        { heading: "Overview", planted: [], weight: 0.7 },
        { heading: "Endpoints", planted: [], lead: endpoints(r), weight: 0.5 },
        { heading: "Request fields", planted: [], lead: fieldTable(r) },
        { heading: "Examples", planted: [], lead: example(r, latest), weight: 0.4 },
        { heading: "Errors", planted: [], lead: errorTable() },
        { heading: "Limits and behaviour", planted: [] },
        { heading: "Notes", planted: [], weight: 0.6 },
      ],
      targetTokens: REFERENCE_TOKENS,
    };
  });

  const dates = rng.fork("dates");
  const released = range(0, latest).map((n) => addDays("2023-01-16", n * 95 + dates.int(0, 10)));
  const changelogs: DocSpec[] = range(0, latest).map((n) => {
    const meta = rng.fork(`meta/${changelog(n)}`);
    return {
      path: localPath(s, changelog(n)),
      title: `Ferrolink changelog: v3.${n}`,
      description: `Ferrolink release notes for v3.${n} (${released[n]}).`,
      meta: [
        ["Release", `v3.${n}`],
        ["Released", released[n]],
        ["Header value", `Ferrolink-Version: 3.${n}`],
        ["Mirrored by", meta.pick(slots.team)],
      ],
      sections: [
        { heading: "Highlights", planted: [], weight: 0.4 },
        { heading: "Added", planted: [] },
        { heading: "Changed", planted: [] },
        { heading: "Deprecated", planted: [], weight: 0.4 },
        { heading: "Fixed", planted: [] },
        { heading: "Known issues", planted: [], weight: 0.4 },
        { heading: "Upgrade notes", planted: [], weight: 0.5 },
      ],
      targetTokens: CHANGELOG_TOKENS,
    };
  });

  const docs = [...reference, ...changelogs];
  const section = (path: string, heading: string): DocSection =>
    sectionOf(docAt(docs, local(path)), heading);
  const plantRng = rng.fork("plant");

  for (const f of facts) {
    const home = local(f.home);
    const ref = REFERENCE_FACTS[f.id];
    const subject = SUBJECTS[f.id] ?? [];
    const homeLine = HOME_LINE[f.id];
    if (!homeLine) throw new Error(`${f.id}: no home wording in the integrations KB`);
    if (ref) {
      // In force in the latest version; each older value is dated and names the release that
      // replaced it, and that release's changelog says it changed.
      plantFact(
        section(f.home ?? "", "Limits and behaviour"),
        homeLine(`v3.${latest}`, ref.clause(f.evidence)),
        subject,
      );
      for (const d of f.distractors) {
        if (d.kind === "near-duplicate") {
          plantFact(section(d.file, "Limits and behaviour"), nearSentence(f, d), subject);
          continue;
        }
        const at = minorOf(d.file);
        const since = p.countryFormat.value.uk;
        const by =
          f.id === "int.k.country-format" && typeof since === "number"
            ? since
            : plantRng.int(at + 1, latest);
        if (!(by > at)) throw new Error(`${f.id}: v3.${at} has no later release`);
        plantFact(
          section(d.file, "Changed"),
          `- As of v3.${at} (superseded in v3.${by}; see ${home}): ${ref.clause(d.evidence)}.`,
          subject,
        );
        section(changelog(by), "Changed").planted.push(
          `- Changed ${ref.change}; ${home} gives the ${ref.noun} in force.`,
        );
      }
    } else if (f.id === "int.k.rate-limit") {
      // Every rate limit lives in the changelog; each value names the release that replaced it.
      const stated = [
        { file: f.home ?? "", evidence: f.evidence },
        ...f.distractors.map((d) => ({ file: d.file, evidence: d.evidence })),
      ].sort((a, b) => minorOf(a.file) - minorOf(b.file));
      const last = minorOf(f.home ?? "");
      if (minorOf(stated[stated.length - 1].file) !== last) {
        throw new Error(`${f.id}: the home is not the latest rate limit`);
      }
      stated.forEach((x, i) => {
        const at = minorOf(x.file);
        plantFact(
          section(x.file, "Changed"),
          at === last
            ? homeLine(`v3.${at}`, x.evidence)
            : `- As of v3.${at} (superseded in v3.${minorOf(stated[i + 1].file)}): ${x.evidence}.`,
          subject,
        );
      });
      if (last < latest) {
        section(changelog(latest), "Upgrade notes").planted.push(
          `The rate limit is unchanged since v3.${last}.`,
        );
      }
    } else if (f.id === "int.k.api-version") {
      plantFact(
        section(f.home ?? "", "Highlights"),
        homeLine(`v3.${minorOf(f.home ?? "")}`, f.evidence),
        subject,
      );
      for (const d of f.distractors) {
        if (d.kind === "near-duplicate") {
          plantFact(section(d.file, "Notes"), nearSentence(f, d), subject);
        } else {
          const at = minorOf(d.file);
          plantFact(
            section(d.file, "Highlights"),
            `As of v3.${at} (superseded by v3.${minorOf(f.home ?? "")}): ${d.evidence}.`,
            subject,
          );
        }
      }
    } else {
      throw new Error(`${f.id}: no place in the integrations KB`);
    }
  }

  plantMentions(docs, facts, s, {
    templates: bank.mention,
    slots,
    rng: rng.fork("mentions"),
    forbidden,
  });

  return renderKb({
    title: "Integrations knowledge base",
    intro: [
      "Our mirror of the Ferrolink shipping API reference (one page per resource) and the Ferrolink changelog, v3.0 to",
      `v3.${latest}, with Quillmark's integration notes. The reference pages give the values in force in the latest`,
      "version; each changelog gives what changed in its release, and older values name the release that replaced them.",
      "Examples use placeholders such as <your-api-key>.",
    ].join(" "),
    docs,
    bank,
    slots,
    rng: rng.fork("compose"),
    forbidden,
  });
};
