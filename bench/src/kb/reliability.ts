import type { Fact } from "../core/types";
import { pad, postmortem } from "../world/world";
import {
  addDays,
  type DocSpec,
  docAt,
  docId,
  drawFiller,
  forbiddenValues,
  type KbBuilder,
  kFactsOf,
  localPath,
  plantFact,
  plantMentions,
  renderKb,
  sectionOf,
  sentenceCase,
} from "./compose";
import { BANKS, SLOTS, SUBJECTS } from "./phrases";

/**
 * The Reliability KB: postmortems PM-001..PM-040 (~6.2K tokens each), numbered in date order across
 * 2023–2025, each with the sections Summary, Impact, Timeline, Root cause and Action items. A
 * policy fact's home is a later postmortem's action item; its superseded value an earlier
 * postmortem's action item, whose status names the home; its near-duplicate another subject's.
 */

const PM_TOKENS = 6200;
const COUNT = 40;

/** Incident titles of the postmortems that set each policy. */
const POLICY_INCIDENTS: Record<string, { home: string; superseded: string; near: string }> = {
  "rel.k.retry-budget": {
    home: "Fulfilment retry storm after a carrier outage",
    superseded: "Fulfilment calls gave up during a carrier brownout",
    near: "Payment captures retried into a provider outage",
  },
  "rel.k.escalation-timeout": {
    home: "Unacknowledged page delayed the response to a checkout outage",
    superseded: "Paging gaps during the overnight rotation",
    near: "Major incident ran without a commander",
  },
  "rel.k.lease-ttl": {
    home: "Fulfilment leases expired mid-shipment",
    superseded: "Stuck fulfilment leases blocked the queue",
    near: "Inventory reservations held stock after failed checkouts",
  },
  "rel.k.worker-count": {
    home: "Fulfilment backlog during the seasonal peak",
    superseded: "Fulfilment workers exhausted database connections",
    near: "Label printing fell behind during a warehouse move",
  },
};

const OTHER_INCIDENTS = [
  "Checkout errors after a certificate rotation",
  "Order confirmations delayed by a broker failover",
  "Duplicate shipments after a lease token was reused",
  "Carrier gateway timeouts during the evening peak",
  "Export job stalled on a long transaction",
  "Payment provider callbacks backed up",
  "Search index fell behind after a schema change",
  "Admin console outage after a dependency upgrade",
  "Stale prices served from the cache cluster",
  "Pick lists missing items after a warehouse feed change",
  "Invoice generator produced duplicate invoices",
  "Queue consumer stuck after a broker upgrade",
  "Order API latency spike from a missing index",
  "Refunds delayed by a reconciliation job failure",
  "Label printer service outage in one warehouse",
  "Notification emails sent twice",
  "Database connections exhausted by a batch job",
  "Feature flag rollout broke returns",
  "Quote service errors from an expired credential",
  "Clock drift caused early lease expiry",
  "Partial outage of the order read model",
  "Tax rates applied to the wrong region",
  "Fulfilment worker crash loop after a deploy",
  "Inventory counts drifted after a failover",
  "Tracking updates stopped for one carrier",
  "Checkout slowed by a lock on orders",
  "Reporting replica fell hours behind",
  "Discount codes applied twice",
  "Shipment weights rounded incorrectly",
  "Order history page timed out for large customers",
];

/** How each home postmortem states its policy: dated, worded per fact (ruling I2). */
const HOME_LINE: Record<string, (date: string, evidence: string) => string> = {
  "rel.k.retry-budget": (date, ev) => `- Adopted in this review (${date}): ${ev}.`,
  "rel.k.escalation-timeout": (date, ev) => `- New paging rule from ${date}: ${ev}.`,
  "rel.k.lease-ttl": (date, ev) => `- Agreed setting, in force from ${date}: ${ev}.`,
  "rel.k.worker-count": (date, ev) => `- Capacity decision of ${date}: the ${ev}.`,
  "rel.k.pm-root-cause": (date, ev) => `Final finding of this review (${date}): ${ev}.`,
};

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const clock = (minutes: number) =>
  `${pad(Math.floor(minutes / 60) % 24, 2)}:${pad(minutes % 60, 2)}`;

