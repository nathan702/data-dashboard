import { createHash } from "node:crypto";
import { normalizeAddress } from "../normalize/address.js";
import { isRoleAddress, normalizeEmail } from "../normalize/email.js";
import { firstNamesCompatible, lastNamesMatch, nameKey, tidyName } from "../normalize/name.js";
import { normalizePhone } from "../normalize/phone.js";
import type { ContactRecord, ContactSource, PersonKind } from "../types.js";
import { searchKeys, type SearchKey } from "./search.js";

/**
 * Matching (CUSTOMER_DATABASE.md 4 and the PR 5 plan): source records →
 * people → households. Pure: no I/O, so every rule is tested in memory.
 *
 * People, rules in order, each kept as a link with the rule's name:
 *   1. email          same email (match key), first names compatible or missing
 *   2. phone_name     same phone and compatible first names
 *   3. address_name   same address and unit, same last name, compatible first name
 * A link that would put two incompatible first names into one person isn't
 * made; it's kept as blocked (a shared family email or phone, usually) and
 * links the households instead. Campers are never matched in this version:
 * every camper record is a Campminder PersonID, already one person.
 *
 * Households: each Campminder Household ID (and its `:F2` alternate home) is
 * one; everyone else starts in their own. Households join on the same address
 * and unit with a matching last name, a shared phone with a matching last
 * name, or a shared email between different first names; never into one with
 * more than `maxLastNames` last names.
 *
 * Guards: role addresses (info@…), excluded domains / emails / phones /
 * addresses (Settings), and any identifier seen with more than
 * `maxLastNames` different last names are left out of matching.
 *
 * HubSpot (PR 10b): a Parent/Guardian ↔ Child link puts the two in one
 * household (rule household_parent), whatever their last names, never past
 * `maxLastNames`; a parent labelled for more than MAX_CHILDREN_PER_PARENT
 * children is guarded and none of their links is used. A HubSpot child who is
 * a Campminder camper (same Campminder household as a parent or a shared
 * email, compatible first name, same last name, same birth year or none on
 * one side) is one person with them (rule child_camper), only when exactly
 * one camper fits.
 */

export interface MatchSettings {
  /** An email, phone or address seen with more last names than this is shared, not personal. */
  maxLastNames: number;
  excludedEmailDomains: string[];
  excludedEmails: string[];
  excludedPhones: string[];
  /** Address match keys (street|unit|zip), as source_records shows them. */
  excludedAddresses: string[];
}

export const DEFAULT_SETTINGS: MatchSettings = {
  maxLastNames: 3,
  // A default until Settings has its own list: staff work addresses don't link families.
  excludedEmailDomains: ["calleva.org"],
  excludedEmails: [],
  excludedPhones: [],
  excludedAddresses: [],
};

export type PersonRule = "email" | "phone_name" | "address_name" | "child_camper";
export type HouseholdRule = "household_parent" | "household_address" | "household_phone" | "household_email";

/** A parent labelled for more children than this is guarded: none of their links is used. */
export const MAX_CHILDREN_PER_PARENT = 10;

/** A Parent/Guardian ↔ Child link between two source records (`source:source_id`). */
export interface FamilyLink {
  parent: string;
  child: string;
}

/** What became of a family link: used to join households, already one, guarded parent, refused (too many last names), or a record not in the build. */
export type FamilyLinkStatus = "joined" | "same_household" | "guarded" | "refused" | "missing";

export interface FamilyLinkOut extends FamilyLink {
  status: FamilyLinkStatus;
}

export interface MatchLink {
  a: string;
  b: string;
  rule: PersonRule | HouseholdRule;
  blocked: boolean;
  reason: BlockedReason | null;
}

/** What the last build said, per source record: kept so ids survive rebuilds. */
export interface PreviousIds {
  personId: string;
  householdIds: string[];
}

export interface SourceRecordOut {
  source: ContactSource;
  sourceId: string;
  kind: PersonKind;
  personId: string;
  householdIds: string[];
  firstName: string | null;
  lastName: string | null;
  emails: string[];
  phones: string[];
  addressKey: string | null;
  /** Identifiers of this record left out of matching. */
  guarded: number;
}

