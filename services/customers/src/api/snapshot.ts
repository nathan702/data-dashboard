import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { BigQuery } from "@google-cloud/bigquery";
import type { Logger } from "../log.js";
import type { ActivityResult } from "../match/activity.js";
import type { AidResult } from "../match/aid.js";
import type { BuildResult, HouseholdOut, MemberOut, PersonOut, SourceRecordOut } from "../match/build.js";
import type { DetailResult } from "../match/details.js";
import type { PersonHubspotItem } from "../match/hubspot.js";
import type { ParsedSearch, SearchKey } from "../match/search.js";
import type { ContactSource, PersonKind } from "../types.js";
import { MemoryCrmStore, type AdminStore, type CrmStore } from "./store.js";

/**
 * PR 7e: customers-api's copy of the build's tables, held in memory.
 *
 * BigQuery answers each query in half a second at best, so a page of several
 * queries took 2–3 s. The instance loads the tables the CRM pages read (about
 * 100 MB in BigQuery) into a MemoryCrmStore and answers searches and pages
 * from it in milliseconds. Nothing is written anywhere new: the same account
 * reads the same tables, and the copy is gone when the instance stops.
 *
 * The copy is labelled with the tables' last change; a newer build is loaded
 * whole and swapped in at once, so a page never mixes two builds. Until a
 * copy is ready (just after a start), every call goes to BigQuery as before.
 */

type Row = Record<string, unknown>;

/** The tables the copy holds, and the columns read from each. */
export const SNAPSHOT_TABLES: Record<string, string[]> = {
  people: ["person_id", "kind", "first_name", "last_name", "emails", "phones", "address_line1", "address_line2", "city", "state", "zip", "birth_year", "email_consent", "sources", "record_count"],
  households: ["household_id", "label", "address_line1", "address_line2", "city", "state", "zip", "member_count", "camper_count", "guardian_count"],
  household_members: ["household_id", "person_id", "role"],
  search_keys: ["person_id", "kind", "value"],
  // Only what notes and Remove need of each record (no names or contact details).
  source_records: ["source", "source_id", "person_id", "household_ids"],
  person_activity: ["person_id", "season", "business_line", "camp_sessions", "bookings", "guests"],
  household_activity: ["household_id", "season", "business_line", "camp_sessions", "campers", "bookings", "guests", "first_season", "latest_season"],
  aid_candidates: ["kind", "value", "lines", "total_cents", "built_at"],
  household_aid: ["household_id", "season", "amount_cents", "lines"],
  camper_sessions: [
    "person_id", "season", "session_name", "program", "business_line", "status_code", "status", "week_start", "week_end", "session_start", "session_end",
    "gender", "camp_grade", "school_grade", "school", "years_as_camper",
  ],
  person_bookings: ["person_id", "booking_uuid", "season", "business_line", "company", "item_name", "status", "service_date", "booked_date", "guests", "customer_breakdown", "revenue_cents"],
  money_lines: ["person_id", "season", "line_type", "category", "item", "session_name", "post_date", "amount_cents"],
  household_facts: ["household_id", "season", "lat", "lon", "distance_miles", "parent_occupations", "heard_about"],
  school_spellings: ["entered", "campers"],
  // PR 10b: the person page's HubSpot section.
  person_hubspot: ["person_id", "item_kind", "item_name", "item_date"],
};

/** Rows per tabledata.list call; calls run CONCURRENCY at a time. */
const PAGE_ROWS = 10_000;
const CONCURRENCY = 12;

/** BigQuery's DATE and TIMESTAMP come back as objects holding `value`. */
const plain = (v: unknown): unknown => (v && typeof v === "object" && !Array.isArray(v) && "value" in v ? (v as { value: unknown }).value : v);
const str = (v: unknown) => {
  const p = plain(v);
  return p === null || p === undefined ? null : String(p);
};
/** A time as the BigQuery store formats it (FORMAT_TIMESTAMP '%Y-%m-%dT%H:%M:%SZ'): whole seconds; tabledata.list gives fractions. */
export const isoSeconds = (v: string | null) => {
  if (v === null) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : d.toISOString().replace(/\.\d+Z$/, "Z");
};
const num = (v: unknown) => {
  const p = plain(v);
  return p === null || p === undefined ? null : Number(p);
};
const n0 = (v: unknown) => num(v) ?? 0;
const arr = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(plain(x))) : []);
const address = (r: Row) =>
  r.address_line1 || r.city || r.zip ? { line1: str(r.address_line1), line2: str(r.address_line2), city: str(r.city), state: str(r.state), zip: str(r.zip) } : null;

/** Runs the tasks `limit` at a time. */
/** At most `limit` calls at once, across every table being read. */
export class Limiter {
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.active >= this.limit) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

