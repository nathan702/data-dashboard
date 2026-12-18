import { parseCrmHubspotSettings, type CrmHubspotSettings } from "@dash/shared";
import { HttpError, requestJson } from "../http.js";
import type { Logger } from "../log.js";
import { RemovalFilter } from "../removal.js";
import type { SecretStore } from "../secrets.js";
import type { ContactStore } from "../store.js";
import type { ContactRecord, PersonKind } from "../types.js";

/**
 * HubSpot contacts and waivers (PR 10) → raw_contacts.hubspot and its
 * companion tables, read with the customer database's own service key
 * (`hubspot-customers-key`, readable by customers-ingest only; the
 * dashboard's deals-only key is never used here).
 *
 * Every run reads every contact again (latest copy only, so a changed
 * "Marketing OK?" or a deleted contact shows within the hour), with their
 * labelled links to other contacts, to companies and to programs (HubSpot's
 * deals, renamed). Nothing is written unless the whole read finished.
 *
 * Kept, and only these (the allow-list; Settings can't add to it): first and
 * last name, email, phone and mobile phone, street address, city, state, ZIP,
 * when the contact was added, the "Marketing OK?" answer (as consent), birth
 * year (from the birth date property), job title (school program contacts
 * only); company names; program names, dates and pipeline; which contact is
 * whose parent, and who only signed for a child. HubSpot is asked for these
 * properties alone, so nothing else is ever received. Links by any other
 * label (emergency contacts, say) are dropped.
 *
 * Settings → HubSpot needs HubSpot's own lists (properties, labels): each
 * run writes them to raw_contacts.hubspot_catalog (metadata and counts only),
 * which the build copies to customers.hubspot_catalog for the API.
 */
export const HUBSPOT_CUSTOMERS_KEY_SECRET = "hubspot-customers-key";
export const HUBSPOT_API_VERSION = "2026-09";
const PAGE = 100;
/** HubSpot's batch reads: 1,000 ids for associations, 100 for records. */
const ASSOC_BATCH = 1000;
const RECORD_BATCH = 100;
/** Burst limit 100–150 requests per 10 seconds: one every 150 ms stays well under. */
const MIN_REQUEST_GAP_MS = 150;
const CONTACT_PROPERTIES = ["firstname", "lastname", "email", "phone", "mobilephone", "address", "city", "state", "zip", "createdate"];

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);

/** A row of raw_contacts.hubspot_links. */
export interface HubspotLink {
  contactId: string;
  toType: "contact" | "company" | "deal";
  toId: string;
  /** contact: parent_of / child_of (this contact is the other's…); company: company; deal: program / signer_only. */
  relation: "parent_of" | "child_of" | "company" | "program" | "signer_only";
  labelIds: string[];
}
export interface HubspotCompany {
  companyId: string;
  name: string | null;
}
export interface HubspotProgram {
  dealId: string;
  name: string | null;
  /** Eastern calendar date of the program (Settings → program date property). */
  date: string | null;
  pipeline: string | null;
}
export type CatalogKind = "contact_property" | "deal_property" | "contact_label" | "deal_label" | "count" | "type_count";
/** A row of raw_contacts.hubspot_catalog: HubSpot's lists and the last read's counts. Never a contact's details. */
export interface CatalogRow {
  kind: CatalogKind;
  name: string;
  label: string | null;
  fieldType: string | null;
  choiceValues: string[];
  choiceLabels: string[];
  n: number | null;
}

/** Where the HubSpot companion tables go (raw_contacts.hubspot_links, _companies, _programs, _catalog). */
export interface HubspotStore {
  ensureTables(): Promise<void>;
  /** customers_admin.hubspot_settings, latest row; null before anything is saved. */
  settingsJson(): Promise<string | null>;
  /** Each replaces its whole table. */
  writeLinks(rows: HubspotLink[]): Promise<void>;
  writeCompanies(rows: HubspotCompany[]): Promise<void>;
  writePrograms(rows: HubspotProgram[]): Promise<void>;
  writeCatalog(rows: CatalogRow[]): Promise<void>;
}

export class MemoryHubspotStore implements HubspotStore {
  settings: string | null = null;
  links: HubspotLink[] = [];
  companies: HubspotCompany[] = [];
  programs: HubspotProgram[] = [];
  catalog: CatalogRow[] = [];
  async ensureTables() {}
  async settingsJson() {
    return this.settings;
  }
  async writeLinks(rows: HubspotLink[]) {
    this.links = rows;
  }
  async writeCompanies(rows: HubspotCompany[]) {
    this.companies = rows;
  }
  async writePrograms(rows: HubspotProgram[]) {
    this.programs = rows;
  }
  async writeCatalog(rows: CatalogRow[]) {
    this.catalog = rows;
  }
}

