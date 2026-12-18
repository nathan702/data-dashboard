import type { HubspotCompany, HubspotLink, HubspotProgram } from "../sources/hubspot.js";
import type { ContactSource, PersonKind } from "../types.js";
import type { BuildResult, FamilyLink, PreviousIds, Stat } from "./build.js";

/**
 * HubSpot in the build (PR 10b). Pure: no I/O.
 *
 * - familyLinksFrom: the ingest's parent_of links as build input.
 * - previewHubspot: what HubSpot changes, by comparing a build without it
 *   (base) with one that has it (trial). Counts, and a list of the people,
 *   households and links to check; names are the build's own (admins only).
 * - hubspotPersonItems: programs, schools, the waiver date and job title of
 *   each person of the latest build, for the person page.
 */

export function familyLinksFrom(links: Array<Pick<HubspotLink, "contactId" | "toId" | "relation">>): FamilyLink[] {
  return links.filter((l) => l.relation === "parent_of").map((l) => ({ parent: `hubspot:${l.contactId}`, child: `hubspot:${l.toId}` }));
}

export type HubspotPreviewKind =
  | "joins_person"
  | "bridges_people"
  | "new_person"
  | "joins_household"
  | "bridges_households"
  | "new_household"
  | "guarded_parent"
  | "refused_link"
  | "backwards_link";

export const HUBSPOT_PREVIEW_KINDS: HubspotPreviewKind[] = [
  "joins_person", "bridges_people", "new_person", "joins_household", "bridges_households", "new_household", "guarded_parent", "refused_link", "backwards_link",
];

export interface HubspotPreviewItem {
  itemKind: HubspotPreviewKind;
  /** joins_person: the rule that joined them; refused_link: why. */
  rule: string | null;
  /** HubSpot contact ids (the source's own) concerned. */
  hubspotIds: string[];
  /** The first HubSpot record's name and kind, as HubSpot has them. */
  hubspotName: string | null;
  hubspotKind: PersonKind | null;
  /** The person or household of the live build without HubSpot, when there is one. */
  personId: string | null;
  personName: string | null;
  householdId: string | null;
  householdLabel: string | null;
  /** bridges_*: how many existing people or households become one; guarded_parent: children; joins_household: HubSpot people added. */
  n: number | null;
}

export interface HubspotPreview {
  stats: Stat[];
  items: HubspotPreviewItem[];
}

/** At most this many items of one kind are kept (the counts are always whole). */
export const PREVIEW_ITEMS_PER_KIND = 500;

const nameOf = (first: string | null | undefined, last: string | null | undefined) => [first, last].filter(Boolean).join(" ") || null;
const PERSON_RULES = new Set(["email", "phone_name", "address_name", "child_camper"]);

