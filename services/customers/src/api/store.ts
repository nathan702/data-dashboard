import { createHash } from "node:crypto";
import {
  BUSINESS_LINES_WITH_UNASSIGNED,
  type CrmMoneyBookingLine,
  type AidCandidate,
  type AidRule,
  CRM_SEARCH_LIMIT,
  type CrmAidRow,
  type CrmNote,
  type CrmRemovalRow,
  type CrmActivityRow,
  type CrmBooking,
  type CrmCampSession,
  type CrmCamperSeason,
  type CrmDetail,
  type CrmHouseholdFacts,
  type CrmMoneyLine,
  type CrmMoneyResponse,
  parseGuestTypes,
  type CrmHouseholdDetail,
  type CrmMember,
  type CrmPersonDetail,
  type CrmSearchPerson,
  type NoteTargetKind,
  PREVIEW_PAGE_SIZE,
  type PreviewHouseholdDetail,
  type PreviewHouseholdRow,
  type PreviewIdChangeRow,
  type PreviewLinkRow,
  type PreviewListResponse,
  type PreviewPersonDetail,
  type PreviewPersonRow,
  type PreviewSourceRecord,
  type PreviewSummary,
  type PreviewView,
  type CrmHubspotCatalog,
  type CrmHubspotSettings,
  DEFAULT_CRM_HUBSPOT_SETTINGS,
  CRM_HUBSPOT_ITEM_KINDS,
  HUBSPOT_PREVIEW_PAGE_SIZE,
  type CrmHubspotItem,
  type CrmHubspotItemKind,
  type CrmHubspotPreviewItem,
  type CrmHubspotPreviewResponse,
  type CrmHubspotSwitch,
  type HubspotPreviewView,
} from "@dash/shared";
import type { HubspotPreview, PersonHubspotItem } from "../match/hubspot.js";
import type { ActivityResult } from "../match/activity.js";
import type { AidResult } from "../match/aid.js";
import type { CamperSessionOut, DetailResult, MoneyLineOut, PersonBookingOut } from "../match/details.js";
import type { BuildResult, HouseholdOut, MatchLink, PersonOut, SourceRecordOut } from "../match/build.js";
import type { ParsedSearch } from "../match/search.js";
import { keyIndex, searchIndex, type KeyIndex, type SortedKeys } from "./crmIndex.js";

/** One row of customers_admin.access_log: who opened what, never contact details. */
export interface AccessLogEntry {
  at: string;
  email: string;
  /**
   * The view, "person", "household", "summary", "access_list", "access_update";
   * for viewers "search" (targetId: what the box was read as, never the text),
   * "person_page" and "household_page".
   */
  action: string;
  targetId: string | null;
  rowCount: number;
}

export interface ListOptions {
  page: number;
  /** kept_apart only: one reason. */
  reason?: string;
  pageSize?: number;
}

/** Reads the customers tables the build writes (read-only for this account). */
export interface PreviewStore {
  summary(): Promise<PreviewSummary>;
  list(view: PreviewView, opts: ListOptions): Promise<PreviewListResponse>;
  person(id: string): Promise<PreviewPersonDetail | null>;
  household(id: string): Promise<PreviewHouseholdDetail | null>;
  /** PR 10: HubSpot's lists and the last read's counts (customers.hubspot_catalog), for Settings → HubSpot. */
  hubspotCatalog(): Promise<CrmHubspotCatalog>;
  /** PR 10b: what HubSpot changes (customers.hubspot_preview and its items), one page of one list. */
  hubspotPreview(view: HubspotPreviewView, page: number): Promise<HubspotPreviewPage>;
}

/** Match preview → HubSpot as the stores give it; the API adds the switch. */
export type HubspotPreviewPage = Omit<CrmHubspotPreviewResponse, "switch">;

/** A person page's HubSpot items: programs newest first, then the rest. */
export function toHubspotItems(rows: Array<{ kind: string; name: string | null; date: string | null }>): CrmHubspotItem[] {
  const rank = (k: string) => CRM_HUBSPOT_ITEM_KINDS.indexOf(k as CrmHubspotItemKind);
  return rows
    .filter((r) => rank(r.kind) >= 0)
    .map((r) => ({ kind: r.kind as CrmHubspotItemKind, name: r.name, date: r.date }))
    .sort((a, b) => rank(a.kind) - rank(b.kind) || (b.date ?? "").localeCompare(a.date ?? "") || (a.name ?? "").localeCompare(b.name ?? ""));
}

/** The preview's counts and one page of a list, from what the build wrote. */
export function hubspotPreviewPage(preview: HubspotPreview | null, builtAt: string | null, view: HubspotPreviewView, page: number): HubspotPreviewPage {
  const stats = preview?.stats ?? [];
  const state = stats.find((s) => s.metric === "state");
  const items = (preview?.items ?? []).filter((i) => i.itemKind === view).sort(previewItemOrder);
  const start = (page - 1) * HUBSPOT_PREVIEW_PAGE_SIZE;
  return {
    builtAt: preview ? builtAt : null,
    builtWith: state ? (state.dimension === "on" ? "on" : "off") : null,
    stats: stats.filter((s) => s.metric !== "state").map(({ metric, dimension, value }) => ({ metric, dimension, value })),
    view,
    page,
    pageSize: HUBSPOT_PREVIEW_PAGE_SIZE,
    total: items.length,
    items: items.slice(start, start + HUBSPOT_PREVIEW_PAGE_SIZE).map(toPreviewItem),
  };
}
/** Name, then the first HubSpot id: the same order as the BigQuery store's ORDER BY. */
export const previewItemOrder = (a: Pick<CrmHubspotPreviewItem, "hubspotName" | "hubspotIds">, b: Pick<CrmHubspotPreviewItem, "hubspotName" | "hubspotIds">) =>
  (a.hubspotName ?? "").toLowerCase().localeCompare((b.hubspotName ?? "").toLowerCase()) || (a.hubspotIds[0] ?? "").localeCompare(b.hubspotIds[0] ?? "");
