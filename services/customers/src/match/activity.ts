import { keyedHash } from "../keyedHash.js";
import type { PreviousIds } from "./build.js";

/**
 * Activity by season and business line (CUSTOMER_DATABASE.md 3.1 and PR 7),
 * joined in from the marts one way: the build reads the marts, the marts
 * never read the customer data and gain nothing.
 *
 * - Camp sessions: a Campminder camper's record is `person:<PersonID>`; the
 *   marts key campers by the keyed hash of that PersonID (camper_hash), made
 *   with the same key and function (keyedHash = the connectors' pseudonymize).
 * - FareHarbor: a booking's contact record is `<company>:<booking uuid>`; the
 *   marts have one row per booking_uuid.
 *
 * A person's activity comes from their own records; a household's is the sum
 * over its members (a camper with two homes counts in both). Pure: no I/O.
 */

/** Enrolled camp sessions per camper, season and business line (from marts.fct_campminder_enrollments). */
export interface CampActivityRow {
  camperHash: string;
  season: number;
  businessLine: string;
  sessions: number;
}

/** One booking that wasn't cancelled (from marts.fct_fareharbor_bookings). */
export interface BookingActivityRow {
  bookingUuid: string;
  /** Calendar year of the service date. */
  season: number;
  businessLine: string;
  guests: number;
}

/** How a source record links to the marts. */
export interface ActivityKey {
  record: string;
  kind: "camper" | "booking";
  /** camper_hash or booking_uuid. */
  key: string;
}

export interface PersonActivity {
  personId: string;
  season: number;
  businessLine: string;
  campSessions: number;
  bookings: number;
  guests: number;
}

export interface HouseholdActivity extends PersonActivity {
  householdId: string;
  campers: number;
  firstSeason: number;
  latestSeason: number;
}

export interface ActivityResult {
  people: PersonActivity[];
  households: Array<Omit<HouseholdActivity, "personId">>;
  /** Counts only, for the log and the self-check. */
  totals: { camperRecords: number; campersWithSessions: number; bookingRecords: number; bookingsFound: number; campSessions: number; bookings: number; guests: number };
}

/** The marts' keys for each record in the latest build (records are `source:source_id`). */
export function activityKeys(records: Iterable<string>, key: string): ActivityKey[] {
  const out: ActivityKey[] = [];
  for (const record of records) {
    if (record.startsWith("campminder:person:")) {
      const personId = record.slice("campminder:person:".length);
      if (personId) out.push({ record, kind: "camper", key: keyedHash(personId, key) });
    } else if (record.startsWith("fareharbor:")) {
      const uuid = record.slice(record.lastIndexOf(":") + 1);
      if (uuid) out.push({ record, kind: "booking", key: uuid });
    }
  }
  return out;
}

export function buildActivity(
  previous: Map<string, PreviousIds>,
  camp: CampActivityRow[],
  bookings: BookingActivityRow[],
  key: string,
): ActivityResult {
  const keys = activityKeys(previous.keys(), key);
  const campBy = new Map<string, CampActivityRow[]>();
  for (const r of camp) {
    const list = campBy.get(r.camperHash);
    if (list) list.push(r);
    else campBy.set(r.camperHash, [r]);
  }
  const bookingBy = new Map(bookings.map((b) => [b.bookingUuid, b]));

  // Person × season × line.
  const people = new Map<string, PersonActivity>();
  const cell = (personId: string, season: number, businessLine: string) => {
    const k = `${personId}|${season}|${businessLine}`;
    let c = people.get(k);
    if (!c) people.set(k, (c = { personId, season, businessLine, campSessions: 0, bookings: 0, guests: 0 }));
    return c;
  };
  const totals = { camperRecords: 0, campersWithSessions: 0, bookingRecords: 0, bookingsFound: 0, campSessions: 0, bookings: 0, guests: 0 };
  for (const k of keys) {
    const personId = previous.get(k.record)!.personId;
    if (k.kind === "camper") {
      totals.camperRecords++;
      const rows = campBy.get(k.key) ?? [];
      if (rows.length) totals.campersWithSessions++;
      for (const r of rows) {
        cell(personId, r.season, r.businessLine).campSessions += r.sessions;
        totals.campSessions += r.sessions;
      }
    } else {
      totals.bookingRecords++;
      const b = bookingBy.get(k.key);
      if (!b) continue;
      totals.bookingsFound++;
      const c = cell(personId, b.season, b.businessLine);
      c.bookings++;
      c.guests += b.guests;
      totals.bookings++;
      totals.guests += b.guests;
    }
  }

  // Households: the sum over their members, each person once.
  const householdsOf = new Map<string, string[]>();
  const campersIn = new Map<string, Set<string>>();
  for (const ids of previous.values()) householdsOf.set(ids.personId, ids.householdIds);
  const hh = new Map<string, Omit<HouseholdActivity, "personId">>();
  for (const c of people.values()) {
    for (const householdId of householdsOf.get(c.personId) ?? []) {
      const k = `${householdId}|${c.season}|${c.businessLine}`;
      let h = hh.get(k);
      if (!h) hh.set(k, (h = { householdId, season: c.season, businessLine: c.businessLine, campSessions: 0, campers: 0, bookings: 0, guests: 0, firstSeason: c.season, latestSeason: c.season }));
      h.campSessions += c.campSessions;
      h.bookings += c.bookings;
      h.guests += c.guests;
      if (c.campSessions > 0) {
        const set = campersIn.get(k) ?? new Set<string>();
        set.add(c.personId);
        campersIn.set(k, set);
        h.campers = set.size;
      }
    }
  }
  const span = new Map<string, [number, number]>();
  for (const h of hh.values()) {
    const s = span.get(h.householdId);
    span.set(h.householdId, s ? [Math.min(s[0], h.season), Math.max(s[1], h.season)] : [h.season, h.season]);
  }
  for (const h of hh.values()) [h.firstSeason, h.latestSeason] = span.get(h.householdId)!;

  const order = <T extends { season: number; businessLine: string }>(id: (x: T) => string) => (a: T, b: T) =>
    id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : b.season - a.season || (a.businessLine < b.businessLine ? -1 : a.businessLine > b.businessLine ? 1 : 0);
  return {
    people: [...people.values()].sort(order((x) => x.personId)),
    households: [...hh.values()].sort(order((x) => x.householdId)),
    totals,
  };
}