/** HubSpot dates come as ISO strings, epoch milliseconds, or "YYYY-MM-DD". */
export function hsTime(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  if (/^\d{4}-\d\d-\d\d$/.test(s)) return `${s}T00:00:00.000Z`;
  const t = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
const easternDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
/** Eastern calendar date of a timestamp; a date-only value keeps its date. */
export function hsDate(v: unknown): string | null {
  const s = str(v);
  if (s && /^\d{4}-\d\d-\d\d$/.test(s)) return s;
  const iso = hsTime(v);
  return iso ? easternDay.format(new Date(iso)) : null;
}
/** A birth date property → birth year (date properties are midnight UTC, so the UTC year). */
export function birthYearOf(v: unknown, now: Date): number | null {
  const iso = hsTime(v);
  if (!iso) return null;
  const y = Number(iso.slice(0, 4));
  return y >= 1900 && y <= now.getUTCFullYear() ? y : null;
}

/** "Marketing OK?": true when the answer is one of the yes values, false for a no value, else unknown. Multi-choice answers are ";"-separated. */
export function marketingConsent(v: unknown, s: CrmHubspotSettings): boolean | null {
  const text = str(v);
  if (!text) return null;
  const answers = text.split(";").map((a) => a.trim().toLowerCase()).filter(Boolean);
  const has = (list: string[]) => list.some((x) => answers.includes(x.trim().toLowerCase()));
  if (has(s.marketingNo)) return false;
  if (has(s.marketingYes)) return true;
  return null;
}

const labelId = (t: Json) => {
  const cat = str(t.category);
  const id = t.typeId;
  return cat && (typeof id === "number" || typeof id === "string") && /^[A-Z_]{1,40}$/.test(cat) && /^\d{1,9}$/.test(String(id)) ? `${cat}:${id}` : null;
};

/** One contact's association to another object, as the batch read gives it. */
interface RawAssoc {
  from: string;
  to: string;
  labelIds: string[];
}

export interface Counts {
  contacts: number;
  kept: number;
  participant: number;
  guardian: number;
  org_contact: number;
  customer: number;
  excluded: number;
  removed: number;
  parent_links: number;
  programs: number;
  program_links: number;
  signer_only: number;
  companies: number;
  marketing_yes: number;
  marketing_no: number;
  marketing_unknown: number;
  with_birth_date: number;
  /** Settings naming a property HubSpot doesn't have (ignored). */
  unknownSettings: number;
  /** Records whose associations HubSpot paged (more than it returns at once): some links may be missing. */
  pagedAssociations: number;
}

/**
 * Pure: contacts and their associations → records, links and counts, under
 * the settings. Exported for tests.
 */
export function shapeContacts(
  contacts: Json[],
  assoc: { contacts: RawAssoc[]; companies: RawAssoc[]; deals: RawAssoc[] },
  settings: CrmHubspotSettings,
  now: Date,
): { records: ContactRecord[]; links: HubspotLink[]; counts: Pick<Counts, "excluded" | "parent_links" | "program_links" | "signer_only"> } {
  const has = (list: string[], ids: string[]) => ids.some((id) => list.includes(id));
  // Which contact a label on A→B describes: A ("from") or B ("to").
  const described = (a: RawAssoc) => (settings.labelDescribes === "from" ? { subject: a.from, other: a.to } : { subject: a.to, other: a.from });
  // Parent → child pairs, from either side's labels, de-duplicated.
  const pairs = new Map<string, { parent: string; child: string; labelIds: Set<string> }>();
  const excludedIds = new Set<string>();
  for (const a of assoc.contacts) {
    const { subject, other } = described(a);
    let pair: { parent: string; child: string } | null = null;
    if (has(settings.parentLabels, a.labelIds)) pair = { parent: subject, child: other };
    else if (has(settings.childLabels, a.labelIds)) pair = { parent: other, child: subject };
    if (pair && pair.parent !== pair.child) {
      const k = `${pair.parent}>${pair.child}`;
      const p = pairs.get(k) ?? { ...pair, labelIds: new Set<string>() };
      a.labelIds.forEach((l) => p.labelIds.add(l));
      pairs.set(k, p);
    } else if (has(settings.excludedLabels, a.labelIds)) excludedIds.add(subject);
  }
  const parents = new Set([...pairs.values()].map((p) => p.parent));
  const children = new Set([...pairs.values()].map((p) => p.child));
  const withCompany = new Set(assoc.companies.map((a) => a.from));
  const withDeal = new Set(assoc.deals.map((a) => a.from));

  const records: ContactRecord[] = [];
  const kept = new Set<string>();
  let excluded = 0;
  for (const c of contacts) {
    const id = str(c.id);
    if (!id || !/^\d{1,20}$/.test(id)) continue;
    const p = obj(c.properties);
    const type = settings.contactTypeProperty ? str(p[settings.contactTypeProperty]) : null;
    const types = type ? type.split(";").map((t) => t.trim()) : [];
    const isParticipantType = types.some((t) => settings.participantTypes.includes(t));
    const isSchoolType = types.some((t) => settings.schoolTypes.includes(t));
    let kind: PersonKind = "customer";
    if (parents.has(id)) kind = "guardian";
    else if (children.has(id) || isParticipantType) kind = "participant";
    else if (isSchoolType || (settings.companyMeansSchool && withCompany.has(id))) kind = "org_contact";
    // Only linked by an excluded label (an emergency contact): left out, unless they're in a program themselves.
    if (excludedIds.has(id) && kind === "customer" && !withDeal.has(id) && !isSchoolType) {
      excluded++;
      continue;
    }
    const email = str(p.email);
    const phones = [str(p.phone), str(p.mobilephone)].filter((x): x is string => !!x);
    const line1 = str(p.address);
    const city = str(p.city);
    const state = str(p.state);
    const zip = str(p.zip);
    const record: ContactRecord = {
      source: "hubspot",
      sourceId: id,
      kind,
      firstName: str(p.firstname),
      lastName: str(p.lastname),
      emails: email ? [email] : [],
      phones: [...new Set(phones)],
      address: line1 || city || zip ? { line1, line2: null, city, state, zip } : null,
      emailConsent: settings.marketingProperty ? marketingConsent(p[settings.marketingProperty], settings) : null,
      birthYear: settings.birthDateProperty ? birthYearOf(p[settings.birthDateProperty], now) : null,
      addedAt: hsTime(p.createdate),
      jobTitle: kind === "org_contact" && settings.jobTitleProperty ? (str(p[settings.jobTitleProperty])?.slice(0, 200) ?? null) : null,
    };
    // Nothing to know them by: not kept.
    if (!record.emails.length && !record.phones.length && !record.lastName && !record.firstName) continue;
    records.push(record);
    kept.add(id);
  }

  const links: HubspotLink[] = [];
  for (const p of pairs.values()) {
    if (!kept.has(p.parent) || !kept.has(p.child)) continue;
    links.push({ contactId: p.parent, toType: "contact", toId: p.child, relation: "parent_of", labelIds: [...p.labelIds].sort() });
    links.push({ contactId: p.child, toType: "contact", toId: p.parent, relation: "child_of", labelIds: [...p.labelIds].sort() });
  }
  const seen = new Set<string>();
  const once = (l: HubspotLink) => {
    const k = `${l.contactId}|${l.toType}|${l.toId}`;
    if (seen.has(k)) return;
    seen.add(k);
    links.push(l);
  };
  for (const a of assoc.companies) if (kept.has(a.from)) once({ contactId: a.from, toType: "company", toId: a.to, relation: "company", labelIds: [...a.labelIds].sort() });
  for (const a of assoc.deals) {
    if (!kept.has(a.from)) continue;
    once({ contactId: a.from, toType: "deal", toId: a.to, relation: has(settings.signerOnlyLabels, a.labelIds) ? "signer_only" : "program", labelIds: [...a.labelIds].sort() });
  }
  const programLinks = links.filter((l) => l.toType === "deal");
  return {
    records,
    links,
    counts: {
      excluded,
      parent_links: links.filter((l) => l.relation === "parent_of").length,
      program_links: programLinks.length,
      signer_only: programLinks.filter((l) => l.relation === "signer_only").length,
    },
  };
}

export interface HubspotContactsConfig {
  secrets: SecretStore;
  store: ContactStore;
  hubspot: HubspotStore;
  log: Logger;
  pseudonymizationKey: string;
  baseUrl?: string;
  apiVersion?: string;
  /** Give up (writing nothing) after this long; the next run starts again. */
  budgetMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

class OutOfTime extends Error {
  constructor() {
    super("HubSpot read ran out of time");
    this.name = "OutOfTime";
  }
}

export class HubspotContacts {
  private readonly base: string;
  private readonly v: string;
  private lastRequest = 0;
  private readonly started = Date.now();
  private token: string | null = null;
  constructor(private readonly cfg: HubspotContactsConfig) {
    this.base = cfg.baseUrl ?? "https://api.hubapi.com";
    this.v = cfg.apiVersion ?? HUBSPOT_API_VERSION;
  }
  private sleep(ms: number) {
    return (this.cfg.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);
  }
  private async api<T>(path: string, body?: unknown): Promise<T> {
    if (Date.now() - this.started > (this.cfg.budgetMs ?? 6 * 60_000)) throw new OutOfTime();
    const wait = this.lastRequest + MIN_REQUEST_GAP_MS - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.lastRequest = Date.now();
    return requestJson<T>(`${this.base}${path}`, { body, headers: { Authorization: `Bearer ${this.token}` }, fetchImpl: this.cfg.fetchImpl, sleep: this.cfg.sleep });
  }

  /** Contact or deal properties for Settings. A missing schema scope (403) gives an empty list, logged. */
  private async properties(object: "contacts" | "deals"): Promise<CatalogRow[]> {
    let res: { results?: Json[] };
    try {
      res = await this.api(`/crm/properties/${this.v}/${object}`);
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) {
        this.cfg.log.warn("hubspot properties not readable", { source: "hubspot", table: object, status: "forbidden" });
        return [];
      }
      throw err;
    }
    const out: CatalogRow[] = [];
    for (const p of res.results ?? []) {
      const name = str(p.name);
      if (!name || p.hidden === true || !/^[A-Za-z0-9_.-]{1,100}$/.test(name)) continue;
      const type = str(p.type) ?? "string";
      // Deals: only date properties are offered (the program date).
      if (object === "deals" && type !== "date" && type !== "datetime") continue;
      const options = (Array.isArray(p.options) ? p.options : []).map(obj).filter((o) => o.hidden !== true && str(o.value) !== null);
      out.push({
        kind: object === "contacts" ? "contact_property" : "deal_property",
        name,
        label: str(p.label) ?? name,
        fieldType: type,
        choiceValues: options.map((o) => str(o.value)!),
        choiceLabels: options.map((o) => str(o.label) ?? str(o.value)!),
        n: null,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Association labels from contacts to contacts or deals (unlabelled types left out). */
  private async labels(to: "contacts" | "deals"): Promise<CatalogRow[]> {
    const res = await this.api<{ results?: Json[] }>(`/crm/associations/${this.v}/contacts/${to}/labels`);
    const out: CatalogRow[] = [];
    for (const t of res.results ?? []) {
      const id = labelId(t);
      const label = str(t.label);
      if (!id || !label) continue;
      out.push({ kind: to === "contacts" ? "contact_label" : "deal_label", name: id, label, fieldType: null, choiceValues: [], choiceLabels: [], n: null });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Every contact (not archived), with only the allow-listed properties and the settings' own. */
  private async contacts(properties: string[]): Promise<Json[]> {
    const out: Json[] = [];
    let after: string | undefined;
    do {
      const qs = new URLSearchParams({ limit: String(PAGE), properties: properties.join(","), archived: "false", ...(after ? { after } : {}) });
      const res = await this.api<{ results?: Json[]; paging?: { next?: { after?: string } } }>(`/crm/objects/${this.v}/0-1?${qs}`);
      for (const r of res.results ?? []) out.push(r);
      after = res.paging?.next?.after;
    } while (after);
    return out;
  }

  /** Associations of these contacts to `to`, with their labels; counts results HubSpot paged. */
  private async associations(ids: string[], to: "contacts" | "companies" | "deals", counts: Counts): Promise<RawAssoc[]> {
    const out: RawAssoc[] = [];
    for (let i = 0; i < ids.length; i += ASSOC_BATCH) {
      const res = await this.api<{ results?: Json[] }>(`/crm/associations/${this.v}/contacts/${to}/batch/read`, { inputs: ids.slice(i, i + ASSOC_BATCH).map((id) => ({ id })) });
      for (const r of res.results ?? []) {
        const from = str(obj(r.from).id);
        if (!from) continue;
        if (r.paging) counts.pagedAssociations++;
        for (const t of Array.isArray(r.to) ? r.to : []) {
          const target = str(obj(t).toObjectId);
          if (!target || !/^\d{1,20}$/.test(target)) continue;
          const labelIds = (Array.isArray(obj(t).associationTypes) ? (obj(t).associationTypes as unknown[]) : []).map((x) => labelId(obj(x))).filter((x): x is string => !!x);
          out.push({ from, to: target, labelIds });
        }
      }
    }
    return out;
  }

  /** Records by id (companies 0-2, deals 0-3), with these properties. */
  private async batchRead(objectType: "0-2" | "0-3", ids: string[], properties: string[]): Promise<Json[]> {
    const out: Json[] = [];
    for (let i = 0; i < ids.length; i += RECORD_BATCH) {
      const res = await this.api<{ results?: Json[] }>(`/crm/objects/${this.v}/${objectType}/batch/read`, { properties, inputs: ids.slice(i, i + RECORD_BATCH).map((id) => ({ id })) });
      for (const r of res.results ?? []) out.push(r);
    }
    return out;
  }

  /** Deploy self-check: the lists can be read with the key (counts only). null when not connected. */
  async checkLists(): Promise<{ contactProperties: number; dealProperties: number; contactLabels: number; dealLabels: number } | null> {
    this.token = (await this.cfg.secrets.get(HUBSPOT_CUSTOMERS_KEY_SECRET)) ?? null;
    if (!this.token) return null;
    const [cp, dp, cl, dl] = [await this.properties("contacts"), await this.properties("deals"), await this.labels("contacts"), await this.labels("deals")];
    return { contactProperties: cp.length, dealProperties: dp.length, contactLabels: cl.length, dealLabels: dl.length };
  }

  async run(): Promise<{ status: "ok" | "not_connected" | "partial"; counts: Counts }> {
    const counts: Counts = {
      contacts: 0, kept: 0, participant: 0, guardian: 0, org_contact: 0, customer: 0, excluded: 0, removed: 0, parent_links: 0, programs: 0, program_links: 0,
      signer_only: 0, companies: 0, marketing_yes: 0, marketing_no: 0, marketing_unknown: 0, with_birth_date: 0, unknownSettings: 0, pagedAssociations: 0,
    };
    this.token = (await this.cfg.secrets.get(HUBSPOT_CUSTOMERS_KEY_SECRET)) ?? null;
    if (!this.token) return { status: "not_connected", counts };
    const { store, hubspot, log } = this.cfg;
    const now = this.cfg.now?.() ?? new Date();
    await hubspot.ensureTables();
    await store.ensureTables("hubspot");
    const settings = parseCrmHubspotSettings(await hubspot.settingsJson());

    // 1. HubSpot's own lists, written at once so Settings can offer them even if the rest fails.
    const lists = [...(await this.properties("contacts")), ...(await this.properties("deals")), ...(await this.labels("contacts")), ...(await this.labels("deals"))];
    await hubspot.writeCatalog(lists);

    // Settings naming a property HubSpot doesn't have are ignored (counted).
    const contactProps = new Map(lists.filter((r) => r.kind === "contact_property").map((r) => [r.name, r]));
    const dealProps = new Set(lists.filter((r) => r.kind === "deal_property").map((r) => r.name));
    const known = (name: string | null, set: { has(n: string): boolean }) => {
      if (!name) return null;
      // A list HubSpot didn't give (no schema scope) can't be checked: the setting is used as saved.
      if (set.has(name) || contactProps.size === 0) return name;
      counts.unknownSettings++;
      return null;
    };
    const effective: CrmHubspotSettings = {
      ...settings,
      contactTypeProperty: known(settings.contactTypeProperty, contactProps),
      marketingProperty: known(settings.marketingProperty, contactProps),
      birthDateProperty: known(settings.birthDateProperty, contactProps),
      jobTitleProperty: known(settings.jobTitleProperty, contactProps),
      programDateProperty: settings.programDateProperty && (dealProps.has(settings.programDateProperty) || dealProps.size === 0) ? settings.programDateProperty : null,
    };

    try {
      // 2. Every contact, then their links.
      const extra = [effective.contactTypeProperty, effective.marketingProperty, effective.birthDateProperty, effective.jobTitleProperty].filter((x): x is string => !!x);
      const contacts = await this.contacts([...new Set([...CONTACT_PROPERTIES, ...extra])]);
      counts.contacts = contacts.length;
      const ids = contacts.map((c) => str(c.id)).filter((x): x is string => !!x && /^\d{1,20}$/.test(x));
      const assoc = {
        contacts: await this.associations(ids, "contacts", counts),
        companies: await this.associations(ids, "companies", counts),
        deals: await this.associations(ids, "deals", counts),
      };
      const shaped = shapeContacts(contacts, assoc, effective, now);
      Object.assign(counts, shaped.counts);

      // 3. Removed people (CUSTOMER_DATABASE.md 3.6) are dropped, with their links.
      const { kept, dropped } = new RemovalFilter(await store.removalHashes(), this.cfg.pseudonymizationKey).apply(shaped.records);
      counts.removed = dropped;
      const keptIds = new Set(kept.map((r) => r.sourceId));
      const links = shaped.links.filter((l) => keptIds.has(l.contactId) && (l.toType !== "contact" || keptIds.has(l.toId)));
      counts.parent_links = links.filter((l) => l.relation === "parent_of").length;
      counts.program_links = links.filter((l) => l.toType === "deal").length;
      counts.signer_only = links.filter((l) => l.relation === "signer_only").length;

      // 4. The companies' and programs' names (and program dates).
      const companyIds = [...new Set(links.filter((l) => l.toType === "company").map((l) => l.toId))];
      const dealIds = [...new Set(links.filter((l) => l.toType === "deal").map((l) => l.toId))];
      const companies: HubspotCompany[] = (await this.batchRead("0-2", companyIds, ["name"])).flatMap((c) => {
        const id = str(c.id);
        return id ? [{ companyId: id, name: str(obj(c.properties).name)?.slice(0, 300) ?? null }] : [];
      });
      const dealProperties = ["dealname", "pipeline", ...(effective.programDateProperty ? [effective.programDateProperty] : [])];
      const programs: HubspotProgram[] = (await this.batchRead("0-3", dealIds, dealProperties)).flatMap((d) => {
        const id = str(d.id);
        const p = obj(d.properties);
        return id ? [{ dealId: id, name: str(p.dealname)?.slice(0, 300) ?? null, date: effective.programDateProperty ? hsDate(p[effective.programDateProperty]) : null, pipeline: str(p.pipeline) }] : [];
      });
      counts.companies = companies.length;
      counts.programs = programs.length;

      // 5. Written only now that everything was read: each table replaced whole.
      await store.replaceAll("hubspot", kept);
      await hubspot.writeLinks(links);
      await hubspot.writeCompanies(companies);
      await hubspot.writePrograms(programs);

      counts.kept = kept.length;
      for (const r of kept) {
        counts[r.kind === "participant" || r.kind === "guardian" || r.kind === "org_contact" ? r.kind : "customer"]++;
        if (r.emailConsent === true) counts.marketing_yes++;
        else if (r.emailConsent === false) counts.marketing_no++;
        else counts.marketing_unknown++;
        if (r.birthYear) counts.with_birth_date++;
      }

      // 6. Counts for Settings: totals, and contacts per contact-type value when it's a fixed-choice property (never free text).
      const typeProp = effective.contactTypeProperty ? contactProps.get(effective.contactTypeProperty) : undefined;
      const typeCounts = new Map<string, number>();
      if (typeProp && typeProp.choiceValues.length) {
        const allowed = new Set(typeProp.choiceValues);
        for (const c of contacts) {
          const v = str(obj(c.properties)[typeProp.name]);
          for (const t of v ? v.split(";").map((x) => x.trim()) : ["(blank)"]) if (allowed.has(t) || t === "(blank)") typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
        }
      }
      const countRows: CatalogRow[] = [
        ...Object.entries(counts).filter(([k]) => k !== "unknownSettings" && k !== "pagedAssociations").map(([name, n]) => ({ kind: "count" as const, name, label: null, fieldType: null, choiceValues: [], choiceLabels: [], n })),
        ...[...typeCounts].map(([name, n]) => ({ kind: "type_count" as const, name, label: null, fieldType: null, choiceValues: [], choiceLabels: [], n })),
      ];
      await hubspot.writeCatalog([...lists, ...countRows]);
      if (counts.pagedAssociations) log.warn("hubspot associations paged", { source: "hubspot", records: counts.pagedAssociations });
      return { status: "ok", counts };
    } catch (err) {
      if (err instanceof OutOfTime) {
        log.warn("hubspot read out of time", { source: "hubspot", status: "partial", contacts: counts.contacts });
        return { status: "partial", counts };
      }
      throw err;
    }
  }
}