const toPreviewItem = (i: HubspotPreview["items"][number]): CrmHubspotPreviewItem => ({
  kind: i.itemKind, rule: i.rule, hubspotIds: i.hubspotIds, hubspotName: i.hubspotName, hubspotKind: i.hubspotKind,
  personId: i.personId, personName: i.personName, householdId: i.householdId, householdLabel: i.householdLabel, n: i.n,
});

/**
 * What viewers see (PR 7): search, and the person and household pages, from
 * the customers tables and the activity the build joins in from the marts.
 * Campers are shown by first and last name and birth year only.
 */
export interface CrmStore {
  search(s: ParsedSearch, limit?: number): Promise<{ total: number; people: CrmSearchPerson[] }>;
  personPage(id: string): Promise<CrmPersonDetail | null>;
  householdPage(id: string): Promise<CrmHouseholdDetail | null>;
  /**
   * The source records a note on this person or household follows (PR 8):
   * a person's own records; a household's records that belong to it alone
   * (so a camper with two homes doesn't carry one home's notes to the other).
   * null when the person or household isn't in the latest build.
   */
  noteRecords(kind: NoteTargetKind, id: string): Promise<string[] | null>;
  /** What Remove needs: the person's records, emails and phones, and how many other people share each. */
  removalInfo(id: string): Promise<RemovalInfo | null>;
  /** Financial aid by season (sensitive level only). */
  householdAid(id: string): Promise<CrmAidRow[]>;
  /** The credit categories and line items the build counted, for Settings → Financial aid. */
  aidCandidates(): Promise<{ builtAt: string | null; candidates: AidCandidate[] }>;
  /**
   * Money (PR 7b, admins only): Campminder charges and credits and FareHarbor
   * booking totals by season, for a person or a household's visible members.
   * null when the person or household isn't in the latest build.
   */
  money(kind: NoteTargetKind, id: string): Promise<CrmMoneyResponse | null>;
  /** School spellings and their enrolled campers (customers.school_spellings), for Settings → Schools' cleanup. */
  schoolSpellings(): Promise<Array<{ entered: string; campers: number }>>;
}

/**
 * The person and household pages' detail (PR 7b) as the stores return it:
 * schools as entered (app.ts names them through Settings → Schools) and
 * booking amounts included (app.ts removes them for everyone but admins).
 */
export type StoreDetail = Omit<CrmDetail, "campminderStarts">;

export const toSession = (x: Pick<CamperSessionOut, "personId" | "season" | "sessionName" | "program" | "businessLine" | "statusCode" | "status" | "weekStart" | "weekEnd" | "start" | "end">): CrmCampSession => ({
  personId: x.personId, season: x.season, sessionName: x.sessionName, program: x.program, businessLine: x.businessLine, statusCode: x.statusCode, status: x.status,
  enrolled: x.statusCode === "EN", weekStart: x.weekStart, weekEnd: x.weekEnd, start: x.start, end: x.end,
});

/** One row per camper and season: what its sessions say (enrolled ones first). */
export function camperSeasons(rows: Array<Pick<CamperSessionOut, "personId" | "season" | "statusCode" | "school" | "schoolGrade" | "campGrade" | "gender" | "yearsAsCamper">>): CrmCamperSeason[] {
  const out = new Map<string, CrmCamperSeason>();
  const sorted = [...rows].sort((a, b) => Number(b.statusCode === "EN") - Number(a.statusCode === "EN"));
  for (const r of sorted) {
    const k = `${r.personId}|${r.season}`;
    const c = out.get(k) ?? { personId: r.personId, season: r.season, school: null, schoolGrade: null, campGrade: null, gender: null, yearsAsCamper: null };
    c.school ??= r.school;
    c.schoolGrade ??= r.schoolGrade;
    c.campGrade ??= r.campGrade;
    c.gender ??= r.gender;
    c.yearsAsCamper = Math.max(c.yearsAsCamper ?? 0, r.yearsAsCamper ?? 0) || null;
    out.set(k, c);
  }
  return [...out.values()].sort((a, b) => (a.personId < b.personId ? -1 : a.personId > b.personId ? 1 : b.season - a.season));
}

export const toBooking = (b: Pick<PersonBookingOut, "personId" | "bookingUuid" | "season" | "businessLine" | "company" | "item" | "status" | "serviceDate" | "bookedDate" | "guests" | "customerBreakdown" | "revenueCents">): CrmBooking => ({
  personId: b.personId, bookingUuid: b.bookingUuid, season: b.season, businessLine: b.businessLine, company: b.company, item: b.item, status: b.status, serviceDate: b.serviceDate, bookedDate: b.bookedDate,
  guests: b.guests, guestTypes: parseGuestTypes(b.customerBreakdown), cancelled: b.status === "cancelled", amount: b.revenueCents === null ? null : b.revenueCents / 100,
});

export const sessionOrder = (a: CrmCampSession, b: CrmCampSession) => b.season - a.season || (a.start ?? "").localeCompare(b.start ?? "") || a.sessionName.localeCompare(b.sessionName);
export const bookingOrder = (a: CrmBooking, b: CrmBooking) => (b.serviceDate ?? "").localeCompare(a.serviceDate ?? "") || a.bookingUuid.localeCompare(b.bookingUuid);

/** What Money needs of a booking. */
export type MoneyBooking = Pick<PersonBookingOut, "personId" | "bookingUuid" | "season" | "businessLine" | "item" | "status" | "serviceDate" | "guests" | "revenueCents">;

const lineRank = (l: string) => {
  const i = (BUSINESS_LINES_WITH_UNASSIGNED as readonly string[]).indexOf(l);
  return i < 0 ? BUSINESS_LINES_WITH_UNASSIGNED.length : i;
};

