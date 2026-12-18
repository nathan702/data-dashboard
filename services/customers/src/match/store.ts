import type { AidRule } from "@dash/shared";
import { DEMO_BOOKINGS, DEMO_CAMP_SESSIONS, DEMO_CAMPER_FACTS, DEMO_CHARGES, DEMO_CREDITS } from "../demo.js";
import { keyedHash } from "../keyedHash.js";
import type { ContactRecord } from "../types.js";
import type { ActivityKey, ActivityResult, BookingActivityRow, CampActivityRow } from "./activity.js";
import { aidMatches, type AidCreditRow, type AidResult } from "./aid.js";
import type { BuildResult, FamilyLink, MatchSettings, PreviousIds } from "./build.js";
import { familyLinksFrom, type HubspotPersonInput, type HubspotPreview, type PersonHubspotItem } from "./hubspot.js";
import type { HubspotCompany, HubspotLink, HubspotProgram } from "../sources/hubspot.js";
import type { DetailMarts, DetailResult, MartMoneyLine, MartSession } from "./details.js";
import { DEFAULT_SETTINGS } from "./build.js";

export interface ActivityTotals {
  campSessions: number;
  bookings: number;
  guests: number;
}

/** Aid totals: candidates by kind (every credit), and household_aid (each household of a camper counts). */
export interface AidTotals {
  categoryLines: number;
  categoryCents: number;
  itemLines: number;
  itemCents: number;
  householdLines: number;
  householdCents: number;
}

/** Row counts of the copied detail tables (PR 7b), or the marts' own for the same people. */
export interface DetailCounts {
  sessions: number;
  bookings: number;
  moneyLines: number;
  moneyCents: number;
}

/** Where the matching build reads source contacts and writes the `customers` tables. */
export interface BuildStore {
  /** Changes whenever any source table's rows change (counts and row hashes). */
  fingerprint(): Promise<string>;
  /** Every source record; `limit` (self-check only) reads a few per source. */
  readRecords(limit?: number): Promise<ContactRecord[]>;
  /** Last build's person and household ids, by `source:source_id`. */
  readPrevious(): Promise<Map<string, PreviousIds>>;
  /** Guards and exclusions from Settings (customers_admin.match_exclusions), or the defaults. */
  readSettings(): Promise<MatchSettings>;
  write(result: BuildResult, builtAt: string): Promise<void>;
  /** Enrolled camp sessions per camper hash, season and line (marts, read only). */
  readCampActivity(): Promise<CampActivityRow[]>;
  /** FareHarbor bookings that weren't cancelled, with a contact record (marts, read only). */
  readBookingActivity(): Promise<BookingActivityRow[]>;
  /** Replaces person_activity and household_activity. */
  writeActivity(result: ActivityResult, builtAt: string): Promise<void>;
  /** Totals of this store's person_activity (self-check). */
  readActivityTotals(): Promise<ActivityTotals>;
  /** Self-check: the marts' own totals for these records' keys, counted without the build's code. */
  martTotalsFor(keys: ActivityKey[]): Promise<ActivityTotals>;
  getState(key: string): Promise<string | null>;
  setState(key: string, value: string): Promise<void>;
  /** customers_admin.removals (PR 8): records carrying one of these hashes are left out. */
  readRemovalHashes(): Promise<string[]>;
  /** Non-reversed credits of Campminder's Financial report, grouped (marts, read only). */
  readAidCredits(): Promise<AidCreditRow[]>;
  /** The credit categories and line items an admin ticked as aid (customers_admin.aid_rules). */
  readAidRules(): Promise<AidRule[]>;
  /** Replaces aid_candidates and household_aid. */
  writeAid(result: AidResult, builtAt: string): Promise<void>;
  /** Totals of this store's aid_candidates and household_aid (self-check). */
  readAidTotals(): Promise<AidTotals>;
  /** Self-check: the marts' own aid totals for these campers and rules, counted in SQL. */
  martAidTotalsFor(keys: Array<{ key: string; households: number }>, rules: AidRule[]): Promise<AidTotals>;
  /** PR 7b: sessions (any status), bookings with a contact record, charges and credits, school spellings (marts, read only). */
  readDetailMarts(): Promise<DetailMarts>;
  /** Replaces camper_sessions, person_bookings, money_lines, household_facts and school_spellings. */
  writeDetails(result: DetailResult, builtAt: string): Promise<void>;
  /** Row counts of this store's copied tables (self-check). */
  readDetailCounts(): Promise<DetailCounts>;
  /** Self-check: the marts' own counts for these records' keys, counted in SQL. */
  martDetailCountsFor(keys: ActivityKey[]): Promise<DetailCounts>;
  /** PR 10: copies HubSpot's lists (raw_contacts.hubspot_catalog) to customers for the API; null before HubSpot was read. */
  copyHubspotCatalog(): Promise<{ source: number; copied: number } | null>;
  /** PR 10b: HubSpot's Parent/Guardian ↔ Child links (raw_contacts.hubspot_links), as `hubspot:id` pairs. */
  readFamilyLinks(): Promise<FamilyLink[]>;
  /** PR 10b: whether an admin turned HubSpot on (customers_admin.hubspot_join, latest row); off until then. */
  readHubspotOn(): Promise<boolean>;
  /** Replaces hubspot_preview and hubspot_preview_items. */
  writeHubspotPreview(preview: HubspotPreview, builtAt: string): Promise<void>;
  /** Rows of this store's hubspot_preview and hubspot_preview_items (self-check). */
  readHubspotPreviewCounts(): Promise<{ stats: number; items: number }>;
  /** The HubSpot contacts' kinds, dates and job titles, their company and program links, and those names. */
  readHubspotPersonInput(): Promise<HubspotPersonInput>;
  /** Replaces person_hubspot. */
  writeHubspotPeople(items: PersonHubspotItem[], builtAt: string): Promise<void>;
  /** Rows of this store's person_hubspot (self-check). */
  readHubspotPeopleCount(): Promise<number>;
}

