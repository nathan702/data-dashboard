import { milesBetween, POOLESVILLE, roundCoord } from "@dash/shared";
import type { PreviousIds } from "./build.js";
import { activityKeys } from "./activity.js";

/**
 * Full person and household detail (CUSTOMER_DATABASE.md, PR 7b), copied from
 * the marts one way for the people of the latest build only: camp sessions of
 * any status, FareHarbor bookings (cancelled too), Campminder charges and
 * credits, and per household its primary home's facts. Removed people aren't
 * in the latest build, so they're never copied. Pure: no I/O.
 */

/** A row of marts.fct_campminder_enrollments, any status. */
export interface MartSession {
  camperHash: string;
  season: number;
  sessionName: string;
  program: string | null;
  businessLine: string;
  statusCode: string;
  status: string | null;
  weekStart: number | null;
  weekEnd: number | null;
  start: string | null;
  end: string | null;
  gender: string | null;
  campGrade: string | null;
  schoolGrade: string | null;
  school: string | null;
  parentOccupations: string[];
  heardAbout: string | null;
  yearsAsCamper: number | null;
  homeLat: number | null;
  homeLon: number | null;
}

/** A row of marts.fct_fareharbor_bookings for a booking with a contact record, any status. */
export interface MartBooking {
  bookingUuid: string;
  season: number;
  businessLine: string;
  company: string;
  item: string;
  status: string | null;
  serviceDate: string | null;
  bookedDate: string | null;
  guests: number;
  customerBreakdown: string | null;
  /** Booking total less refunds; null when FareHarbor hides amounts. */
  revenueCents: number | null;
}

/** A charge or credit of Campminder's Financial report (not reversed, not a reversal), keyed by camper. */
export interface MartMoneyLine {
  personHash: string;
  season: number;
  type: "debit" | "credit";
  category: string | null;
  item: string | null;
  sessionName: string | null;
  postDate: string | null;
  /** Campminder's signs: charges positive, credits negative. */
  cents: number;
}

export interface DetailMarts {
  sessions: MartSession[];
  bookings: MartBooking[];
  money: MartMoneyLine[];
  /** School spellings with their enrolled campers (as the dashboard's Settings → Schools counts them). */
  schools: Array<{ entered: string; campers: number }>;
}

export type CamperSessionOut = Omit<MartSession, "camperHash" | "parentOccupations" | "heardAbout" | "homeLat" | "homeLon"> & { personId: string };
export type PersonBookingOut = MartBooking & { personId: string };
export type MoneyLineOut = Omit<MartMoneyLine, "personHash"> & { personId: string };
export interface HouseholdFactsOut {
  householdId: string;
  /** The season the facts come from. */
  season: number;
  lat: number | null;
  lon: number | null;
  distanceMiles: number | null;
  parentOccupations: string[];
  heardAbout: string | null;
}

export interface DetailResult {
  camperSessions: CamperSessionOut[];
  personBookings: PersonBookingOut[];
  moneyLines: MoneyLineOut[];
  householdFacts: HouseholdFactsOut[];
  schools: DetailMarts["schools"];
  /** Counts only, for the log and the self-check. */
  totals: DetailTotals;
}

export interface DetailTotals {
  sessions: number;
  bookings: number;
  moneyLines: number;
  moneyCents: number;
  households: number;
  householdsWithLocation: number;
}

function group<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

/**
 * Households that get a camper's home facts: Campminder's home (location,
 * occupations, how they heard) is the primary family's (F1), so a household
 * whose only Campminder parents are the alternate family (F2) gets none.
 */
function alternateOnly(previous: Map<string, PreviousIds>): Set<string> {
  const f1 = new Set<string>();
  const f2 = new Set<string>();
  for (const [record, ids] of previous) {
    const m = record.match(/^campminder:household:.+:F([12])P\d+$/);
    if (!m) continue;
    for (const h of ids.householdIds) (m[1] === "1" ? f1 : f2).add(h);
  }
  return new Set([...f2].filter((h) => !f1.has(h)));
}

export function buildDetails(previous: Map<string, PreviousIds>, marts: DetailMarts, key: string): DetailResult {
  const keys = activityKeys(previous.keys(), key);
  const sessionsBy = group(marts.sessions, (r) => r.camperHash);
  const moneyBy = group(marts.money, (r) => r.personHash);
  const bookingBy = new Map(marts.bookings.map((b) => [b.bookingUuid, b]));

  const camperSessions: CamperSessionOut[] = [];
  const personBookings: PersonBookingOut[] = [];
  const moneyLines: MoneyLineOut[] = [];
  const totals: DetailTotals = { sessions: 0, bookings: 0, moneyLines: 0, moneyCents: 0, households: 0, householdsWithLocation: 0 };
  // Per household: the camper sessions that can give its facts.
  const homeRows = new Map<string, MartSession[]>();
  const skip = alternateOnly(previous);

  for (const k of keys) {
    const ids = previous.get(k.record)!;
    if (k.kind === "camper") {
      const rows = sessionsBy.get(k.key) ?? [];
      for (const r of rows) {
        const { camperHash: _h, parentOccupations: _o, heardAbout: _a, homeLat: _la, homeLon: _lo, ...rest } = r;
        camperSessions.push({ ...rest, personId: ids.personId });
        totals.sessions++;
        for (const h of ids.householdIds) {
          if (skip.has(h)) continue;
          const list = homeRows.get(h);
          if (list) list.push(r);
          else homeRows.set(h, [r]);
        }
      }
      for (const m of moneyBy.get(k.key) ?? []) {
        const { personHash: _p, ...rest } = m;
        moneyLines.push({ ...rest, personId: ids.personId });
        totals.moneyLines++;
        totals.moneyCents += m.cents;
      }
    } else {
      const b = bookingBy.get(k.key);
      if (!b) continue;
      personBookings.push({ ...b, personId: ids.personId });
      totals.bookings++;
    }
  }

  const householdFacts: HouseholdFactsOut[] = [];
  for (const [householdId, rows] of homeRows) {
    const latest = Math.max(...rows.map((r) => r.season));
    const located = rows.filter((r) => r.homeLat !== null && r.homeLon !== null).sort((a, b) => b.season - a.season)[0];
    const recent = rows.filter((r) => r.season === latest);
    const occupations = [...new Set(recent.flatMap((r) => r.parentOccupations))].sort();
    const heard = rows.filter((r) => r.heardAbout).sort((a, b) => b.season - a.season)[0]?.heardAbout ?? null;
    const at = located ? { lat: located.homeLat!, lon: located.homeLon! } : null;
    householdFacts.push({
      householdId,
      season: located?.season ?? latest,
      lat: at ? roundCoord(at.lat) : null,
      lon: at ? roundCoord(at.lon) : null,
      distanceMiles: at ? Math.round(milesBetween(at, POOLESVILLE) * 10) / 10 : null,
      parentOccupations: occupations,
      heardAbout: heard,
    });
    totals.households++;
    if (at) totals.householdsWithLocation++;
  }
  householdFacts.sort((a, b) => (a.householdId < b.householdId ? -1 : 1));
  return { camperSessions, personBookings, moneyLines, householdFacts, schools: marts.schools, totals };
}