/**
 * Money by season from charges and credits and FareHarbor bookings (cents in,
 * dollars out). Bookings with an amount are listed by business line, in the
 * dashboard's order; bookings whose amount is hidden are left out.
 */
export function moneyBySeason(
  lines: Array<Pick<MoneyLineOut, "personId" | "season" | "type" | "category" | "item" | "sessionName" | "postDate" | "cents">>,
  bookings: MoneyBooking[],
): CrmMoneyResponse {
  type Group = { cents: number; lines: CrmMoneyBookingLine[] };
  const seasons = new Map<number, { lines: CrmMoneyLine[]; charges: number; credits: number; bookings: number; groups: Map<string, Group> }>();
  const at = (season: number) => seasons.get(season) ?? (seasons.set(season, { lines: [], charges: 0, credits: 0, bookings: 0, groups: new Map() }), seasons.get(season)!);
  for (const l of lines) {
    const s = at(l.season);
    s.lines.push({ personId: l.personId, season: l.season, type: l.type, category: l.category, item: l.item, sessionName: l.sessionName, postDate: l.postDate, amount: l.cents / 100 });
    if (l.type === "debit") s.charges += l.cents;
    else s.credits -= l.cents;
  }
  for (const b of bookings) {
    if (b.revenueCents === null) continue;
    const s = at(b.season);
    s.bookings += b.revenueCents;
    const g = s.groups.get(b.businessLine) ?? (s.groups.set(b.businessLine, { cents: 0, lines: [] }), s.groups.get(b.businessLine)!);
    g.cents += b.revenueCents;
    g.lines.push({ personId: b.personId, bookingUuid: b.bookingUuid, serviceDate: b.serviceDate, item: b.item, guests: b.guests, cancelled: b.status === "cancelled", amount: b.revenueCents / 100 });
  }
  return {
    seasons: [...seasons]
      .map(([season, t]) => ({
        season, charges: t.charges / 100, credits: t.credits / 100, net: (t.charges - t.credits) / 100, bookings: t.bookings / 100,
        lines: t.lines.sort((a, b) => (a.postDate ?? "").localeCompare(b.postDate ?? "") || (a.item ?? "").localeCompare(b.item ?? "")),
        bookingGroups: [...t.groups]
          .sort(([a], [b]) => lineRank(a) - lineRank(b) || a.localeCompare(b))
          .map(([businessLine, g]) => ({
            businessLine, total: g.cents / 100,
            lines: g.lines.sort((a, b) => (a.serviceDate ?? "").localeCompare(b.serviceDate ?? "") || a.bookingUuid.localeCompare(b.bookingUuid)),
          })),
      }))
      .sort((a, b) => b.season - a.season),
  };
}

/** Lines a Money reply holds (Campminder lines and bookings), for the access log. */
export const moneyLineCount = (m: CrmMoneyResponse) => m.seasons.reduce((a, s) => a + s.lines.length + s.bookingGroups.reduce((x, g) => x + g.lines.length, 0), 0);

export interface RemovalInfo {
  personId: string;
  sources: string[];
  /** source:source_id */
  records: string[];
  /** Email match keys and E.164 phones, each with how many other people have it. */
  emails: Array<{ value: string; others: number }>;
  phones: Array<{ value: string; others: number }>;
}

/** A note's target as stored: the id and the source records it follows. */
export interface NoteTarget {
  kind: NoteTargetKind;
  id: string;
  records: string[];
}

/** One removal: keyed hashes only, plus who, when, why and where the person still is. */
export interface RemovalWrite {
  removalId: string;
  personId: string;
  by: string;
  reason: string;
  sources: string[];
  rows: Array<{ hash: string; kind: "person" | "source" | "email" | "phone" }>;
}

/** Card numbers and SSNs, which notes must never hold (the self-check counts them; count only). */
export const CARD_PATTERN = String.raw`\b(?:\d[ -]?){12,18}\d\b`;
export const SSN_PATTERN = String.raw`\b\d{3}[- ]\d{2}[- ]\d{4}\b`;
export const looksSensitive = (text: string) => new RegExp(CARD_PATTERN).test(text) || new RegExp(SSN_PATTERN).test(text);

/** Campers: name and birth year only. Everyone else: no birth year. */
export function shapeMember(m: CrmMember): CrmMember {
  return m.role === "camper" || m.kind === "camper" ? { ...m, emails: [], phones: [] } : { ...m, birthYear: null };
}
const ROLE_ORDER = ["guardian", "camper", "other"];

/** The demo warehouse for viewers: one build and its activity, in memory. */
/** One store's lookups by id, built once (PR 7e: the API's memory copy uses this store too). */
const groupBy = <T>(rows: T[], key: (r: T) => string) => {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
};

/**
 * The CRM from data in memory: the demo and tests, and (PR 7e) customers-api's
 * copy of the build's tables. Everything is looked up by id or in sorted
 * search keys, so a search or page takes milliseconds on the full database.
 */
export class MemoryCrmStore implements CrmStore {
  private readonly people: Map<string, PersonOut>;
  private readonly households: Map<string, HouseholdOut>;
  private readonly membersOf: Map<string, BuildResult["members"]>;
  private readonly memberships: Map<string, BuildResult["members"]>;
  private readonly keys: KeyIndex;
  private readonly keysOf: Map<string, BuildResult["searchKeys"]>;
  private readonly keyHolders: Map<string, Set<string>>;
  private readonly recordsOf: Map<string, string[]>;
  private readonly householdRecords: Map<string, string[]>;
  private readonly personActivity: Map<string, NonNullable<ActivityResult>["people"]>;
  private readonly householdActivity: Map<string, NonNullable<ActivityResult>["households"]>;
  private readonly sessionsOf: Map<string, CamperSessionOut[]>;
  private readonly bookingsOf: Map<string, PersonBookingOut[]>;
  private readonly moneyOf: Map<string, MoneyLineOut[]>;
  private readonly factsOf: Map<string, DetailResult["householdFacts"][number]>;
  private readonly aidOf: Map<string, NonNullable<AidResult>["households"]>;
  private readonly hubspotOf: Map<string, PersonHubspotItem[]>;