export const buildReliabilityKb: KbBuilder = (world, rng) => {
  const s = "reliability";
  const bank = BANKS[s];
  const slots = SLOTS[s];
  const forbidden = forbiddenValues(world);
  const facts = kFactsOf(world, s);
  const local = (path: string | null) => localPath(s, path ?? "");
  const cause = world.params.rel.rootCause;

  const dates = rng.fork("dates");
  const dateOf = new Map(
    range(1, COUNT).map((n) => [
      postmortem(n),
      addDays("2023-01-09", (n - 1) * 26 + dates.int(0, 12)),
    ]),
  );
  const date = (path: string | null) => dateOf.get(path ?? "") ?? "";

  // Titles and statuses: the postmortems a fact lives in are about its subject.
  const title = new Map<string, string>();
  const status = new Map<string, string>();
  const supersedes = new Map<string, string>();
  for (const f of facts) {
    const policy = POLICY_INCIDENTS[f.id];
    const home = f.home ?? "";
    title.set(home, policy ? policy.home : capitalized(cause.incident));
    for (const d of f.distractors) {
      if (d.kind === "superseded") {
        title.set(
          d.file,
          policy ? policy.superseded : `${capitalized(cause.incident)} (preliminary review)`,
        );
        status.set(d.file, `Superseded by ${docId(home)}`);
        supersedes.set(home, docId(d.file));
      } else if (d.kind === "near-duplicate") {
        title.set(d.file, policy ? policy.near : capitalized(cause.nearDuplicateIncident));
      } else {
        throw new Error(`${f.id}: the reliability KB has no place for a ${d.kind} distractor`);
      }
    }
  }
  const spare = rng.fork("incidents").shuffle(OTHER_INCIDENTS);
  // The final, preliminary and near-duplicate reviews of the rename incident tell only the
  // schema-migration story (ruling I1).
  const rootCause = world.fact("rel.k.pm-root-cause");
  const storyPages = new Set([rootCause.home ?? "", ...rootCause.distractors.map((d) => d.file)]);

  const docs: DocSpec[] = range(1, COUNT).map((n) => {
    const path = postmortem(n);
    const r = rng.fork(`meta/${path}`);
    const id = `PM-${pad(n, 3)}`;
    const incident = title.get(path) ?? spare.shift();
    if (!incident) throw new Error("too few incident titles");
    const state = status.get(path) ?? "Final";
    const story = storyPages.has(path);
    // The timeline: a seeded, ordered subset of the bank's incident-ordered entries.
    const steps = story ? bank["Migration timeline"] : bank.timeline;
    const picked = range(1, steps.length - 2).filter(() => r.next() < 0.4);
    let minute = r.int(0, 23 * 60);
    // One incident: the same component, alert, team and change throughout its timeline.
    const one = (name: string) => [r.pick(slots[name])];
    const incidentSlots = {
      ...slots,
      component: one("component"),
      alert: one("alert"),
      team: one("team"),
      change: one("change"),
    };
    const timeline = [0, ...picked, steps.length - 1].map((i) => {
      minute += r.int(2, 25);
      const text = sentenceCase(
        drawFiller([steps[i]], { slots: incidentSlots, rng: r, forbidden }),
      );
      return `- ${clock(minute)} UTC: ${text}`;
    });
    const [lead, second] = r.shuffle(slots.role);
    const meta: Array<[string, string]> = [
      ["Date", date(path)],
      ["Severity", r.pick(["SEV-1", "SEV-2", "SEV-2", "SEV-3"])],
      ["Status", state],
      ["Services", r.shuffle(slots.component).slice(0, 2).join(", ")],
      ["Duration", `${r.int(0, 5)} h ${pad(r.int(1, 11) * 5, 2)} min`],
      ["Authors", `${lead}, ${second}`],
    ];
    const old = supersedes.get(path);
    if (old) meta.push(["Supersedes", old]);
    return {
      path: localPath(s, path),
      title: `${id}: ${incident}`,
      description: `${id}, ${incident}. ${state}, ${date(path)}.`,
      meta,
      sections: story
        ? [
            { heading: "Summary", planted: [], bank: "Migration summary" },
            { heading: "Impact", planted: [], bank: "Migration impact", weight: 0.8 },
            { heading: "Timeline", planted: [], lead: timeline.join("\n"), weight: 0 },
            { heading: "Root cause", planted: [], bank: "Root cause review", weight: 0.6 },
            {
              heading: "Contributing factors",
              planted: [],
              bank: "Migration factors",
              level: 3,
              weight: 0.5,
            },
            { heading: "Action items", planted: [], bank: "Migration actions", weight: 0.7 },
          ]
        : [
            { heading: "Summary", planted: [] },
            { heading: "Impact", planted: [], weight: 0.8 },
            { heading: "Timeline", planted: [], lead: timeline.join("\n"), weight: 0.4 },
            { heading: "Root cause", planted: [], weight: 1.2 },
            { heading: "Contributing factors", planted: [], level: 3, weight: 0.6 },
            { heading: "Action items", planted: [] },
          ],
      targetTokens: PM_TOKENS,
    };
  });

  for (const f of facts) {
    const homeId = docId(f.home ?? "");
    const home = docAt(docs, local(f.home));
    const subject = SUBJECTS[f.id] ?? [];
    if (f.id === "rel.k.pm-root-cause") plantRootCause(f, subject);
    else {
      const homeLine = HOME_LINE[f.id];
      if (!homeLine) throw new Error(`${f.id}: no home wording in the reliability KB`);
      plantFact(sectionOf(home, "Action items"), homeLine(date(f.home), f.evidence), subject);
      for (const d of f.distractors) {
        const items = sectionOf(docAt(docs, local(d.file)), "Action items");
        plantFact(
          items,
          d.kind === "superseded"
            ? `- As of ${date(d.file)} (superseded by ${homeId}): ${d.evidence}.`
            : `- Set in this review: ${d.evidence}.`,
          subject,
        );
      }
    }
    const old = supersedes.get(f.home ?? "");
    if (old) {
      sectionOf(home, "Summary").planted.unshift(
        f.id === "rel.k.pm-root-cause"
          ? `This review reopens the incident first written up in ${old}, after it recurred.`
          : `This review revisits the policy set in ${old}.`,
      );
    }
  }

  function plantRootCause(f: Fact, subject: readonly string[]): void {
    const homeId = docId(f.home ?? "");
    // Each review names its incident verbatim, as the bench questions quote it.
    sectionOf(docAt(docs, local(f.home)), "Summary").planted.push(
      `This is the final review of the incident "${cause.incident}".`,
    );
    const rootSection = sectionOf(docAt(docs, local(f.home)), "Root cause");
    plantFact(rootSection, HOME_LINE[f.id](date(f.home), f.evidence), subject);
    rootSection.planted.push(
      "Code that still read the old column name stopped excluding soft-deleted orders, so they went back into the fulfilment flow.",
    );
    for (const d of f.distractors) {
      const doc = docAt(docs, local(d.file));
      const section = sectionOf(doc, "Root cause");
      sectionOf(doc, "Summary").planted.push(
        d.kind === "superseded"
          ? `This is a preliminary review of the incident "${cause.incident}".`
          : `This review covers the incident "${cause.nearDuplicateIncident}".`,
      );
      if (d.kind === "superseded") {
        plantFact(
          section,
          `As of the preliminary review (${date(d.file)}), superseded by ${homeId}: ${d.evidence}.`,
          subject,
        );
      } else {
        plantFact(section, `Confirmed in this review: ${d.evidence}.`, subject);
        section.planted.push(
          "Code that still read the old column name stopped excluding deleted customers.",
        );
      }
    }
  }

  // The root-cause keyword heads a section of every postmortem; the policies get mentions.
  plantMentions(
    docs.filter((d) => !storyPages.has(`kb/${s}/${d.path}`)),
    facts.filter((f) => f.id !== "rel.k.pm-root-cause"),
    s,
    { templates: bank.mention, slots, rng: rng.fork("mentions"), forbidden },
  );

  return renderKb({
    title: "Reliability knowledge base",
    intro: [
      "Incident postmortems of the Quillmark order service, PM-001 to PM-040, numbered in date order from 2023 to 2025.",
      "A postmortem whose status reads 'Superseded by' was replaced by the review it names; that review lists it under 'Supersedes'.",
      "Policies such as retry budgets, lease TTLs and escalation times are set in the action items.",
    ].join(" "),
    docs,
    bank,
    slots,
    rng: rng.fork("compose"),
    forbidden,
  });
};