export function previewHubspot(base: BuildResult, trial: BuildResult): HubspotPreview {
  const stats: Stat[] = [];
  const stat = (metric: string, dimension: string, value: number) => stats.push({ metric, dimension, value });
  const items: HubspotPreviewItem[] = [];
  const perKind = new Map<HubspotPreviewKind, number>();
  const add = (item: HubspotPreviewItem) => {
    const n = (perKind.get(item.itemKind) ?? 0) + 1;
    perKind.set(item.itemKind, n);
    if (n <= PREVIEW_ITEMS_PER_KIND) items.push(item);
  };
  const key = (r: { source: ContactSource; sourceId: string }) => `${r.source}:${r.sourceId}`;
  const baseRec = new Map(base.sourceRecords.map((r) => [key(r), r]));
  const trialRec = new Map(trial.sourceRecords.map((r) => [key(r), r]));
  const basePeople = new Map(base.people.map((p) => [p.personId, p]));
  const baseHouseholds = new Map(base.households.map((h) => [h.householdId, h]));
  const trialPeople = new Map(trial.people.map((p) => [p.personId, p]));
  const isHs = (k: string) => k.startsWith("hubspot:");
  const hsRecords = trial.sourceRecords.filter((r) => r.source === "hubspot");
  const hsName = (k: string) => {
    const r = trialRec.get(k);
    return r ? nameOf(r.firstName, r.lastName) : null;
  };
  const hsKind = (k: string) => trialRec.get(k)?.kind ?? null;
  const idOf = (k: string) => k.slice("hubspot:".length);

  for (const kind of ["guardian", "participant", "customer", "org_contact"] as const) stat("hubspot_records", kind, hsRecords.filter((r) => r.kind === kind).length);
  stat("hubspot_records", "total", hsRecords.length);

  // People: each trial person with a HubSpot record.
  const recordsOfPerson = new Map<string, string[]>();
  for (const r of trial.sourceRecords) {
    const list = recordsOfPerson.get(r.personId);
    if (list) list.push(key(r));
    else recordsOfPerson.set(r.personId, [key(r)]);
  }
  const ruleOf = new Map<string, string>();
  for (const l of trial.links) {
    if (l.blocked || !PERSON_RULES.has(l.rule)) continue;
    if (isHs(l.a) !== isHs(l.b)) {
      const hs = isHs(l.a) ? l.a : l.b;
      if (!ruleOf.has(hs)) ruleOf.set(hs, l.rule);
    }
  }
  const joinedBy = new Map<string, number>();
  let joined = 0;
  let bridges = 0;
  let newPeople = 0;
  for (const [, keys] of recordsOfPerson) {
    const hs = keys.filter(isHs);
    if (!hs.length) continue;
    const existing = [...new Set(keys.filter((k) => !isHs(k)).map((k) => baseRec.get(k)?.personId).filter((x): x is string => !!x))];
    const first = existing[0] ? basePeople.get(existing[0]) : undefined;
    const item = {
      hubspotIds: hs.map(idOf), hubspotName: hsName(hs[0]!), hubspotKind: hsKind(hs[0]!),
      personId: first?.personId ?? null, personName: first ? nameOf(first.firstName, first.lastName) : null, householdId: first?.householdIds[0] ?? null,
      householdLabel: first?.householdIds[0] ? (baseHouseholds.get(first.householdIds[0])?.label ?? null) : null,
    };
    if (!existing.length) {
      newPeople++;
      add({ itemKind: "new_person", rule: null, n: null, ...item });
      continue;
    }
    joined++;
    const rule = hs.map((k) => ruleOf.get(k)).find(Boolean) ?? "email";
    joinedBy.set(rule, (joinedBy.get(rule) ?? 0) + 1);
    add({ itemKind: "joins_person", rule, n: existing.length, ...item });
    if (existing.length > 1) {
      bridges++;
      add({ itemKind: "bridges_people", rule, n: existing.length, ...item });
    }
  }
  stat("people", "join_existing", joined);
  stat("people", "new", newPeople);
  stat("people", "bridge_existing", bridges);
  for (const rule of PERSON_RULES) stat("joined_by", rule, joinedBy.get(rule) ?? 0);

  // Households: each trial household with a HubSpot person.
  const recordsOfHousehold = new Map<string, string[]>();
  for (const r of trial.sourceRecords)
    for (const h of r.householdIds) {
      const list = recordsOfHousehold.get(h);
      if (list) list.push(key(r));
      else recordsOfHousehold.set(h, [key(r)]);
    }
  let hhJoined = 0;
  let hhBridges = 0;
  let hhNew = 0;
  for (const [, keys] of recordsOfHousehold) {
    const hs = keys.filter(isHs);
    if (!hs.length) continue;
    const existing = [...new Set(keys.filter((k) => !isHs(k)).flatMap((k) => baseRec.get(k)?.householdIds ?? []))];
    const hsPeople = new Set(hs.map((k) => trialRec.get(k)!.personId).filter((p) => !(recordsOfPerson.get(p) ?? []).some((k) => !isHs(k))));
    const first = existing[0] ? baseHouseholds.get(existing[0]) : undefined;
    const item = {
      rule: null, hubspotIds: hs.map(idOf), hubspotName: hsName(hs[0]!), hubspotKind: hsKind(hs[0]!), personId: null, personName: null,
      householdId: first?.householdId ?? null, householdLabel: first?.label ?? null,
    };
    if (!existing.length) {
      hhNew++;
      add({ itemKind: "new_household", n: hsPeople.size, ...item });
      continue;
    }
    if (hsPeople.size) {
      hhJoined++;
      add({ itemKind: "joins_household", n: hsPeople.size, ...item });
    }
    if (existing.length > 1) {
      hhBridges++;
      add({ itemKind: "bridges_households", n: existing.length, ...item });
    }
  }
  stat("households", "gain_people", hhJoined);
  stat("households", "new", hhNew);
  stat("households", "bridge_existing", hhBridges);

  // Family links: guarded parents, refused links, and links that look the wrong way round.
  const childrenOf = new Map<string, string[]>();
  for (const l of trial.familyLinks) if (l.status === "guarded") childrenOf.set(l.parent, [...(childrenOf.get(l.parent) ?? []), l.child]);
  for (const [parent, children] of childrenOf)
    add({ itemKind: "guarded_parent", rule: null, hubspotIds: [idOf(parent)], hubspotName: hsName(parent), hubspotKind: hsKind(parent), personId: null, personName: null, householdId: null, householdLabel: null, n: children.length });
  let backwards = 0;
  for (const l of trial.familyLinks) {
    if (l.status === "refused")
      add({ itemKind: "refused_link", rule: "too_many_last_names", hubspotIds: [idOf(l.parent), idOf(l.child)], hubspotName: hsName(l.parent), hubspotKind: hsKind(l.parent), personId: null, personName: hsName(l.child), householdId: null, householdLabel: null, n: null });
    if (l.status === "missing" || l.status === "guarded") continue;
    // The "parent" is a Campminder camper, the "child" a Campminder parent, or born later.
    const pr = trialRec.get(l.parent);
    const cr = trialRec.get(l.child);
    const pp = pr ? trialPeople.get(pr.personId) : undefined;
    const cp = cr ? trialPeople.get(cr.personId) : undefined;
    // Kinds from the other sources only: HubSpot's own kinds come from these same labels.
    const kindsOf = (personId: string | undefined) => (personId ? (recordsOfPerson.get(personId) ?? []).filter((k) => !isHs(k)).map((k) => trialRec.get(k)?.kind) : []);
    const born = pp?.birthYear && cp?.birthYear ? pp.birthYear > cp.birthYear : false;
    if (kindsOf(pr?.personId).includes("camper") || kindsOf(cr?.personId).includes("guardian") || born) {
      backwards++;
      add({ itemKind: "backwards_link", rule: null, hubspotIds: [idOf(l.parent), idOf(l.child)], hubspotName: hsName(l.parent), hubspotKind: hsKind(l.parent), personId: null, personName: hsName(l.child), householdId: null, householdLabel: null, n: null });
    }
  }
  for (const s of ["joined", "same_household", "guarded", "refused", "missing"]) stat("family_links", s, trial.familyLinks.filter((l) => l.status === s).length);
  stat("family_links", "looks_backwards", backwards);
  stat("family_links", "guarded_parents", childrenOf.size);

  // Ids of people and households that exist today which would change.
  let personIds = 0;
  let householdIds = 0;
  for (const [k, r] of baseRec) {
    const t = trialRec.get(k);
    if (!t) continue;
    if (t.personId !== r.personId) personIds++;
    if (t.householdIds.join(",") !== r.householdIds.join(",")) householdIds++;
  }
  stat("existing_records_changing", "person_id", personIds);
  stat("existing_records_changing", "household_ids", householdIds);
  stat("total", "people_before", base.people.length);
  stat("total", "people_after", trial.people.length);
  stat("total", "households_before", base.households.length);
  stat("total", "households_after", trial.households.length);
  for (const k of HUBSPOT_PREVIEW_KINDS) stat("items", k, perKind.get(k) ?? 0);
  return { stats, items };
}