  constructor(
    res: Pick<BuildResult, "people" | "households" | "members" | "searchKeys" | "sourceRecords">,
    private readonly activity: ActivityResult | null = null,
    private readonly aid: AidResult | null = null,
    /** Removed people's ids (the admin store's removals), hidden at once. */
    private readonly removed: () => Set<string> = () => new Set(),
    private readonly builtAt: string = new Date().toISOString(),
    private readonly details: DetailResult | null = null,
    /** PR 10b: person_hubspot. */
    hubspot: PersonHubspotItem[] | null = null,
  ) {
    this.people = new Map(res.people.map((p) => [p.personId, p]));
    this.households = new Map(res.households.map((h) => [h.householdId, h]));
    this.membersOf = groupBy(res.members, (m) => m.householdId);
    this.memberships = groupBy(res.members, (m) => m.personId);
    this.keys = keyIndex(res.searchKeys);
    const idKeys = res.searchKeys.filter((k) => k.kind === "email" || k.kind === "phone");
    this.keysOf = groupBy(idKeys, (k) => k.personId);
    this.keyHolders = new Map();
    for (const k of idKeys) {
      const id = `${k.kind}|${k.value}`;
      (this.keyHolders.get(id) ?? this.keyHolders.set(id, new Set()).get(id)!).add(k.personId);
    }
    this.recordsOf = new Map([...groupBy(res.sourceRecords, (r) => r.personId)].map(([id, rs]) => [id, rs.map(recordKey)]));
    this.householdRecords = new Map(
      [...groupBy(res.sourceRecords.filter((r) => r.householdIds.length === 1), (r) => r.householdIds[0]!)].map(([id, rs]) => [id, rs.map(recordKey)]),
    );
    // Newest season first, then business line, as the SQL orders them.
    const activityOrder = (a: { season: number; businessLine: string }, b: { season: number; businessLine: string }) => b.season - a.season || (a.businessLine < b.businessLine ? -1 : a.businessLine > b.businessLine ? 1 : 0);
    this.personActivity = groupBy([...(activity?.people ?? [])].sort(activityOrder), (a) => a.personId);
    this.householdActivity = groupBy([...(activity?.households ?? [])].sort(activityOrder), (a) => a.householdId);
    this.sessionsOf = groupBy(details?.camperSessions ?? [], (x) => x.personId);
    this.bookingsOf = groupBy(details?.personBookings ?? [], (x) => x.personId);
    this.moneyOf = groupBy(details?.moneyLines ?? [], (x) => x.personId);
    this.factsOf = new Map((details?.householdFacts ?? []).map((f) => [f.householdId, f]));
    this.aidOf = groupBy([...(aid?.households ?? [])].sort((a, b) => b.season - a.season), (h) => h.householdId);
    this.hubspotOf = groupBy(hubspot ?? [], (x) => x.personId);
  }

  /** Rows held, by kind (the self-check and the load log; counts only). */
  counts() {
    return {
      people: this.people.size, households: this.households.size, searchKeys: Object.values(this.keys).reduce((a, k: SortedKeys) => a + k.size, 0) - this.keys.emailNoDots.size,
      sessions: this.details?.camperSessions.length ?? 0, bookings: this.details?.personBookings.length ?? 0, moneyLines: this.details?.moneyLines.length ?? 0,
    };
  }

  private visible(id: string, removed = this.removed()) {
    return !removed.has(id);
  }
  private of<T>(m: Map<string, T[]>, ids: Iterable<string>): T[] {
    const out: T[] = [];
    for (const id of ids) for (const r of m.get(id) ?? []) out.push(r);
    return out;
  }
  /** Full detail (PR 7b) for these people. */
  private detailFor(ids: Set<string>): StoreDetail {
    const sessions = this.of(this.sessionsOf, ids);
    return {
      sessions: sessions.map(toSession).sort(sessionOrder),
      camperSeasons: camperSeasons(sessions),
      bookings: this.of(this.bookingsOf, ids).map(toBooking).sort(bookingOrder),
    };
  }
  private householdIds(id: string) {
    const removed = this.removed();
    return new Set((this.membersOf.get(id) ?? []).filter((m) => this.visible(m.personId, removed)).map((m) => m.personId));
  }

  private refs(personId: string) {
    return (this.memberships.get(personId) ?? [])
      .map((m) => ({ householdId: m.householdId, label: this.households.get(m.householdId)?.label ?? "Household", role: m.role }))
      .sort((a, b) => a.label.toLowerCase().localeCompare(b.label.toLowerCase()) || (a.householdId < b.householdId ? -1 : 1));
  }

  async search(s: ParsedSearch, limit = CRM_SEARCH_LIMIT) {
    const removed = this.removed();
    const hits: PersonOut[] = [];
    for (const id of searchIndex(s, this.keys)) {
      const p = this.people.get(id);
      if (p && this.visible(id, removed)) hits.push(p);
    }
    // Case doesn't change the order ("de la Cruz" files under D), as in the SQL.
    const key = (p: PersonOut) => `${(p.lastName ?? "").toLowerCase()}\u0000${(p.firstName ?? "").toLowerCase()}\u0000${p.personId}`;
    hits.sort((a, b) => (key(a) < key(b) ? -1 : 1));
    return {
      total: hits.length,
      people: hits.slice(0, limit).map((p) => ({
        personId: p.personId, kind: p.kind, firstName: p.firstName, lastName: p.lastName, birthYear: p.kind === "camper" ? p.birthYear : null,
        city: p.address?.city ?? null, state: p.address?.state ?? null, zip: p.address?.zip ?? null, sources: p.sources, households: this.refs(p.personId),
      })),
    };
  }