const addDaysIso = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The demo marts' detail rows (PR 7b), hashed with `key`. */
function demoDetails(key: string): DetailMarts {
  const sessions: MartSession[] = [];
  const index = new Map<string, number>();
  for (const r of DEMO_CAMP_SESSIONS) {
    const k = `${r.personId}|${r.season}|${r.businessLine}`;
    const w = (index.get(k) ?? 0) + 1;
    index.set(k, w);
    const f = DEMO_CAMPER_FACTS[r.personId];
    const camp = r.businessLine === "camp";
    const base = r.season === 2025 ? "2025-06-16" : "2026-06-15";
    const status: Record<string, string> = { EN: "Enrolled", CN: "Cancelled", WL: "Waitlisted" };
    sessions.push({
      camperHash: keyedHash(r.personId, key),
      season: r.season,
      sessionName: camp ? `Farm Week ${w}` : "Saturday Explorers",
      program: camp ? (w % 2 ? "Farm" : "Woods") : "Explorers",
      businessLine: r.businessLine,
      statusCode: r.statusCode,
      status: status[r.statusCode] ?? r.statusCode,
      weekStart: camp ? w : null,
      weekEnd: camp ? w : null,
      start: camp ? addDaysIso(base, 7 * (w - 1)) : `${r.season - 1}-10-04`,
      end: camp ? addDaysIso(base, 7 * (w - 1) + 4) : `${r.season}-05-16`,
      gender: f?.gender ?? null,
      campGrade: f ? String(Number(f.schoolGrade[r.season] ?? 0) + 1) : null,
      schoolGrade: f?.schoolGrade[r.season] ?? null,
      school: f?.school[r.season] ?? null,
      parentOccupations: f?.occupations ?? [],
      heardAbout: f?.heardAbout ?? null,
      yearsAsCamper: r.season - 2024,
      homeLat: f?.homeLat ?? null,
      homeLon: f?.homeLon ?? null,
    });
  }
  const money: MartMoneyLine[] = [
    ...DEMO_CHARGES.map((c) => ({ personHash: keyedHash(c.personId, key), season: c.season, type: "debit" as const, category: c.category, item: c.item, sessionName: c.sessionName, postDate: `${c.season}-02-01`, cents: Math.round(c.amount * 100) })),
    ...DEMO_CREDITS.filter((c) => c.type === "credit" && !c.isReversed && !c.isReversal && c.personId).map((c) => ({
      personHash: keyedHash(c.personId!, key), season: c.season, type: "credit" as const, category: c.category, item: c.item?.replace(/\bWeek \d+\s*/, "") ?? null, sessionName: null, postDate: `${c.season}-03-01`, cents: Math.round(c.amount * 100),
    })),
  ];
  const schools = new Map<string, Set<string>>();
  for (const s of sessions) if (s.school && s.statusCode === "EN") schools.set(s.school, (schools.get(s.school) ?? new Set()).add(s.camperHash));
  return {
    sessions,
    bookings: DEMO_BOOKINGS.map((b) => ({
      bookingUuid: b.bookingUuid, season: b.serviceYear, businessLine: b.businessLine, company: "demo", item: b.item, status: b.status,
      serviceDate: `${b.serviceYear}-10-17`, bookedDate: `${b.serviceYear}-09-01`, guests: b.guests, customerBreakdown: b.breakdown, revenueCents: b.revenue === null ? null : Math.round(b.revenue * 100),
    })),
    money,
    schools: [...schools].map(([entered, c]) => ({ entered, campers: c.size })).sort((a, b) => b.campers - a.campers || a.entered.localeCompare(b.entered)),
  };
}