export interface SnapshotData {
  /** The tables' last change when the load started (the copy's label). */
  version: string;
  builtAt: string;
  build: Pick<BuildResult, "people" | "households" | "members" | "searchKeys" | "sourceRecords">;
  activity: ActivityResult;
  aid: AidResult;
  details: DetailResult;
  hubspot: PersonHubspotItem[];
  rows: Record<string, number>;
}

/** Where the copy comes from: BigQuery, or (tests) anything that gives the same rows. */
export interface SnapshotSource {
  /** The tables' last change (a cheap metadata query); null when they aren't built. */
  version(): Promise<string | null>;
  read(table: string, columns: string[]): Promise<Row[]>;
}

export class BigQuerySnapshotSource implements SnapshotSource {
  private readonly calls = new Limiter(CONCURRENCY);
  constructor(
    private readonly bq: BigQuery,
    private readonly location = "US",
    private readonly dataset = "customers",
  ) {}
  async version() {
    const names = Object.keys(SNAPSHOT_TABLES);
    const [rows] = await this.bq.query({
      query: `SELECT COUNT(*) AS n, CAST(MAX(last_modified_time) AS STRING) AS changed FROM \`${this.dataset}.__TABLES__\` WHERE table_id IN UNNEST(@names)`,
      params: { names },
      types: { names: ["STRING"] },
      location: this.location,
    });
    const r = (rows as Row[])[0];
    return r && Number(r.n) === names.length ? String(r.changed) : null;
  }
  async read(table: string, columns: string[]) {
    const t = this.bq.dataset(this.dataset).table(table);
    const [meta] = await t.getMetadata();
    const total = Number(meta.numRows ?? 0);
    const starts: number[] = [];
    for (let s = 0; s < total; s += PAGE_ROWS) starts.push(s);
    const pages = await Promise.all(
      starts.map((start) => this.calls.run(async () => {
        const out: Row[] = [];
        // A page can come back short (BigQuery caps a reply's size): ask again from where it stopped.
        while (out.length < Math.min(PAGE_ROWS, total - start)) {
          const [rows] = await t.getRows({ startIndex: String(start + out.length), maxResults: Math.min(PAGE_ROWS, total - start) - out.length, selectedFields: columns.join(","), autoPaginate: false });
          if (!rows.length) break;
          for (const r of rows as Row[]) out.push(r);
        }
        // A table rewritten while it was read: the caller keeps the old copy.
        if (out.length !== Math.min(PAGE_ROWS, total - start)) throw new Error(`short read of ${table}`);
        return out;
      })),
    );
    const all: Row[] = [];
    for (const p of pages) for (const r of p) all.push(r);
    return all;
  }
}

