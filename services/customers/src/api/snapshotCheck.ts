import type { Logger } from "../log.js";
import type { ParsedSearch, SearchKey } from "../match/search.js";
import { collectGarbage, loadSnapshot, type SnapshotSource } from "./snapshot.js";
import { MemoryCrmStore, type AdminStore, type CrmStore } from "./store.js";

/**
 * The same value with every array sorted (by its items' JSON) and numbers
 * rounded to 6 decimals, so two stores that list ties in a different order
 * still compare equal.
 */
export function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical).map((x) => [JSON.stringify(x), x] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map((p) => p[1]);
  if (typeof v === "number") return Math.round(v * 1e6) / 1e6;
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}
export const sameAs = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** For each top-level field, whether both agree (logged as booleans: which part differs, never a value). */
function sections(a: object | null, b: object | null): Record<string, boolean> {
  if (!a || !b) return { found: a === b };
  const out: Record<string, boolean> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = sameAs((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]);
  return out;
}

/** A few real searches of each kind, picked from the keys themselves (the middle key of each kind). Never logged. */
export function sampleSearches(keys: SearchKey[]): ParsedSearch[] {
  const by = new Map<string, string[]>();
  for (const k of keys) {
    let list = by.get(k.kind);
    if (!list) by.set(k.kind, (list = []));
    if (list.length < 5000) list.push(k.value);
  }
  const mid = (kind: string) => {
    const xs = by.get(kind) ?? [];
    return xs[Math.floor(xs.length / 2)] ?? "";
  };
  const out: ParsedSearch[] = [];
  const email = mid("email");
  if (email) out.push({ kind: "email", email, prefix: email.replace(/\./g, "").slice(0, 4) });
  if (mid("phone")) out.push({ kind: "phone", phone: mid("phone") });
  if (mid("zip")) out.push({ kind: "zip", zip: mid("zip") });
  const address = mid("address");
  if (address) {
    const [street = "", unit = ""] = address.split("|");
    out.push({ kind: "address", street, unit });
  }
  if (mid("street")) out.push({ kind: "address", street: mid("street").slice(0, 6), unit: "" });
  const first = mid("first");
  const last = mid("last");
  if (last) out.push({ kind: "name", first: [], firstPrefix: "", last: last.slice(0, 3), lastPrefix: true, either: true, wholeLast: "" });
  if (first && last) out.push({ kind: "name", first: [first], firstPrefix: "", last, lastPrefix: false, either: false, wholeLast: "" });
  if (last.includes(" ")) out.push({ kind: "name", first: [], firstPrefix: "", last: "", lastPrefix: true, either: false, wholeLast: last.split(" ")[0]! + " " });
  return out;
}

/**
 * PR 7e's self-check step: load the memory copy from the real tables as
 * customers-api does, report how long it took and how much memory it used,
 * and check that it answers as BigQuery does: real searches of each kind,
 * a person, a household and money. Logs counts and booleans only.
 */
export async function checkSnapshot(
  deps: { source: SnapshotSource; crm: CrmStore; admin: Pick<AdminStore, "removedPersonIds"> },
  ids: { personId: string | null; householdId: string | null },
  log: Logger,
): Promise<boolean> {
  collectGarbage();
  const heapBefore = process.memoryUsage().heapUsed;
  const started = Date.now();
  const data = await loadSnapshot(deps.source);
  if (!data) {
    log.info("api selfcheck memory copy", { built: false });
    return false;
  }
  const removed = new Set(await deps.admin.removedPersonIds());
  const mem = new MemoryCrmStore(data.build, data.activity, data.aid, () => removed, data.builtAt, data.details, data.hubspot);
  const loadMs = Date.now() - started;
  collectGarbage();
  log.info("api selfcheck memory copy", { loadMs, heapMb: Math.round((process.memoryUsage().heapUsed - heapBefore) / 1e6), ...data.rows });

  let ok = true;
  const searches = sampleSearches(data.build.searchKeys);
  let sameSearches = 0;
  let memMs = 0;
  let bqMs = 0;
  for (const s of searches) {
    let t = Date.now();
    const a = await mem.search(s, 50);
    memMs += Date.now() - t;
    t = Date.now();
    const b = await deps.crm.search(s, 50);
    bqMs += Date.now() - t;
    // The same total and the same people listed (in order: both sort by name, then id).
    const same = a.total === b.total && a.people.map((p) => p.personId).join() === b.people.map((p) => p.personId).join() && sameAs(a.people, b.people);
    if (same) sameSearches++;
    else log.info("api selfcheck memory search", { kind: s.kind, memoryTotal: a.total, bigqueryTotal: b.total, sameIds: sameAs(a.people.map((p) => p.personId), b.people.map((p) => p.personId)) });
  }
  log.info("api selfcheck memory searches", { searches: searches.length, same: sameSearches, memoryMs: memMs, bigqueryMs: bqMs });
  ok &&= searches.length > 0 && sameSearches === searches.length;

  const { personId, householdId } = ids;
  // PR 10b: someone with a HubSpot section, once HubSpot is on (picked from the copy, never logged).
  const hubspotPerson = data.hubspot[0]?.personId ?? null;
  const pages: Array<[string, () => Promise<[object | null, object | null]>]> = [
    ["person", async () => (personId ? Promise.all([mem.personPage(personId), deps.crm.personPage(personId)]) : [null, null])],
    ["household", async () => (householdId ? Promise.all([mem.householdPage(householdId), deps.crm.householdPage(householdId)]) : [null, null])],
    ["person_money", async () => (personId ? Promise.all([mem.money("person", personId), deps.crm.money("person", personId)]) : [null, null])],
    ["household_money", async () => (householdId ? Promise.all([mem.money("household", householdId), deps.crm.money("household", householdId)]) : [null, null])],
    ["household_aid", async () => (householdId ? Promise.all([mem.householdAid(householdId), deps.crm.householdAid(householdId)]).then(([a, b]) => [{ rows: a }, { rows: b }] as [object, object]) : [null, null])],
    ["removal_info", async () => (personId ? Promise.all([mem.removalInfo(personId), deps.crm.removalInfo(personId)]) : [null, null])],
    ["note_records", async () => (householdId ? Promise.all([mem.noteRecords("household", householdId), deps.crm.noteRecords("household", householdId)]).then(([a, b]) => [{ records: a }, { records: b }] as [object, object]) : [null, null])],
    ["hubspot_person", async () => (hubspotPerson ? Promise.all([mem.personPage(hubspotPerson), deps.crm.personPage(hubspotPerson)]) : [null, null])],
    ["aid_candidates", async () => Promise.all([mem.aidCandidates(), deps.crm.aidCandidates()])],
    ["school_spellings", async () => Promise.all([mem.schoolSpellings(), deps.crm.schoolSpellings()]).then(([a, b]) => [{ rows: a }, { rows: b }] as [object, object])],
  ];
  for (const [step, run] of pages) {
    const [a, b] = await run();
    const parts = sections(a, b);
    const same = Object.values(parts).every(Boolean);
    log.info("api selfcheck memory page", { step, same, ...Object.fromEntries(Object.entries(parts).map(([k, v]) => [`same_${k}`, v])) });
    ok &&= same;
  }
  return ok;
}