  async personPage(id: string): Promise<CrmPersonDetail | null> {
    const p = this.people.get(id);
    if (!p || !this.visible(id)) return null;
    const camper = p.kind === "camper";
    return {
      person: {
        personId: p.personId, kind: p.kind, firstName: p.firstName, lastName: p.lastName,
        emails: camper ? [] : p.emails, phones: camper ? [] : p.phones, address: camper ? null : p.address,
        birthYear: camper ? p.birthYear : null, emailConsent: camper ? null : p.emailConsent, sources: p.sources,
      },
      households: this.refs(id).map((r) => ({ ...r, memberCount: this.households.get(r.householdId)?.memberCount ?? 0 })),
      activity: (this.personActivity.get(id) ?? []).map(({ season, businessLine, campSessions, bookings, guests }) => ({ season, businessLine, campSessions, bookings, guests })),
      detail: { campminderStarts: {}, ...this.detailFor(new Set([id])) },
      hubspot: toHubspotItems((this.hubspotOf.get(id) ?? []).map((x) => ({ kind: x.itemKind, name: x.itemName, date: x.itemDate }))),
    };
  }

  async householdPage(id: string): Promise<CrmHouseholdDetail | null> {
    const h = this.households.get(id);
    if (!h) return null;
    const rows = this.householdActivity.get(id) ?? [];
    const removed = this.removed();
    const members = (this.membersOf.get(id) ?? [])
      .filter((m) => this.visible(m.personId, removed) && this.people.has(m.personId))
      .map((m) => {
        const p = this.people.get(m.personId)!;
        return shapeMember({ personId: p.personId, role: m.role, kind: p.kind, firstName: p.firstName, lastName: p.lastName, birthYear: p.birthYear, emails: p.emails, phones: p.phones, sources: p.sources });
      })
      .sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || (`${a.lastName} ${a.firstName}`.toLowerCase() + a.personId < `${b.lastName} ${b.firstName}`.toLowerCase() + b.personId ? -1 : 1));
    return {
      household: {
        householdId: h.householdId, label: h.label, address: h.address, memberCount: h.memberCount, camperCount: h.camperCount, guardianCount: h.guardianCount,
        firstSeason: rows[0]?.firstSeason ?? null, latestSeason: rows[0]?.latestSeason ?? null,
      },
      members,
      activity: rows.map(({ season, businessLine, campSessions, campers, bookings, guests }): CrmActivityRow => ({ season, businessLine, campSessions, campers, bookings, guests })),
      detail: { campminderStarts: {}, ...this.detailFor(this.householdIds(id)) },
      facts: this.facts(id),
    };
  }

  private facts(id: string): CrmHouseholdFacts | null {
    const f = this.factsOf.get(id);
    if (!f) return null;
    return { distanceMiles: f.distanceMiles, location: f.lat !== null && f.lon !== null ? { lat: f.lat, lon: f.lon } : null, parentOccupations: f.parentOccupations, heardAbout: f.heardAbout };
  }

  async money(kind: NoteTargetKind, id: string): Promise<CrmMoneyResponse | null> {
    let ids: Set<string>;
    if (kind === "person") {
      if (!this.people.has(id) || !this.visible(id)) return null;
      ids = new Set([id]);
    } else {
      if (!this.households.has(id)) return null;
      ids = this.householdIds(id);
    }
    return moneyBySeason(this.of(this.moneyOf, ids), this.of(this.bookingsOf, ids));
  }

  async schoolSpellings() {
    return this.details?.schools ?? [];
  }

  async noteRecords(kind: NoteTargetKind, id: string): Promise<string[] | null> {
    if (kind === "person") {
      if (!this.people.has(id) || !this.visible(id)) return null;
      return [...(this.recordsOf.get(id) ?? [])].sort();
    }
    if (!this.households.has(id)) return null;
    return [...(this.householdRecords.get(id) ?? [])].sort();
  }

  async removalInfo(id: string): Promise<RemovalInfo | null> {
    const p = this.people.get(id);
    if (!p || !this.visible(id)) return null;
    const mine = this.keysOf.get(id) ?? [];
    const keys = (kind: "email" | "phone") =>
      [...new Set(mine.filter((k) => k.kind === kind).map((k) => k.value))].sort().map((value) => {
        const holders = this.keyHolders.get(`${kind}|${value}`) ?? new Set<string>();
        return { value, others: holders.size - (holders.has(id) ? 1 : 0) };
      });
    return { personId: id, sources: p.sources, records: [...(this.recordsOf.get(id) ?? [])].sort(), emails: keys("email"), phones: keys("phone") };
  }

  async householdAid(id: string): Promise<CrmAidRow[]> {
    return (this.aidOf.get(id) ?? []).map((h) => ({ season: h.season, aid: h.cents > 0, amount: h.cents / 100, lines: h.lines }));
  }

  async aidCandidates() {
    return {
      builtAt: this.aid ? this.builtAt : null,
      candidates: (this.aid?.candidates ?? []).map((c) => ({ kind: c.kind, value: c.value, lines: c.lines, total: c.cents / 100 })),
    };
  }
}

/** customers_admin: the access log, and the removals table the ingest reads. */
export interface AdminStore {
  /** Creates access_log and removals if missing. */
  ensureTables(): Promise<void>;
  logAccess(entry: AccessLogEntry): Promise<void>;
  /** The latest entries for an action (self-check and tests). */
  readAccessLog(action: string, limit: number): Promise<AccessLogEntry[]>;
  /** Access → Access log: the latest rows, newest first, optionally of one person (email) or action; self-check rows left out. */
  listAccessLog(filter: { email?: string; action?: string }, limit: number): Promise<AccessLogEntry[]>;
  /** BigQuery: how the last access-log row was written (streamed, or the DML fallback). */
  lastLogWrite?: "stream" | "dml" | null;
  /** The ingest's removals query (self-check): how many hashes. */
  countRemovals(): Promise<number>;