/** The demo marts' rows as the BigQuery reads give them, hashed with `key`. */
export function demoMarts(key: string) {
  const camp = new Map<string, CampActivityRow>();
  for (const r of DEMO_CAMP_SESSIONS) {
    if (r.statusCode !== "EN") continue;
    const camperHash = keyedHash(r.personId, key);
    const k = `${camperHash}|${r.season}|${r.businessLine}`;
    const row = camp.get(k) ?? { camperHash, season: r.season, businessLine: r.businessLine, sessions: 0 };
    row.sessions++;
    camp.set(k, row);
  }
  const credits = new Map<string, AidCreditRow>();
  for (const c of DEMO_CREDITS) {
    if (c.type !== "credit" || c.isReversed || c.isReversal) continue;
    const personHash = c.personId ? keyedHash(c.personId, key) : null;
    const k = `${personHash}|${c.season}|${c.category}|${c.item}`;
    const row = credits.get(k) ?? { personHash, season: c.season, category: c.category, item: c.item, lines: 0, cents: 0 };
    row.lines++;
    row.cents += Math.round(-c.amount * 100);
    credits.set(k, row);
  }
  const bookings: BookingActivityRow[] = DEMO_BOOKINGS.filter((b) => b.status !== "cancelled").map((b) => ({ bookingUuid: b.bookingUuid, season: b.serviceYear, businessLine: b.businessLine, guests: b.guests }));
  return { camp: [...camp.values()], bookings, aidCredits: [...credits.values()], details: demoDetails(key) };
}