export interface PersonOut {
  personId: string;
  kind: PersonKind;
  firstName: string | null;
  lastName: string | null;
  emails: string[];
  phones: string[];
  address: { line1: string | null; line2: string | null; city: string | null; state: string | null; zip: string | null } | null;
  birthYear: number | null;
  /** false if any source says unsubscribed, true if any says subscribed, else null. */
  emailConsent: boolean | null;
  sources: ContactSource[];
  recordCount: number;
  householdIds: string[];
}

export interface HouseholdOut {
  householdId: string;
  label: string;
  address: PersonOut["address"];
  campminderHouseholdIds: string[];
  memberCount: number;
  camperCount: number;
  guardianCount: number;
}

export interface MemberOut {
  householdId: string;
  personId: string;
  role: "camper" | "guardian" | "other";
}

export interface IdChange {
  kind: "person" | "household";
  oldId: string;
  newId: string;
  reason: "merged" | "split";
}

/** An email, phone or address left out of matching because too many last names share it. */
export interface Guard {
  kind: "email" | "phone" | "address";
  /** The normalized match key (email, E.164 phone, or street|unit|zip). */
  value: string;
  lastNames: number;
  records: number;
}

/** Why a link wasn't made. */
export type BlockedReason = "different_first_names" | "different_last_names" | "missing_name" | "too_many_last_names";

export interface Stat {
  metric: string;
  dimension: string;
  value: number;
}

export interface BuildResult {
  sourceRecords: SourceRecordOut[];
  people: PersonOut[];
  households: HouseholdOut[];
  members: MemberOut[];
  links: MatchLink[];
  idChanges: IdChange[];
  guards: Guard[];
  stats: Stat[];
  /** What the CRM's search box can find each person by (search.ts). */
  searchKeys: SearchKey[];
  /** PR 10b: each family link given to the build, with what became of it. */
  familyLinks: FamilyLinkOut[];
}

const KIND_RANK: PersonKind[] = ["camper", "guardian", "customer", "participant", "org_contact"];
const SOURCE_RANK: ContactSource[] = ["campminder", "hubspot", "shopify", "square", "fareharbor"];

interface Node {
  key: string;
  r: ContactRecord;
  first: string;
  last: string;
  emails: string[];
  phones: string[];
  addr: string | null;
  guarded: number;
}

class UnionFind {
  private readonly parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]!]!;
      i = this.parent[i]!;
    }
    return i;
  }
  union(a: number, b: number): number {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
    return ra;
  }
}

const shortHash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const mode = <T>(xs: T[]): T | undefined => {
  const counts = new Map<T, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best: T | undefined;
  let n = 0;
  for (const [x, c] of counts) if (c > n) [best, n] = [x, c];
  return best;
};

/**
 * Ids that survive rebuilds. Each group takes the previous id most of its
 * records had (bigger groups choose first); a group with none, or whose id a
 * bigger group took, gets a new one from its first record's key.
 */
export function stableIds(
  groups: string[][],
  previousOf: (key: string) => string[],
  prefix: string,
  kind: IdChange["kind"],
): { ids: string[]; changes: IdChange[] } {
  const order = groups.map((_, i) => i).sort((x, y) => groups[y]!.length - groups[x]!.length || (groups[x]![0]! < groups[y]![0]! ? -1 : 1));
  const ids: string[] = new Array(groups.length);
  const taken = new Set<string>();
  const ranked: string[][] = new Array(groups.length);
  for (const i of order) {
    const counts = new Map<string, number>();
    for (const p of groups[i]!.flatMap(previousOf)) counts.set(p, (counts.get(p) ?? 0) + 1);
    ranked[i] = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([id]) => id);
    let id = ranked[i]!.find((p) => !taken.has(p));
    if (!id) {
      const seed = [...groups[i]!].sort()[0]!;
      id = `${prefix}${shortHash(seed)}`;
      for (let n = 1; taken.has(id); n++) id = `${prefix}${shortHash(`${seed}#${n}`)}`;
    }
    taken.add(id);
    ids[i] = id;
  }
  // Previous ids a group's records had but it didn't keep: still in use elsewhere
  // means that person or household split; gone means it merged into this one.
  const changes: IdChange[] = [];
  groups.forEach((_, i) => {
    for (const p of ranked[i]!) if (p !== ids[i]) changes.push({ kind, oldId: p, newId: ids[i]!, reason: taken.has(p) ? "split" : "merged" });
  });
  return { ids, changes };
}