/** Reads every table of the copy and shapes it as the build gave it. */
export async function loadSnapshot(source: SnapshotSource): Promise<SnapshotData | null> {
  const version = await source.version();
  if (!version) return null;
  const names = Object.keys(SNAPSHOT_TABLES);
  const read = await Promise.all(names.map((n) => source.read(n, SNAPSHOT_TABLES[n]!)));
  const t = Object.fromEntries(names.map((n, i) => [n, read[i]!])) as Record<string, Row[]>;
  const people: PersonOut[] = t.people!.map((r) => ({
    personId: String(r.person_id), kind: (str(r.kind) ?? "customer") as PersonKind, firstName: str(r.first_name), lastName: str(r.last_name),
    emails: arr(r.emails), phones: arr(r.phones), address: address(r), birthYear: num(r.birth_year),
    emailConsent: typeof plain(r.email_consent) === "boolean" ? (plain(r.email_consent) as boolean) : null,
    sources: arr(r.sources) as ContactSource[], recordCount: n0(r.record_count), householdIds: [],
  }));
  const households: HouseholdOut[] = t.households!.map((r) => ({
    householdId: String(r.household_id), label: str(r.label) ?? "Household", address: address(r), campminderHouseholdIds: [],
    memberCount: n0(r.member_count), camperCount: n0(r.camper_count), guardianCount: n0(r.guardian_count),
  }));
  const members: MemberOut[] = t.household_members!.map((r) => ({ householdId: String(r.household_id), personId: String(r.person_id), role: (str(r.role) ?? "other") as MemberOut["role"] }));
  const searchKeys: SearchKey[] = t.search_keys!.map((r) => ({ personId: String(r.person_id), kind: String(r.kind) as SearchKey["kind"], value: String(r.value) }));
  const sourceRecords = t.source_records!.map(
    (r) =>
      ({ source: String(r.source) as ContactSource, sourceId: String(r.source_id), personId: String(r.person_id ?? ""), householdIds: arr(r.household_ids) }) as SourceRecordOut,
  );
  const line = (r: Row) => str(r.business_line) ?? "unassigned";
  const activity: ActivityResult = {
    people: t.person_activity!.map((r) => ({ personId: String(r.person_id), season: n0(r.season), businessLine: line(r), campSessions: n0(r.camp_sessions), bookings: n0(r.bookings), guests: n0(r.guests) })),
    households: t.household_activity!.map((r) => ({
      householdId: String(r.household_id), season: n0(r.season), businessLine: line(r), campSessions: n0(r.camp_sessions), campers: n0(r.campers), bookings: n0(r.bookings), guests: n0(r.guests),
      firstSeason: n0(r.first_season), latestSeason: n0(r.latest_season),
    })),
    totals: { camperRecords: 0, campersWithSessions: 0, bookingRecords: 0, bookingsFound: 0, campSessions: 0, bookings: 0, guests: 0 },
  };
  const aid: AidResult = {
    candidates: t.aid_candidates!.map((r) => ({ kind: str(r.kind) === "item" ? ("item" as const) : ("category" as const), value: String(r.value), lines: n0(r.lines), cents: n0(r.total_cents) })),
    households: t.household_aid!.map((r) => ({ householdId: String(r.household_id), season: n0(r.season), lines: n0(r.lines), cents: n0(r.amount_cents) })),
    totals: { creditLines: 0, matchedLines: 0, linkedLines: 0, unlinkedLines: 0, householdLines: 0, householdCents: 0 },
  };
  const details: DetailResult = {
    camperSessions: t.camper_sessions!.map((r) => ({
      personId: String(r.person_id), season: n0(r.season), sessionName: str(r.session_name) ?? "", program: str(r.program), businessLine: line(r), statusCode: str(r.status_code) ?? "",
      status: str(r.status), weekStart: num(r.week_start), weekEnd: num(r.week_end), start: str(r.session_start), end: str(r.session_end), gender: str(r.gender),
      campGrade: str(r.camp_grade), schoolGrade: str(r.school_grade), school: str(r.school), yearsAsCamper: num(r.years_as_camper),
    })),
    personBookings: t.person_bookings!.map((r) => ({
      personId: String(r.person_id), bookingUuid: String(r.booking_uuid), season: n0(r.season), businessLine: line(r), company: str(r.company) ?? "", item: str(r.item_name) ?? "(no item)",
      status: str(r.status), serviceDate: str(r.service_date), bookedDate: str(r.booked_date), guests: n0(r.guests), customerBreakdown: str(r.customer_breakdown), revenueCents: num(r.revenue_cents),
    })),
    moneyLines: t.money_lines!.map((r) => ({
      personId: String(r.person_id), season: n0(r.season), type: str(r.line_type) === "credit" ? ("credit" as const) : ("debit" as const), category: str(r.category), item: str(r.item),
      sessionName: str(r.session_name), postDate: str(r.post_date), cents: n0(r.amount_cents),
    })),
    householdFacts: t.household_facts!.map((r) => ({
      householdId: String(r.household_id), season: n0(r.season), lat: num(r.lat), lon: num(r.lon), distanceMiles: num(r.distance_miles), parentOccupations: arr(r.parent_occupations), heardAbout: str(r.heard_about),
    })),
    schools: t.school_spellings!.map((r) => ({ entered: String(r.entered), campers: n0(r.campers) })).sort((a, b) => b.campers - a.campers || (a.entered < b.entered ? -1 : 1)),
    totals: { sessions: 0, bookings: 0, moneyLines: 0, moneyCents: 0, households: 0, householdsWithLocation: 0 },
  };
  const hubspot: PersonHubspotItem[] = t.person_hubspot!.map((r) => ({
    personId: String(r.person_id), itemKind: String(r.item_kind) as PersonHubspotItem["itemKind"], itemName: str(r.item_name), itemDate: str(r.item_date),
  }));
  return {
    version,
    builtAt: isoSeconds(str(t.aid_candidates![0]?.built_at)) ?? version,
    build: { people, households, members, searchKeys, sourceRecords },
    activity,
    aid,
    details,
    hubspot,
    rows: Object.fromEntries(names.map((n) => [n, t[n]!.length])),
  };
}

/**
 * A full garbage collection, to measure the copy's real size after a load
 * (the rows it was read from are garbage by then). Node hides gc() unless
 * started with --expose-gc; this turns it on without that flag.
 */
let gcFn: (() => void) | null | undefined;
export function collectGarbage() {
  if (gcFn === undefined) {
    try {
      setFlagsFromString("--expose_gc");
      gcFn = runInNewContext("gc") as () => void;
    } catch {
      gcFn = null;
    }
  }
  gcFn?.();
}