export class MemoryBuildStore implements BuildStore {
  records: ContactRecord[] = [];
  /** raw_contacts.hubspot_catalog rows (any shape), and their copy. */
  hubspotCatalog: unknown[] | null = null;
  hubspotCatalogCopy: unknown[] | null = null;
  /** raw_contacts.hubspot_links, hubspot_companies and hubspot_programs; the switch; what the build wrote of HubSpot. */
  hubspotLinks: HubspotLink[] = [];
  hubspotCompanies: HubspotCompany[] = [];
  hubspotPrograms: HubspotProgram[] = [];
  hubspotOn = false;
  hubspotPreview: HubspotPreview | null = null;
  hubspotPeople: PersonHubspotItem[] | null = null;
  settings: MatchSettings = DEFAULT_SETTINGS;
  written: BuildResult | null = null;
  writes = 0;
  activity: ActivityResult | null = null;
  activityWrites = 0;
  marts: { camp: CampActivityRow[]; bookings: BookingActivityRow[]; aidCredits?: AidCreditRow[]; details?: DetailMarts } = { camp: [], bookings: [] };
  details: DetailResult | null = null;
  removals: string[] = [];
  aidRules: AidRule[] = [];
  aid: AidResult | null = null;
  readonly state = new Map<string, string>();
  async fingerprint() {
    return String(this.hubspotOn) + JSON.stringify(this.hubspotLinks) + this.removals.join(",") + "|" + JSON.stringify(this.records).length + ":" + this.records.map((r) => `${r.source}:${r.sourceId}`).join(",").length + ":" + JSON.stringify(this.records);
  }
  async readRecords(limit?: number) {
    return limit ? this.records.slice(0, limit) : this.records;
  }
  async readPrevious() {
    return new Map<string, PreviousIds>((this.written?.sourceRecords ?? []).map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  }
  async readSettings() {
    return this.settings;
  }
  async write(result: BuildResult) {
    this.written = result;
    this.writes++;
  }
  async readCampActivity() {
    return this.marts.camp;
  }
  async readBookingActivity() {
    return this.marts.bookings;
  }
  async writeActivity(result: ActivityResult) {
    this.activity = result;
    this.activityWrites++;
  }
  async readActivityTotals(): Promise<ActivityTotals> {
    const p = this.activity?.people ?? [];
    return { campSessions: p.reduce((a, r) => a + r.campSessions, 0), bookings: p.reduce((a, r) => a + r.bookings, 0), guests: p.reduce((a, r) => a + r.guests, 0) };
  }
  async martTotalsFor(keys: ActivityKey[]): Promise<ActivityTotals> {
    const campers = new Set(keys.filter((k) => k.kind === "camper").map((k) => k.key));
    const uuids = new Set(keys.filter((k) => k.kind === "booking").map((k) => k.key));
    const b = this.marts.bookings.filter((r) => uuids.has(r.bookingUuid));
    return {
      campSessions: this.marts.camp.filter((r) => campers.has(r.camperHash)).reduce((a, r) => a + r.sessions, 0),
      bookings: b.length,
      guests: b.reduce((a, r) => a + r.guests, 0),
    };
  }
  async getState(key: string) {
    return this.state.get(key) ?? null;
  }
  async setState(key: string, value: string) {
    this.state.set(key, value);
  }
  async readRemovalHashes() {
    return this.removals;
  }
  async readAidCredits() {
    return this.marts.aidCredits ?? [];
  }
  async readAidRules() {
    return this.aidRules;
  }
  async writeAid(result: AidResult) {
    this.aid = result;
  }
  async readAidTotals(): Promise<AidTotals> {
    const c = this.aid?.candidates ?? [];
    const h = this.aid?.households ?? [];
    const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
    const cat = c.filter((x) => x.kind === "category");
    const item = c.filter((x) => x.kind === "item");
    return { categoryLines: sum(cat, (x) => x.lines), categoryCents: sum(cat, (x) => x.cents), itemLines: sum(item, (x) => x.lines), itemCents: sum(item, (x) => x.cents), householdLines: sum(h, (x) => x.lines), householdCents: sum(h, (x) => x.cents) };
  }
  async martAidTotalsFor(keys: Array<{ key: string; households: number }>, rules: AidRule[]): Promise<AidTotals> {
    const credits = this.marts.aidCredits ?? [];
    const weight = new Map(keys.map((k) => [k.key, k.households]));
    const matches = aidMatches(rules);
    const t: AidTotals = { categoryLines: 0, categoryCents: 0, itemLines: 0, itemCents: 0, householdLines: 0, householdCents: 0 };
    for (const r of credits) {
      if (r.category) (t.categoryLines += r.lines), (t.categoryCents += r.cents);
      if (r.item) (t.itemLines += r.lines), (t.itemCents += r.cents);
      const w = (r.personHash && weight.get(r.personHash)) || 0;
      if (w && matches(r)) (t.householdLines += r.lines * w), (t.householdCents += r.cents * w);
    }
    return t;
  }
  async copyHubspotCatalog() {
    if (!this.hubspotCatalog) return null;
    this.hubspotCatalogCopy = [...this.hubspotCatalog];
    return { source: this.hubspotCatalog.length, copied: this.hubspotCatalogCopy.length };
  }
  async readFamilyLinks() {
    return familyLinksFrom(this.hubspotLinks);
  }
  async readHubspotOn() {
    return this.hubspotOn;
  }
  async writeHubspotPreview(preview: HubspotPreview) {
    this.hubspotPreview = preview;
  }
  async readHubspotPreviewCounts() {
    return { stats: this.hubspotPreview?.stats.length ?? 0, items: this.hubspotPreview?.items.length ?? 0 };
  }
  async readHubspotPersonInput(): Promise<HubspotPersonInput> {
    const facts = this.records.filter((r) => r.source === "hubspot").map((r) => ({ contactId: r.sourceId, kind: r.kind, addedAt: r.addedAt ?? null, jobTitle: r.jobTitle ?? null }));
    return { facts, links: this.hubspotLinks, companies: this.hubspotCompanies, programs: this.hubspotPrograms };
  }
  async writeHubspotPeople(items: PersonHubspotItem[]) {
    this.hubspotPeople = items;
  }
  async readHubspotPeopleCount() {
    return this.hubspotPeople?.length ?? 0;
  }
  async readDetailMarts(): Promise<DetailMarts> {
    return this.marts.details ?? { sessions: [], bookings: [], money: [], schools: [] };
  }
  async writeDetails(result: DetailResult) {
    this.details = result;
  }
  async readDetailCounts(): Promise<DetailCounts> {
    const d = this.details;
    return { sessions: d?.camperSessions.length ?? 0, bookings: d?.personBookings.length ?? 0, moneyLines: d?.moneyLines.length ?? 0, moneyCents: d?.moneyLines.reduce((a, m) => a + m.cents, 0) ?? 0 };
  }
  async martDetailCountsFor(keys: ActivityKey[]): Promise<DetailCounts> {
    const d = await this.readDetailMarts();
    const campers = new Set(keys.filter((k) => k.kind === "camper").map((k) => k.key));
    const uuids = new Set(keys.filter((k) => k.kind === "booking").map((k) => k.key));
    const money = d.money.filter((m) => campers.has(m.personHash));
    return { sessions: d.sessions.filter((s) => campers.has(s.camperHash)).length, bookings: d.bookings.filter((b) => uuids.has(b.bookingUuid)).length, moneyLines: money.length, moneyCents: money.reduce((a, m) => a + m.cents, 0) };
  }
}