export function buildMatches(
  records: ContactRecord[],
  previous: Map<string, PreviousIds>,
  settings: MatchSettings = DEFAULT_SETTINGS,
  familyLinks: FamilyLink[] = [],
): BuildResult {
  const stats: Stat[] = [];
  const stat = (metric: string, dimension: string, value: number) => stats.push({ metric, dimension, value });
  const excludedDomains = new Set(settings.excludedEmailDomains.map((d) => d.toLowerCase().replace(/^@/, "")));
  const excludedEmails = new Set(settings.excludedEmails.map((e) => normalizeEmail(e)?.matchKey).filter(Boolean));
  const excludedPhones = new Set(settings.excludedPhones.map((p) => normalizePhone(p)).filter(Boolean));
  const excludedAddresses = new Set(settings.excludedAddresses);

  // 1. Normalize.
  const seenKeys = new Set<string>();
  const nodes: Node[] = [];
  for (const r of records) {
    const key = `${r.source}:${r.sourceId}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const emails = [...new Set(r.emails.map((e) => normalizeEmail(e)).filter((e) => e !== null).filter((e) => !isRoleAddress(e) && !excludedDomains.has(e.matchKey.split("@")[1]!) && !excludedEmails.has(e.matchKey)).map((e) => e.matchKey))];
    const phones = [...new Set(r.phones.map((p) => normalizePhone(p)).filter((p): p is string => !!p && !excludedPhones.has(p)))];
    const a = normalizeAddress(r.address)?.matchKey ?? null;
    const addr = a && !excludedAddresses.has(a) ? a : null;
    const guarded = r.emails.length - emails.length + (r.phones.length - phones.length) + (a && !addr ? 1 : 0);
    nodes.push({ key, r, first: nameKey(r.firstName).split(" ")[0] ?? "", last: nameKey(r.lastName), emails, phones, addr, guarded: Math.max(0, guarded) });
  }

  // 2. Guards: identifiers seen with too many last names.
  const index = (pick: (n: Node) => string[]) => {
    const m = new Map<string, number[]>();
    nodes.forEach((n, i) =>
      pick(n).forEach((k) => {
        const list = m.get(k);
        if (list) list.push(i);
        else m.set(k, [i]);
      }),
    );
    return m;
  };
  const guards: Guard[] = [];
  const shared = (m: Map<string, number[]>, label: Guard["kind"]) => {
    let n = 0;
    for (const [k, idxs] of m) {
      const names = new Set(idxs.map((i) => nodes[i]!.last).filter(Boolean));
      if (names.size > settings.maxLastNames) {
        m.delete(k);
        idxs.forEach((i) => nodes[i]!.guarded++);
        guards.push({ kind: label, value: k, lastNames: names.size, records: idxs.length });
        n++;
      }
    }
    stat("guarded", label, n);
    return m;
  };
  const byEmail = shared(index((n) => n.emails), "email");
  const byPhone = shared(index((n) => n.phones), "phone");
  const byAddr = shared(index((n) => (n.addr ? [n.addr] : [])), "address");

  // 3. People.
  const uf = new UnionFind(nodes.length);
  const names = new Map<number, Set<string>>(); // group root → first-name keys in it
  nodes.forEach((n, i) => names.set(i, new Set(n.first ? [n.first] : [])));
  const links: MatchLink[] = [];
  const ruleCount = new Map<string, number>();
  const blockedCount = new Map<string, number>();
  const reasonCount = new Map<BlockedReason, number>();
  const block = (a: Node, b: Node, rule: MatchLink["rule"], reason: BlockedReason) => {
    links.push({ a: a.key, b: b.key, rule, blocked: true, reason });
    blockedCount.set(rule, (blockedCount.get(rule) ?? 0) + 1);
    reasonCount.set(reason, (reasonCount.get(reason) ?? 0) + 1);
  };
  const compatibleGroups = (x: number, y: number) => {
    for (const a of names.get(uf.find(x))!) for (const b of names.get(uf.find(y))!) if (!firstNamesCompatible(a, b)) return false;
    return true;
  };
  const join = (x: number, y: number) => {
    const rx = uf.find(x);
    const ry = uf.find(y);
    const merged = new Set([...names.get(rx)!, ...names.get(ry)!]);
    const root = uf.union(rx, ry);
    names.set(root, merged);
  };
  /** Within one identifier's records, join each to the first group it's compatible with. */
  const personPass = (m: Map<string, number[]>, rule: PersonRule, extra: (a: Node, b: Node) => boolean) => {
    const sharedBetweenNames: Array<[number, number]> = [];
    for (const idxs of m.values()) {
      const people = idxs.filter((i) => nodes[i]!.r.kind !== "camper");
      const heads: number[] = [];
      for (const j of people) {
        if (heads.some((h) => uf.find(h) === uf.find(j))) continue;
        const target = heads.find((h) => extra(nodes[h]!, nodes[j]!) && compatibleGroups(h, j));
        if (target !== undefined) {
          join(target, j);
          links.push({ a: nodes[target]!.key, b: nodes[j]!.key, rule, blocked: false, reason: null });
          ruleCount.set(rule, (ruleCount.get(rule) ?? 0) + 1);
        } else {
          if (heads.length) {
            // The reason is given against the first group sharing the identifier.
            const h = heads[0]!;
            const a = nodes[h]!;
            const b = nodes[j]!;
            const reason: BlockedReason = extra(a, b) ? "different_first_names" : !a.first || !b.first ? "missing_name" : "different_last_names";
            block(a, b, rule, reason);
            sharedBetweenNames.push([h, j]);
          }
          heads.push(j);
        }
      }
    }
    return sharedBetweenNames;
  };
  const bothNamed = (a: Node, b: Node) => !!a.first && !!b.first;
  const emailShared = personPass(byEmail, "email", () => true);
  personPass(byPhone, "phone_name", bothNamed);
  personPass(byAddr, "address_name", (a, b) => bothNamed(a, b) && lastNamesMatch(a.last, b.last));

  // Family links (PR 10b): guard parents of too many children, then pair up the records.
  const nodeOf = new Map(nodes.map((n, i) => [n.key, i]));
  const childrenOf = new Map<string, Set<string>>();
  for (const l of familyLinks) childrenOf.set(l.parent, (childrenOf.get(l.parent) ?? new Set()).add(l.child));
  const seenLinks = new Set<string>();
  const family: Array<FamilyLinkOut & { p: number; c: number }> = [];
  for (const l of familyLinks) {
    const k = `${l.parent}|${l.child}`;
    if (seenLinks.has(k) || l.parent === l.child) continue;
    seenLinks.add(k);
    const p = nodeOf.get(l.parent);
    const c = nodeOf.get(l.child);
    const status: FamilyLinkStatus = p === undefined || c === undefined ? "missing" : childrenOf.get(l.parent)!.size > MAX_CHILDREN_PER_PARENT ? "guarded" : "joined";
    family.push({ parent: l.parent, child: l.child, status, p: p ?? -1, c: c ?? -1 });
  }
  stat("family_links", "guarded_parents", [...childrenOf.values()].filter((s) => s.size > MAX_CHILDREN_PER_PARENT).length);

  // A HubSpot child who is a Campminder camper: one person, when exactly one camper fits.
  const campersByHousehold = new Map<string, number[]>();
  nodes.forEach((n, i) => {
    if (n.r.kind !== "camper" || !n.r.sourceHouseholdId) return;
    const h = n.r.sourceHouseholdId.replace(/:F2$/, "");
    const list = campersByHousehold.get(h);
    if (list) list.push(i);
    else campersByHousehold.set(h, [i]);
  });
  if (campersByHousehold.size && family.length) {
    const members = new Map<number, number[]>();
    nodes.forEach((_, i) => {
      const root = uf.find(i);
      const list = members.get(root);
      if (list) list.push(i);
      else members.set(root, [i]);
    });
    const homesOf = (i: number) => new Set(members.get(uf.find(i))!.map((j) => nodes[j]!.r.sourceHouseholdId?.replace(/:F2$/, "")).filter((h): h is string => !!h));
    const ties = new Map<number, Set<number>>();
    const tie = (child: number, other: number) => ties.set(child, (ties.get(child) ?? new Set()).add(other));
    for (const f of family) if (f.status === "joined") tie(f.c, f.p);
    for (const [x, y] of emailShared) {
      tie(x, y);
      tie(y, x);
    }
    let made = 0;
    let ambiguous = 0;
    for (const [c, others] of ties) {
      const child = nodes[c]!;
      if (child.r.source !== "hubspot" || child.r.kind !== "participant" || !child.first) continue;
      if (members.get(uf.find(c))!.some((j) => nodes[j]!.r.kind === "camper")) continue;
      const homes = new Set<string>();
      for (const o of others) for (const h of homesOf(o)) homes.add(h);
      const fits = new Set<number>();
      for (const h of homes)
        for (const k of campersByHousehold.get(h) ?? []) {
          const camper = nodes[k]!;
          const years = child.r.birthYear && camper.r.birthYear ? child.r.birthYear === camper.r.birthYear : true;
          if (years && firstNamesCompatible(child.first, camper.first) && lastNamesMatch(child.last, camper.last)) fits.add(uf.find(k));
        }
      if (fits.size > 1) ambiguous++;
      if (fits.size !== 1) continue;
      const k = members.get([...fits][0]!)![0]!;
      if (!compatibleGroups(c, k)) continue;
      join(k, c);
      links.push({ a: nodes[k]!.key, b: child.key, rule: "child_camper", blocked: false, reason: null });
      ruleCount.set("child_camper", (ruleCount.get("child_camper") ?? 0) + 1);
      made++;
    }
    stat("family_links", "child_camper_ambiguous", ambiguous);
    if (made) stat("family_links", "child_camper", made);
  }
  for (const rule of ["email", "phone_name", "address_name", "child_camper"]) {
    stat("person_links", rule, ruleCount.get(rule) ?? 0);
    stat("blocked_links", rule, blockedCount.get(rule) ?? 0);
  }

  const groupOf = new Map<number, number[]>();
  nodes.forEach((_, i) => {
    const root = uf.find(i);
    const list = groupOf.get(root);
    if (list) list.push(i);
    else groupOf.set(root, [i]);
  });
  const personGroups = [...groupOf.values()];
  const personIdx = new Map<number, number>(); // node → person index
  personGroups.forEach((g, p) => g.forEach((i) => personIdx.set(i, p)));
  const pIds = stableIds(personGroups.map((g) => g.map((i) => nodes[i]!.key)), (k) => (previous.get(k) ? [previous.get(k)!.personId] : []), "p_", "person");

  // 4. Households. Nodes: Campminder ids first, then one per person without one.
  const hhKeys: string[] = [];
  const hhIndex = new Map<string, number>();
  const hhOf = (k: string) => {
    if (!hhIndex.has(k)) {
      hhIndex.set(k, hhKeys.length);
      hhKeys.push(k);
    }
    return hhIndex.get(k)!;
  };
  const personHh = personGroups.map((g, p) => {
    const cm = [...new Set(g.map((i) => nodes[i]!.r.sourceHouseholdId).filter((h): h is string => !!h))];
    return cm.length ? cm.map((h) => hhOf(`cm:${h}`)) : [hhOf(`own:${pIds.ids[p]}`)];
  });
  const huf = new UnionFind(hhKeys.length);
  const hhNames = new Map<number, Set<string>>();
  hhKeys.forEach((_, h) => hhNames.set(h, new Set()));
  personGroups.forEach((g, p) => {
    for (const i of g) if (nodes[i]!.last) for (const h of personHh[p]!) hhNames.get(h)!.add(nodes[i]!.last);
  });
  const hhRuleCount = new Map<string, number>();
  const hhJoin = (x: number, y: number, rule: HouseholdRule): "joined" | "same" | "blocked" => {
    // A camper's two homes (and any two people's) join only through these rules, by their first household.
    const hx = huf.find(personHh[personIdx.get(x)!]![0]!);
    const hy = huf.find(personHh[personIdx.get(y)!]![0]!);
    if (hx === hy) return "same";
    const merged = new Set([...hhNames.get(hx)!, ...hhNames.get(hy)!]);
    if (merged.size > settings.maxLastNames) {
      block(nodes[x]!, nodes[y]!, rule, "too_many_last_names");
      return "blocked";
    }
    const root = huf.union(hx, hy);
    hhNames.set(root, merged);
    links.push({ a: nodes[x]!.key, b: nodes[y]!.key, rule, blocked: false, reason: null });
    hhRuleCount.set(rule, (hhRuleCount.get(rule) ?? 0) + 1);
    return "joined";
  };
  const inHouseholds = (i: number) => nodes[i]!.r.kind !== "org_contact";
  // Labelled links first: they're the surest, and come first under the last-name limit.
  for (const f of family) {
    if (f.status !== "joined") continue;
    if (!inHouseholds(f.p) || !inHouseholds(f.c)) {
      f.status = "refused";
      continue;
    }
    const r = hhJoin(f.p, f.c, "household_parent");
    f.status = r === "joined" ? "joined" : r === "same" ? "same_household" : "refused";
  }
  for (const s of ["joined", "same_household", "guarded", "refused", "missing"] as const) if (family.length) stat("family_links", s, family.filter((f) => f.status === s).length);
  const householdPass = (m: Map<string, number[]>, rule: HouseholdRule) => {
    for (const idxs of m.values()) {
      const xs = idxs.filter(inHouseholds);
      for (let j = 1; j < xs.length; j++) {
        const a = nodes[xs[0]!]!;
        const b = nodes[xs[j]!]!;
        if (lastNamesMatch(a.last, b.last)) hhJoin(xs[0]!, xs[j]!, rule);
      }
    }
  };
  householdPass(byAddr, "household_address");
  householdPass(byPhone, "household_phone");
  for (const [x, y] of emailShared) if (inHouseholds(x) && inHouseholds(y)) hhJoin(x, y, "household_email");
  for (const rule of ["household_parent", "household_address", "household_phone", "household_email"]) {
    stat("household_links", rule, hhRuleCount.get(rule) ?? 0);
    stat("blocked_links", rule, blockedCount.get(rule) ?? 0);
  }

  // Household groups, by their members' source records (for stable ids).
  const hhGroupOf = new Map<number, number[]>(); // root → household nodes
  hhKeys.forEach((_, h) => {
    const root = huf.find(h);
    const list = hhGroupOf.get(root);
    if (list) list.push(h);
    else hhGroupOf.set(root, [h]);
  });
  const hhRoots = [...hhGroupOf.keys()];
  const rootPos = new Map(hhRoots.map((r, i) => [r, i]));
  const hhMembers: number[][] = hhRoots.map(() => []); // household → persons
  personHh.forEach((hs, p) => {
    for (const r of new Set(hs.map((h) => huf.find(h)))) hhMembers[rootPos.get(r)!]!.push(p);
  });
  const hIds = stableIds(
    hhMembers.map((ps) => ps.flatMap((p) => personGroups[p]!.map((i) => nodes[i]!.key))),
    (k) => previous.get(k)?.householdIds ?? [],
    "h_",
    "household",
  );
  const personHouseholdIds = personHh.map((hs) => [...new Set(hs.map((h) => hIds.ids[rootPos.get(huf.find(h))!]!))].sort());

  // 5. Outputs.
  const best = <T>(g: number[], pick: (n: Node) => T | null | undefined): T | null => {
    const sorted = [...g].sort((x, y) => SOURCE_RANK.indexOf(nodes[x]!.r.source) - SOURCE_RANK.indexOf(nodes[y]!.r.source));
    for (const i of sorted) {
      const v = pick(nodes[i]!);
      if (v !== null && v !== undefined && v !== "") return v;
    }
    return null;
  };
  const people: PersonOut[] = personGroups.map((g, p) => {
    const rs = g.map((i) => nodes[i]!.r);
    const consents = rs.map((r) => r.emailConsent).filter((c): c is boolean => typeof c === "boolean");
    const first = mode(rs.filter((r) => r.source === "campminder").map((r) => tidyName(r.firstName)).filter(Boolean)) ?? best(g, (n) => tidyName(n.r.firstName));
    const last = mode(rs.filter((r) => r.source === "campminder").map((r) => tidyName(r.lastName)).filter(Boolean)) ?? best(g, (n) => tidyName(n.r.lastName));
    return {
      personId: pIds.ids[p]!,
      kind: KIND_RANK.find((k) => rs.some((r) => r.kind === k)) ?? "customer",
      firstName: first ?? null,
      lastName: last ?? null,
      emails: [...new Set(rs.flatMap((r) => r.emails.map((e) => normalizeEmail(e)?.email).filter((e): e is string => !!e)))],
      phones: [...new Set(rs.flatMap((r) => r.phones.map((x) => normalizePhone(x)).filter((x): x is string => !!x)))],
      address: best(g, (n) => n.r.address),
      birthYear: best(g, (n) => n.r.birthYear),
      emailConsent: consents.includes(false) ? false : consents.includes(true) ? true : null,
      sources: [...new Set(rs.map((r) => r.source))].sort(),
      recordCount: g.length,
      householdIds: personHouseholdIds[p]!,
    };
  });

  const members: MemberOut[] = [];
  const households: HouseholdOut[] = hhMembers.map((ps, h) => {
    const householdId = hIds.ids[h]!;
    for (const p of ps) {
      const kind = people[p]!.kind;
      members.push({ householdId, personId: people[p]!.personId, role: kind === "camper" ? "camper" : kind === "guardian" ? "guardian" : "other" });
    }
    const allNodes = ps.flatMap((p) => personGroups[p]!);
    const cmIds = [...new Set(allNodes.map((i) => nodes[i]!.r.sourceHouseholdId).filter((x): x is string => !!x))].sort();
    const last = mode(ps.map((p) => people[p]!.lastName).filter((x): x is string => !!x));
    return {
      householdId,
      label: last ? `${last} household` : "Household",
      address: best(allNodes.filter((i) => nodes[i]!.r.kind !== "camper"), (n) => n.r.address) ?? best(allNodes, (n) => n.r.address),
      campminderHouseholdIds: cmIds,
      memberCount: ps.length,
      camperCount: ps.filter((p) => people[p]!.kind === "camper").length,
      guardianCount: ps.filter((p) => people[p]!.kind === "guardian").length,
    };
  });

  const sourceRecords: SourceRecordOut[] = nodes.map((n, i) => {
    const p = personIdx.get(i)!;
    return {
      source: n.r.source,
      sourceId: n.r.sourceId,
      kind: n.r.kind,
      personId: pIds.ids[p]!,
      householdIds: personHouseholdIds[p]!,
      firstName: tidyName(n.r.firstName),
      lastName: tidyName(n.r.lastName),
      emails: n.r.emails,
      phones: n.r.phones,
      addressKey: normalizeAddress(n.r.address)?.matchKey ?? null,
      guarded: n.guarded,
    };
  });

  // Preview statistics: counts only.
  const sources = [...new Set(nodes.map((n) => n.r.source))].sort();
  for (const s of sources) {
    stat("records", s, nodes.filter((n) => n.r.source === s).length);
    stat("people", s, people.filter((p) => p.sources.includes(s)).length);
  }
  for (let a = 0; a < sources.length; a++)
    for (let b = a + 1; b < sources.length; b++) stat("overlap_people", `${sources[a]}+${sources[b]}`, people.filter((p) => p.sources.includes(sources[a]!) && p.sources.includes(sources[b]!)).length);
  stat("total", "records", nodes.length);
  stat("total", "people", people.length);
  stat("total", "households", households.length);
  stat("total", "people_in_more_than_one_source", people.filter((p) => p.sources.length > 1).length);
  const sizes = people.map((p) => p.recordCount).sort((a, b) => b - a);
  sizes.slice(0, 5).forEach((s, i) => stat("largest_person_records", String(i + 1), s));
  households.map((h) => h.memberCount).sort((a, b) => b - a).slice(0, 5).forEach((s, i) => stat("largest_household_members", String(i + 1), s));
  for (const reason of ["different_first_names", "different_last_names", "missing_name", "too_many_last_names"] as const) stat("blocked_reasons", reason, reasonCount.get(reason) ?? 0);
  stat("id_changes", "person", pIds.changes.length);
  stat("id_changes", "household", hIds.changes.length);

  const personOfRecord = new Map(sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, r.personId]));
  const keys = searchKeys(nodes.map((n) => n.r), (r) => personOfRecord.get(`${r.source}:${r.sourceId}`));

  const familyOut: FamilyLinkOut[] = family.map(({ parent, child, status }) => ({ parent, child, status }));
  return { sourceRecords, people, households, members, links, idChanges: [...pIds.changes, ...hIds.changes], guards, stats, searchKeys: keys, familyLinks: familyOut };
}