export interface WarmResult {
  /** loaded: a new copy swapped in; current: already up to date; unbuilt: no tables yet; failed: kept answering from BigQuery. */
  state: "loaded" | "current" | "unbuilt" | "failed";
  ms: number;
  heapMb: number;
  rows?: Record<string, number>;
}

/**
 * The CRM as customers-api serves it (PR 7e): from the memory copy when it's
 * loaded, else from BigQuery. Removals are held here too, so a removed person
 * is hidden at once; the API calls removalsChanged() after Remove and Undo.
 */
export class LiveCrmStore implements CrmStore {
  private copy: { store: MemoryCrmStore; version: string } | null = null;
  private removed = new Set<string>();
  private warming: Promise<WarmResult> | null = null;
  private checkedAt = 0;
  constructor(
    private readonly fallback: CrmStore,
    private readonly source: SnapshotSource,
    private readonly admin: Pick<AdminStore, "removedPersonIds">,
    private readonly log: Logger,
    /**
     * PR 7f: reloads normally come only from the scheduler's warm-up call,
     * which waits for them and so has the processor (Cloud Run nearly stops it
     * between requests). A request starts one in the background only when
     * there's no copy (a minute after the last try) or the copy hasn't been
     * checked for an hour (outside the scheduler's hours).
     */
    private readonly retryMs = 60_000,
    private readonly staleMs = 60 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether answers come from memory (the self-check and /healthz). */
  get ready() {
    return this.copy !== null;
  }
  get version() {
    return this.copy?.version ?? null;
  }

  async removalsChanged() {
    this.removed = new Set(await this.admin.removedPersonIds());
  }

  /** Loads the copy if it's missing or older than the tables. One at a time; callers share a load in progress. */
  warm(): Promise<WarmResult> {
    this.warming ??= this.doWarm().finally(() => {
      this.warming = null;
    });
    return this.warming;
  }

  private async doWarm(): Promise<WarmResult> {
    this.checkedAt = this.now();
    const started = Date.now();
    const heapMb = () => Math.round(process.memoryUsage().heapUsed / 1e6);
    try {
      await this.removalsChanged();
      const version = await this.source.version();
      if (!version) return { state: "unbuilt", ms: Date.now() - started, heapMb: heapMb() };
      if (this.copy?.version === version) return { state: "current", ms: Date.now() - started, heapMb: heapMb() };
      // The old copy keeps answering while the new one loads (4 GiB holds both).
      const data = await loadSnapshot(this.source);
      if (!data) return { state: "unbuilt", ms: Date.now() - started, heapMb: heapMb() };
      // A build that finished while loading leaves a mix: keep answering as before and load again next time.
      if ((await this.source.version()) !== data.version) {
        this.log.info("crm copy", { status: "changed_while_loading", ms: Date.now() - started });
        return { state: "failed", ms: Date.now() - started, heapMb: heapMb() };
      }
      const store = new MemoryCrmStore(data.build, data.activity, data.aid, () => this.removed, data.builtAt, data.details, data.hubspot);
      this.copy = { store, version: data.version };
      const ms = Date.now() - started;
      // The old copy and the rows read are garbage now: measure what's really kept.
      collectGarbage();
      const out: WarmResult = { state: "loaded", ms, heapMb: heapMb(), rows: data.rows };
      this.log.info("crm copy", { status: out.state, ms: out.ms, heapMb: out.heapMb, ...data.rows });
      return out;
    } catch (err) {
      this.log.error("crm copy", err, { status: "failed" });
      return { state: "failed", ms: Date.now() - started, heapMb: heapMb() };
    }
  }

  private get s(): CrmStore {
    if (!this.warming && this.now() - this.checkedAt >= (this.copy ? this.staleMs : this.retryMs)) void this.warm();
    return this.copy?.store ?? this.fallback;
  }
  search(s: ParsedSearch, limit?: number) {
    return this.s.search(s, limit);
  }
  personPage(id: string) {
    return this.s.personPage(id);
  }
  householdPage(id: string) {
    return this.s.householdPage(id);
  }
  noteRecords(kind: Parameters<CrmStore["noteRecords"]>[0], id: string) {
    return this.s.noteRecords(kind, id);
  }
  removalInfo(id: string) {
    return this.s.removalInfo(id);
  }
  householdAid(id: string) {
    return this.s.householdAid(id);
  }
  aidCandidates() {
    return this.s.aidCandidates();
  }
  money(kind: Parameters<CrmStore["money"]>[0], id: string) {
    return this.s.money(kind, id);
  }
  schoolSpellings() {
    return this.s.schoolSpellings();
  }
}
