import { DEMO_BOOKINGS, DEMO_CAMP_SESSIONS } from "../demo.js";
import { keyedHash } from "../keyedHash.js";
import type { ContactRecord } from "../types.js";
import type { ActivityKey, ActivityResult, BookingActivityRow, CampActivityRow } from "./activity.js";
import type { BuildResult, MatchSettings, PreviousIds } from "./build.js";
import { DEFAULT_SETTINGS } from "./build.js";

export interface ActivityTotals {
  campSessions: number;
  bookings: number;
  guests: number;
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
  const bookings: BookingActivityRow[] = DEMO_BOOKINGS.filter((b) => b.status !== "cancelled").map((b) => ({ bookingUuid: b.bookingUuid, season: b.serviceYear, businessLine: b.businessLine, guests: b.guests }));
  return { camp: [...camp.values()], bookings };
}

export class MemoryBuildStore implements BuildStore {
  records: ContactRecord[] = [];
  settings: MatchSettings = DEFAULT_SETTINGS;
  written: BuildResult | null = null;
  writes = 0;
  activity: ActivityResult | null = null;
  activityWrites = 0;
  marts: { camp: CampActivityRow[]; bookings: BookingActivityRow[] } = { camp: [], bookings: [] };
  readonly state = new Map<string, string>();
  async fingerprint() {
    return JSON.stringify(this.records).length + ":" + this.records.map((r) => `${r.source}:${r.sourceId}`).join(",").length + ":" + JSON.stringify(this.records);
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
}
