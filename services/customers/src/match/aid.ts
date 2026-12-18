import type { AidRule } from "@dash/shared";
import { activityKeys } from "./activity.js";
import type { PreviousIds } from "./build.js";

/**
 * Financial aid per household and season (CUSTOMER_DATABASE.md 3.3, PR 8),
 * from Campminder's Financial report in the marts, one way. Which credits
 * count is chosen by an admin on Settings → Financial aid (credit categories
 * and line items), saved in customers_admin.aid_rules. Credits are linked to
 * households through the camper they're for: the line's person_hash is the
 * keyed hash of the camper's PersonID, as the camper's record
 * (`campminder:person:<PersonID>`) is hashed for activity. Reversed credits,
 * and the reversals themselves, are left out. Pure: no I/O.
 */

/** Non-reversed credits from marts.fct_campminder_transactions, grouped. Amounts in cents, positive. */
export interface AidCreditRow {
  personHash: string | null;
  season: number;
  category: string | null;
  /** The line item's name with its week dropped (item_group). */
  item: string | null;
  lines: number;
  cents: number;
}

export interface AidCandidateOut {
  kind: AidRule["kind"];
  value: string;
  lines: number;
  cents: number;
}

export interface HouseholdAidOut {
  householdId: string;
  season: number;
  lines: number;
  cents: number;
}

export interface AidResult {
  candidates: AidCandidateOut[];
  households: HouseholdAidOut[];
  /** Counts only, for the log and the self-check. */
  totals: { creditLines: number; matchedLines: number; linkedLines: number; unlinkedLines: number; householdLines: number; householdCents: number };
}

/** Does this credit count as aid under the ticked rules? */
export function aidMatches(rules: AidRule[]) {
  const cats = new Set(rules.filter((r) => r.kind === "category").map((r) => r.value));
  const items = new Set(rules.filter((r) => r.kind === "item").map((r) => r.value));
  return (c: { category: string | null; item: string | null }) => (c.category !== null && cats.has(c.category)) || (c.item !== null && items.has(c.item));
}

export function buildAid(previous: Map<string, PreviousIds>, credits: AidCreditRow[], rules: AidRule[], key: string): AidResult {
  // Candidates: every credit category and line item, whatever is ticked.
  const cand = new Map<string, AidCandidateOut>();
  const addCand = (kind: AidRule["kind"], value: string | null, r: AidCreditRow) => {
    if (!value) return;
    const k = `${kind}|${value}`;
    const c = cand.get(k) ?? { kind, value, lines: 0, cents: 0 };
    c.lines += r.lines;
    c.cents += r.cents;
    cand.set(k, c);
  };
  // Campers' households, by the camper's keyed hash.
  const householdsOf = new Map<string, string[]>();
  for (const k of activityKeys(previous.keys(), key)) if (k.kind === "camper") householdsOf.set(k.key, previous.get(k.record)!.householdIds);

  const matches = aidMatches(rules);
  const hh = new Map<string, HouseholdAidOut>();
  const totals = { creditLines: 0, matchedLines: 0, linkedLines: 0, unlinkedLines: 0, householdLines: 0, householdCents: 0 };
  for (const r of credits) {
    totals.creditLines += r.lines;
    addCand("category", r.category, r);
    addCand("item", r.item, r);
    if (!matches(r)) continue;
    totals.matchedLines += r.lines;
    const households = r.personHash ? householdsOf.get(r.personHash) : undefined;
    if (!households?.length) {
      totals.unlinkedLines += r.lines;
      continue;
    }
    totals.linkedLines += r.lines;
    // A camper with two homes counts in both, as activity does.
    for (const householdId of households) {
      const k = `${householdId}|${r.season}`;
      const h = hh.get(k) ?? { householdId, season: r.season, lines: 0, cents: 0 };
      h.lines += r.lines;
      h.cents += r.cents;
      hh.set(k, h);
      totals.householdLines += r.lines;
      totals.householdCents += r.cents;
    }
  }
  return {
    candidates: [...cand.values()].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : b.cents - a.cents || (a.value < b.value ? -1 : 1))),
    households: [...hh.values()].sort((a, b) => (a.householdId < b.householdId ? -1 : a.householdId > b.householdId ? 1 : b.season - a.season)),
    totals,
  };
}

/** Each camper's keyed hash and how many households they're in (the self-check's direct count weights by it). */
export function aidKeys(previous: Map<string, PreviousIds>, key: string): Array<{ key: string; households: number }> {
  const out: Array<{ key: string; households: number }> = [];
  for (const k of activityKeys(previous.keys(), key)) {
    if (k.kind !== "camper") continue;
    const n = previous.get(k.record)!.householdIds.length;
    if (n > 0) out.push({ key: k.key, households: n });
  }
  return out;
}