  // Notes (PR 8): customers_admin.notes, and note_versions (previous text, 30 days).
  /** Notes on this target: by its id, or through any of the source records it follows. Newest first. */
  listNotes(t: NoteTarget): Promise<CrmNote[]>;
  addNote(t: NoteTarget, noteId: string, body: string, by: string): Promise<void>;
  /** Moves the old text to note_versions. false when there's no such note. */
  editNote(noteId: string, body: string, by: string): Promise<boolean>;
  /** A hard delete (BigQuery's 7-day time travel is the only undo), versions included. */
  deleteNote(noteId: string): Promise<boolean>;
  /** Every note on this target (Remove); how many were deleted. */
  deleteNotesFor(t: NoteTarget): Promise<number>;
  /** Notes and earlier versions that look like a card number or SSN (self-check; a count only). */
  countSensitiveNotes(): Promise<number>;

  // Removals (PR 8).
  addRemoval(r: RemovalWrite): Promise<void>;
  listRemovals(): Promise<CrmRemovalRow[]>;
  /** Deletes the removal's rows and records when it was undone (ingestion reads it again). false when unknown. */
  undoRemoval(removalId: string, by: string): Promise<boolean>;
  /** People removed but maybe still in the latest build: hidden at once. */
  removedPersonIds(): Promise<string[]>;

  // Financial aid rules (PR 8): which credit categories and line items count as aid.
  getAidRules(): Promise<AidRule[]>;
  setAidRules(rules: AidRule[], by: string): Promise<void>;

  // Settings → HubSpot (PR 10): the latest saved settings (defaults before any), read by the ingest too.
  getHubspotSettings(): Promise<CrmHubspotSettings>;
  setHubspotSettings(settings: CrmHubspotSettings, by: string): Promise<void>;

  // PR 10b: HubSpot in the customer database on or off (customers_admin.hubspot_join, latest row; read by the build).
  getHubspotSwitch(): Promise<CrmHubspotSwitch>;
  setHubspotSwitch(on: boolean, by: string): Promise<void>;
}

/** Person and household ids as the build makes them (p_ / h_ and a hex hash). */
export const isPersonId = (id: string) => /^p_[0-9a-f]{16}$/.test(id);
export const isHouseholdId = (id: string) => /^h_[0-9a-f]{16}$/.test(id);

const recordKey = (r: { source: string; sourceId: string }) => `${r.source}:${r.sourceId}`;
const shuffleKey = (l: MatchLink) => createHash("sha256").update(`${l.a}|${l.b}`).digest("hex");

/** A row of customers.hubspot_catalog, as both stores read it. */
export interface HubspotCatalogRow {
  kind: string;
  name: string | null;
  label: string | null;
  fieldType: string | null;
  choiceValues: string[];
  choiceLabels: string[];
  n: number | null;
  readAt: string | null;
}

/** customers.hubspot_catalog rows → what Settings → HubSpot shows, sorted by label. */
export function hubspotCatalogFrom(rows: HubspotCatalogRow[]): CrmHubspotCatalog {
  const byLabel = <T extends { label: string }>(xs: T[]) => xs.sort((a, b) => a.label.localeCompare(b.label, "en", { sensitivity: "base" }));
  const props = (kind: string) =>
    byLabel(rows.filter((r) => r.kind === kind && r.name).map((r) => ({
      name: r.name!, label: r.label ?? r.name!, type: r.fieldType ?? "string",
      options: r.choiceValues.map((value, i) => ({ value, label: r.choiceLabels[i] ?? value })),
    })));
  const labels = (kind: string) => byLabel(rows.filter((r) => r.kind === kind && r.name).map((r) => ({ id: r.name!, label: r.label ?? r.name! })));
  const readAt = rows.map((r) => r.readAt).filter((x): x is string => !!x).sort().pop() ?? null;
  return {
    readAt,
    contactProperties: props("contact_property"),
    dealProperties: props("deal_property"),
    contactLabels: labels("contact_label"),
    dealLabels: labels("deal_label"),
    counts: rows.filter((r) => r.kind === "count" && r.name).map((r) => ({ name: r.name!, n: r.n ?? 0 })),
    typeCounts: rows.filter((r) => r.kind === "type_count" && r.name).map((r) => ({ value: r.name!, n: r.n ?? 0 })).sort((a, b) => b.n - a.n || a.value.localeCompare(b.value)),
  };
}

/** The demo warehouse: one build of made-up people, kept in memory. */
export class MemoryPreviewStore implements PreviewStore {
  private readonly records = new Map<string, SourceRecordOut>();
  /** PR 10: HubSpot's lists as the build copied them (the demo's are made up). */
  hubspotCatalogRows: HubspotCatalogRow[] = [];
  async hubspotCatalog() {
    return hubspotCatalogFrom(this.hubspotCatalogRows);
  }
  /** PR 10b: the preview the build wrote (null before one). */
  hubspotPreviewData: HubspotPreview | null = null;
  async hubspotPreview(view: HubspotPreviewView, page: number) {
    return hubspotPreviewPage(this.hubspotPreviewData, this.builtAt, view, page);
  }
  constructor(
    private readonly res: BuildResult,
    private readonly builtAt: string | null = new Date().toISOString(),
    private readonly idChangesAt: string = new Date().toISOString(),
  ) {
    for (const r of res.sourceRecords) this.records.set(recordKey(r), r);
  }

  async summary(): Promise<PreviewSummary> {
    return { builtAt: this.builtAt, stats: this.builtAt ? this.res.stats : [] };
  }