/** What the person page shows of HubSpot. */
export type PersonHubspotKind = "program" | "signer_only" | "company" | "waiver" | "job_title";

export interface PersonHubspotItem {
  personId: string;
  itemKind: PersonHubspotKind;
  /** The program's or school's name, or the job title. */
  itemName: string | null;
  /** The program's date, or the date the waiver contact was added to HubSpot (Eastern). */
  itemDate: string | null;
}

/** The HubSpot contact facts the person page needs (raw_contacts.hubspot). */
export interface HubspotFact {
  contactId: string;
  kind: PersonKind;
  addedAt: string | null;
  jobTitle: string | null;
}

export interface HubspotPersonInput {
  facts: HubspotFact[];
  links: Array<Pick<HubspotLink, "contactId" | "toType" | "toId" | "relation">>;
  companies: HubspotCompany[];
  programs: HubspotProgram[];
}

const easternDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const day = (iso: string | null) => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? easternDay.format(new Date(t)) : null;
};

/**
 * The HubSpot items of each person of the latest build (`previous`: its ids by
 * record). A HubSpot record not in the build (HubSpot off, or removed) adds
 * nothing. Waiver: a waiver participant's date added to HubSpot.
 */
export function hubspotPersonItems(previous: Map<string, PreviousIds>, input: HubspotPersonInput): PersonHubspotItem[] {
  const companies = new Map(input.companies.map((c) => [c.companyId, c]));
  const programs = new Map(input.programs.map((p) => [p.dealId, p]));
  const out: PersonHubspotItem[] = [];
  const seen = new Set<string>();
  const push = (item: PersonHubspotItem) => {
    const k = `${item.personId}|${item.itemKind}|${item.itemName}|${item.itemDate}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(item);
  };
  for (const f of input.facts) {
    const personId = previous.get(`hubspot:${f.contactId}`)?.personId;
    if (!personId) continue;
    if (f.kind === "participant" && f.addedAt) push({ personId, itemKind: "waiver", itemName: null, itemDate: day(f.addedAt) });
    if (f.kind === "org_contact" && f.jobTitle) push({ personId, itemKind: "job_title", itemName: f.jobTitle, itemDate: null });
  }
  for (const l of input.links) {
    const personId = previous.get(`hubspot:${l.contactId}`)?.personId;
    if (!personId) continue;
    if (l.relation === "company") {
      const c = companies.get(l.toId);
      if (c?.name) push({ personId, itemKind: "company", itemName: c.name, itemDate: null });
    } else if (l.relation === "program" || l.relation === "signer_only") {
      const p = programs.get(l.toId);
      if (p) push({ personId, itemKind: l.relation, itemName: p.name ?? "(no name)", itemDate: p.date });
    }
  }
  return out;
}