  private personRow(p: PersonOut): PreviewPersonRow {
    return { personId: p.personId, kind: p.kind, firstName: p.firstName, lastName: p.lastName, emails: p.emails, phones: p.phones, sources: p.sources, recordCount: p.recordCount, householdCount: p.householdIds.length };
  }
  private householdRow(h: HouseholdOut): PreviewHouseholdRow {
    return { householdId: h.householdId, label: h.label, city: h.address?.city ?? null, state: h.address?.state ?? null, zip: h.address?.zip ?? null, memberCount: h.memberCount, camperCount: h.camperCount, guardianCount: h.guardianCount, campminderHouseholdIds: h.campminderHouseholdIds };
  }
  private side(key: string) {
    const r = this.records.get(key);
    return { record: key, source: r?.source ?? key.split(":")[0]!, firstName: r?.firstName ?? null, lastName: r?.lastName ?? null, personId: r?.personId ?? null };
  }
  private linkRow(l: MatchLink): PreviewLinkRow {
    return { rule: l.rule, blocked: l.blocked, reason: l.reason, a: this.side(l.a), b: this.side(l.b) };
  }
  private sourceRecord(r: SourceRecordOut): PreviewSourceRecord {
    return { record: recordKey(r), source: r.source, sourceId: r.sourceId, kind: r.kind, personId: r.personId, firstName: r.firstName, lastName: r.lastName, emails: r.emails, phones: r.phones, addressKey: r.addressKey, guarded: r.guarded };
  }
  private idChangeRow(c: BuildResult["idChanges"][number]): PreviewIdChangeRow {
    return { changedAt: this.idChangesAt, kind: c.kind, oldId: c.oldId, newId: c.newId, reason: c.reason };
  }

  async list(view: PreviewView, opts: ListOptions): Promise<PreviewListResponse> {
    const pageSize = opts.pageSize ?? PREVIEW_PAGE_SIZE;
    const page = <T>(all: T[]) => ({ page: opts.page, pageSize, total: all.length, rows: all.slice((opts.page - 1) * pageSize, opts.page * pageSize) });
    const byRecords = (a: PersonOut, b: PersonOut) => b.recordCount - a.recordCount || (a.personId < b.personId ? -1 : 1);
    switch (view) {
      case "largest_people":
        return { view, ...page([...this.res.people].sort(byRecords).map((p) => this.personRow(p))) };
      case "overlap":
        return { view, ...page(this.res.people.filter((p) => p.sources.length > 1).sort(byRecords).map((p) => this.personRow(p))) };
      case "largest_households":
        return { view, ...page([...this.res.households].sort((a, b) => b.memberCount - a.memberCount || (a.householdId < b.householdId ? -1 : 1)).map((h) => this.householdRow(h))) };
      case "kept_apart":
        return {
          view,
          ...page(
            this.res.links
              .filter((l) => l.blocked && (!opts.reason || l.reason === opts.reason))
              .sort((a, b) => (shuffleKey(a) < shuffleKey(b) ? -1 : 1))
              .map((l) => this.linkRow(l)),
          ),
        };
      case "guarded":
        return { view, ...page([...this.res.guards].sort((a, b) => b.records - a.records || (a.kind + a.value < b.kind + b.value ? -1 : 1))) };
      case "id_changes":
        return { view, ...page(this.res.idChanges.map((c) => this.idChangeRow(c))) };
    }
  }

  async person(id: string): Promise<PreviewPersonDetail | null> {
    const p = this.res.people.find((x) => x.personId === id);
    if (!p) return null;
    const records = this.res.sourceRecords.filter((r) => r.personId === id);
    const keys = new Set(records.map(recordKey));
    return {
      person: { ...this.personRow(p), address: p.address, birthYear: p.birthYear, emailConsent: p.emailConsent },
      households: this.res.households.filter((h) => p.householdIds.includes(h.householdId)).map((h) => ({ householdId: h.householdId, label: h.label, memberCount: h.memberCount })),
      records: records.map((r) => this.sourceRecord(r)),
      links: this.res.links.filter((l) => keys.has(l.a) || keys.has(l.b)).map((l) => this.linkRow(l)),
      idChanges: this.res.idChanges.filter((c) => c.oldId === id || c.newId === id).map((c) => this.idChangeRow(c)),
    };
  }

  async household(id: string): Promise<PreviewHouseholdDetail | null> {
    const h = this.res.households.find((x) => x.householdId === id);
    if (!h) return null;
    const records = this.res.sourceRecords.filter((r) => r.householdIds.includes(id));
    const keys = new Set(records.map(recordKey));
    const people = new Map(this.res.people.map((p) => [p.personId, p]));
    return {
      household: { ...this.householdRow(h), address: h.address },
      members: this.res.members
        .filter((m) => m.householdId === id)
        .map((m) => {
          const p = people.get(m.personId)!;
          return { personId: m.personId, role: m.role, kind: p.kind, firstName: p.firstName, lastName: p.lastName, sources: p.sources, recordCount: p.recordCount };
        }),
      records: records.map((r) => this.sourceRecord(r)),
      links: this.res.links.filter((l) => l.rule.startsWith("household_") && (keys.has(l.a) || keys.has(l.b))).map((l) => this.linkRow(l)),
    };
  }
}

interface MemoryNote extends Omit<CrmNote, "versions"> {
  records: string[];
}
interface MemoryVersion {
  noteId: string;
  body: string;
  writtenBy: string | null;
  writtenAt: string | null;
  replacedAt: string;
}

export class MemoryAdminStore implements AdminStore {
  readonly log: AccessLogEntry[] = [];
  tables = false;
  notes: MemoryNote[] = [];
  versions: MemoryVersion[] = [];
  removals: Array<RemovalWrite["rows"][number] & { removalId: string; by: string; at: string; reason: string | null; sources: string[]; personId: string | null }> = [];
  undos: Array<{ removalId: string; by: string; at: string }> = [];
  aidRules: AidRule[] = [];
  hubspotSettings: CrmHubspotSettings = DEFAULT_CRM_HUBSPOT_SETTINGS;
  private last = 0;
  /** Strictly increasing times, so "newest first" is well defined in tests. */
  private now() {
    this.last = Math.max(Date.now(), this.last + 1);
    return new Date(this.last).toISOString();
  }
  removedIds = () => new Set(this.removals.filter((r) => r.kind === "person" && r.personId).map((r) => r.personId!));
  async ensureTables() {
    this.tables = true;
  }
  async logAccess(entry: AccessLogEntry) {
    this.log.push(entry);
  }
  async readAccessLog(action: string, limit: number) {
    return this.log.filter((e) => e.action === action).slice(-limit).reverse();
  }
  async listAccessLog(filter: { email?: string; action?: string }, limit: number) {
    return this.log
      .filter((e) => !e.action.startsWith("selfcheck") && (!filter.email || e.email === filter.email) && (!filter.action || e.action === filter.action))
      .slice(-limit)
      .reverse();
  }
  async countRemovals() {
    return new Set(this.removals.map((r) => r.hash)).size;
  }

  private follows(n: MemoryNote, t: NoteTarget) {
    return n.targetKind === t.kind && (n.targetId === t.id || n.records.some((r) => t.records.includes(r)));
  }
  async listNotes(t: NoteTarget): Promise<CrmNote[]> {
    return this.notes
      .filter((n) => this.follows(n, t))
      .sort((a, b) => (a.createdAt! < b.createdAt! ? 1 : -1))
      .map(({ records: _r, ...n }) => ({
        ...n,
        versions: this.versions.filter((v) => v.noteId === n.noteId).sort((a, b) => (a.replacedAt < b.replacedAt ? 1 : -1)).map(({ noteId: _n, ...v }) => v),
      }));
  }
  /** Every note with the records it follows (PR 7e: the memory copy of notes). */
  async allNotes(): Promise<Array<CrmNote & { records: string[] }>> {
    return this.notes.map((n) => ({
      ...n,
      records: [...n.records],
      versions: this.versions.filter((v) => v.noteId === n.noteId).sort((a, b) => (a.replacedAt < b.replacedAt ? 1 : -1)).map(({ noteId: _n, ...v }) => v),
    }));
  }
  async addNote(t: NoteTarget, noteId: string, body: string, by: string) {
    this.notes.push({ noteId, targetKind: t.kind, targetId: t.id, records: [...t.records], body, createdBy: by, createdAt: this.now(), editedBy: null, editedAt: null });
  }
  async editNote(noteId: string, body: string, by: string) {
    const n = this.notes.find((x) => x.noteId === noteId);
    if (!n) return false;
    this.versions.push({ noteId, body: n.body, writtenBy: n.editedBy ?? n.createdBy, writtenAt: n.editedAt ?? n.createdAt, replacedAt: this.now() });
    Object.assign(n, { body, editedBy: by, editedAt: this.now() });
    return true;
  }
  async deleteNote(noteId: string) {
    const before = this.notes.length;
    this.notes = this.notes.filter((n) => n.noteId !== noteId);
    this.versions = this.versions.filter((v) => v.noteId !== noteId);
    return this.notes.length < before;
  }
  async deleteNotesFor(t: NoteTarget) {
    const ids = new Set(this.notes.filter((n) => this.follows(n, t)).map((n) => n.noteId));
    this.notes = this.notes.filter((n) => !ids.has(n.noteId));
    this.versions = this.versions.filter((v) => !ids.has(v.noteId));
    return ids.size;
  }
  async countSensitiveNotes() {
    return [...this.notes.map((n) => n.body), ...this.versions.map((v) => v.body)].filter(looksSensitive).length;
  }

  async addRemoval(r: RemovalWrite) {
    const at = this.now();
    for (const row of r.rows) {
      const person = row.kind === "person";
      this.removals.push({ ...row, removalId: r.removalId, by: r.by, at, reason: person ? r.reason : null, sources: person ? r.sources : [], personId: person ? r.personId : null });
    }
  }
  async listRemovals(): Promise<CrmRemovalRow[]> {
    const ids = [...new Set(this.removals.map((r) => r.removalId))];
    return ids
      .map((removalId) => {
        const rows = this.removals.filter((r) => r.removalId === removalId);
        const p = rows.find((r) => r.kind === "person");
        return { removalId, removedAt: rows[0]!.at, removedBy: rows[0]!.by, reason: p?.reason ?? null, sources: p?.sources ?? [], identifiers: rows.filter((r) => r.kind !== "person").length };
      })
      .sort((a, b) => (a.removedAt < b.removedAt ? 1 : -1));
  }
  async undoRemoval(removalId: string, by: string) {
    const before = this.removals.length;
    this.removals = this.removals.filter((r) => r.removalId !== removalId);
    if (this.removals.length === before) return false;
    this.undos.push({ removalId, by, at: this.now() });
    return true;
  }
  async removedPersonIds() {
    return [...this.removedIds()];
  }

  async getAidRules() {
    return [...this.aidRules].sort((a, b) => (a.kind + a.value < b.kind + b.value ? -1 : 1));
  }
  async setAidRules(rules: AidRule[]) {
    this.aidRules = rules.map((r) => ({ kind: r.kind, value: r.value }));
  }
  async getHubspotSettings() {
    return structuredClone(this.hubspotSettings);
  }
  async setHubspotSettings(settings: CrmHubspotSettings) {
    this.hubspotSettings = structuredClone(settings);
  }
  hubspotSwitch: CrmHubspotSwitch = { on: false, setBy: null, setAt: null };
  async getHubspotSwitch() {
    return { ...this.hubspotSwitch };
  }
  async setHubspotSwitch(on: boolean, by: string) {
    this.hubspotSwitch = { on, setBy: by, setAt: this.now().replace(/\.\d+Z$/, "Z") };
  }
}
