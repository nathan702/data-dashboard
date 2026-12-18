import request from "supertest";
import { describe, expect, it } from "vitest";
import { DEMO_CONTACTS, DEMO_HUBSPOT, demoSecrets } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildActivity } from "../match/activity.js";
import { buildAid } from "../match/aid.js";
import { BigQueryBuildStore, SCHEMAS } from "../match/bigqueryBuildStore.js";
import { buildMatches } from "../match/build.js";
import { buildDetails } from "../match/details.js";
import { hubspotPersonItems } from "../match/hubspot.js";
import { keysMatch, parseSearch, type ParsedSearch } from "../match/search.js";
import { demoMarts } from "../match/store.js";
import { MemoryAccessList } from "./access.js";
import { createCustomersApi } from "./app.js";
import { CachedAdminStore } from "./cachedAdmin.js";
import { keyIndex, searchIndex } from "./crmIndex.js";
import { LiveCrmStore, loadSnapshot, SNAPSHOT_TABLES, type SnapshotSource } from "./snapshot.js";
import { checkSnapshot, sameAs, sampleSearches } from "./snapshotCheck.js";
import { MemoryAdminStore, MemoryCrmStore, MemoryPreviewStore, type CrmStore } from "./store.js";

/**
 * PR 7e: the CRM tables in customers-api's memory. The demo build is written
 * as the real build writes it (BigQueryBuildStore's rows, captured instead of
 * loaded), read back the way tabledata.list returns it (dates and times as
 * { value }), and the copy must answer exactly as a store made straight
 * from the build.
 */
const KEY = "k".repeat(40);
/** As the build writes it (with fractions), and as the BigQuery store returns it (whole seconds). */
const BUILT_AT = "2026-12-18T15:00:00.123Z";
const BUILT_AT_SHOWN = "2026-12-18T15:00:00Z";

async function demo() {
  // HubSpot on (PR 10b), so person pages have a HubSpot section to compare.
  const build = buildMatches([...DEMO_CONTACTS, ...DEMO_HUBSPOT.records], new Map(), undefined, DEMO_HUBSPOT.familyLinks);
  const previous = new Map(build.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  const marts = demoMarts(KEY);
  const activity = buildActivity(previous, marts.camp, marts.bookings, KEY);
  const aid = buildAid(previous, marts.aidCredits, [{ kind: "category", value: "Financial Aid" }], KEY);
  const details = buildDetails(previous, marts.details, KEY);
  const facts = [...DEMO_CONTACTS, ...DEMO_HUBSPOT.records].filter((r) => r.source === "hubspot").map((r) => ({ contactId: r.sourceId, kind: r.kind, addedAt: r.addedAt ?? null, jobTitle: r.jobTitle ?? null }));
  const hubspot = hubspotPersonItems(previous, { facts, links: DEMO_HUBSPOT.links, companies: DEMO_HUBSPOT.companies, programs: DEMO_HUBSPOT.programs });

  // The build's own rows, as it would load them into BigQuery.
  const tables: Record<string, Record<string, unknown>[]> = {};
  const writer = new BigQueryBuildStore("demo-project");
  (writer as unknown as { load: (name: string, rows: Record<string, unknown>[]) => Promise<void> }).load = async (name, rows) => {
    tables[name] = rows;
  };
  await writer.write(build, BUILT_AT);
  await writer.writeActivity(activity, BUILT_AT);
  await writer.writeAid(aid, BUILT_AT);
  await writer.writeDetails(details, BUILT_AT);
  await writer.writeHubspotPeople(hubspot, BUILT_AT);
  return { build, activity, aid, details, hubspot, tables };
}

/** tabledata.list's shapes: only the columns asked for, dates and times as { value }, repeated fields never null. */
class FakeSource implements SnapshotSource {
  version_: string | null = "v1";
  reads = 0;
  onRead?: () => void;
  constructor(public tables: Record<string, Record<string, unknown>[]>) {}
  async version() {
    return this.version_;
  }
  async read(table: string, columns: string[]) {
    this.reads++;
    this.onRead?.();
    const schema = SCHEMAS[table] ?? [];
    return (this.tables[table] ?? []).map((r) =>
      Object.fromEntries(
        columns.map((c) => {
          const f = schema.find((x) => x.name === c);
          const v = r[c] ?? null;
          if (f?.mode === "REPEATED") return [c, v ?? []];
          if (v !== null && (f?.type === "DATE" || f?.type === "TIMESTAMP")) return [c, { value: v }];
          return [c, v];
        }),
      ),
    );
  }
}

const QUERIES = [
  "pat", "Pat", "rivera", "Pat Rivera", "Rivera, Pat", "de la", "de la cruz", "Cruz", "sam", "jo", "an",
  "pat.rivera@example.com", "patrivera@ex", "pat.ri", "202-555-0101", "2025550102", "(202) 555-0199",
  "20837", "20001", "12 Oak", "12 Oak St", "1 Example St Apt 1", "Main", "Elm St",
];

describe("the memory copy (PR 7e)", () => {
  it("lists every column the copy reads in the build's schemas", () => {
    for (const [table, columns] of Object.entries(SNAPSHOT_TABLES)) {
      const names = (SCHEMAS[table] ?? []).map((f) => f.name);
      expect(columns.filter((c) => !names.includes(c)), table).toEqual([]);
    }
  });

  it("finds the same people by index as by scanning every key", async () => {
    const { build } = await demo();
    const ix = keyIndex(build.searchKeys);
    const byPerson = new Map<string, typeof build.searchKeys>();
    for (const k of build.searchKeys) byPerson.set(k.personId, [...(byPerson.get(k.personId) ?? []), k]);
    const tries: ParsedSearch[] = [...sampleSearches(build.searchKeys)];
    for (const q of QUERIES) {
      const p = parseSearch(q);
      if (p.ok) tries.push(p.search);
    }
    // Every key's own value, typed in full and as a start.
    for (const k of build.searchKeys) {
      for (const q of [k.value, k.value.slice(0, 3)]) {
        const p = parseSearch(q);
        if (p.ok) tries.push(p.search);
      }
    }
    // Every person's name in the forms people type, whole and started.
    for (const p of build.people) {
      if (!p.firstName || !p.lastName) continue;
      for (const q of [`${p.firstName} ${p.lastName}`, `${p.lastName}, ${p.firstName}`, `${p.firstName.slice(0, 2)} ${p.lastName.slice(0, 3)}`, `${p.lastName}, ${p.firstName.slice(0, 1)}`, p.lastName.split(" ")[0]!]) {
        const r = parseSearch(q);
        if (r.ok) tries.push(r.search);
      }
      for (const ph of p.phones) {
        const r = parseSearch(ph.replace(/^\+1/, ""));
        if (r.ok) tries.push(r.search);
      }
    }
    expect(tries.length).toBeGreaterThan(200);
    let found = 0;
    for (const s of tries) {
      const scanned = [...byPerson].filter(([, keys]) => keysMatch(s, keys)).map(([id]) => id).sort();
      const indexed = [...searchIndex(s, ix)].sort();
      expect(indexed, JSON.stringify(s)).toEqual(scanned);
      if (scanned.length) found++;
    }
    expect(found).toBeGreaterThan(50);
  });

  it("loads from the tables as the build wrote them and answers exactly as the build itself", async () => {
    const d = await demo();
    const data = await loadSnapshot(new FakeSource(d.tables));
    expect(data).not.toBeNull();
    expect(data!.builtAt).toBe(BUILT_AT_SHOWN);
    expect(data!.rows.people).toBe(d.build.people.length);
    const none = () => new Set<string>();
    const direct = new MemoryCrmStore(d.build, d.activity, d.aid, none, BUILT_AT_SHOWN, d.details, d.hubspot);
    const copy = new MemoryCrmStore(data!.build, data!.activity, data!.aid, none, data!.builtAt, data!.details, data!.hubspot);
    const same = async (f: (s: CrmStore) => Promise<unknown>) => expect(sameAs(await f(copy), await f(direct))).toBe(true);
    for (const q of QUERIES) {
      const p = parseSearch(q);
      if (!p.ok) continue;
      const [a, b] = await Promise.all([copy.search(p.search, 50), direct.search(p.search, 50)]);
      expect(a, q).toEqual(b); // order included
    }
    expect(d.hubspot.length).toBeGreaterThan(4);
    expect((await copy.personPage(d.hubspot[0]!.personId))!.hubspot.length).toBeGreaterThan(0);
    for (const p of d.build.people) {
      await same((s) => s.personPage(p.personId));
      await same((s) => s.money("person", p.personId));
      await same((s) => s.removalInfo(p.personId));
      await same((s) => s.noteRecords("person", p.personId));
    }
    for (const h of d.build.households) {
      await same((s) => s.householdPage(h.householdId));
      await same((s) => s.money("household", h.householdId));
      await same((s) => s.householdAid(h.householdId));
      await same((s) => s.noteRecords("household", h.householdId));
    }
    await same((s) => s.aidCandidates());
    await same((s) => s.schoolSpellings());
  });

  it("answers from BigQuery until loaded, then from memory; a removal hides the person at once", async () => {
    const d = await demo();
    const admin = new MemoryAdminStore();
    const direct = new MemoryCrmStore(d.build, d.activity, d.aid, () => new Set(), BUILT_AT_SHOWN, d.details, d.hubspot);
    let fallbackCalls = 0;
    const fallback = new Proxy(direct, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r);
        return typeof v === "function" ? (...a: unknown[]) => (fallbackCalls++, v.apply(t, a)) : v;
      },
    });
    const source = new FakeSource(d.tables);
    const live = new LiveCrmStore(fallback, source, admin, makeLogger(() => {}), 60_000, 3_600_000, () => 0);
    const pat = parseSearch(d.build.people.find((p) => p.lastName)!.lastName!);
    if (!pat.ok) throw new Error("search");
    // checkedAt starts at 0 and now() is 0: no background load from a request.
    await live.search(pat.search);
    expect(fallbackCalls).toBe(1);
    expect(live.ready).toBe(false);

    expect((await live.warm()).state).toBe("loaded");
    expect(live.ready).toBe(true);
    const before = await live.search(pat.search, 50);
    expect(fallbackCalls).toBe(1);
    expect((await live.warm()).state).toBe("current");

    const someone = before.people[0]!.personId;
    admin.removals.push({ hash: "x", kind: "person", removalId: "r_1", by: "a", at: BUILT_AT, reason: "requested", sources: [], personId: someone });
    await live.removalsChanged();
    expect((await live.search(pat.search, 50)).people.map((p) => p.personId)).not.toContain(someone);
    expect(await live.personPage(someone)).toBeNull();
  });

  it("keeps the old copy when the tables change while loading, and shares one load between callers", async () => {
    const d = await demo();
    const source = new FakeSource(d.tables);
    const live = new LiveCrmStore(new MemoryCrmStore(d.build, null, null, () => new Set()), source, new MemoryAdminStore(), makeLogger(() => {}), 60_000, 3_600_000, () => 0);
    const [a, b] = await Promise.all([live.warm(), live.warm()]);
    expect(a).toBe(b);
    expect(live.version).toBe("v1");
    const reads = source.reads;

    source.version_ = "v2";
    source.onRead = () => {
      source.version_ = "v3";
    };
    expect((await live.warm()).state).toBe("failed");
    expect(live.version).toBe("v1");
    source.onRead = undefined;
    expect((await live.warm()).state).toBe("loaded");
    expect(live.version).toBe("v3");
    expect(source.reads).toBeGreaterThan(reads);

    source.version_ = null;
    expect((await new LiveCrmStore(live, source, new MemoryAdminStore(), makeLogger(() => {})).warm()).state).toBe("unbuilt");
  });

  it("leaves reloads to the warm-up call: a request starts one only with no copy, or a copy an hour old (PR 7f)", async () => {
    const d = await demo();
    const source = new FakeSource(d.tables);
    let now = 0;
    const live = new LiveCrmStore(new MemoryCrmStore(d.build, null, null, () => new Set()), source, new MemoryAdminStore(), makeLogger(() => {}), 60_000, 3_600_000, () => now);
    source.version_ = null; // not built yet: a request tries, then waits a minute before trying again
    await live.schoolSpellings();
    await live.warm();
    source.version_ = "v1";
    now = 30_000;
    await live.schoolSpellings();
    expect(live.ready).toBe(false);
    now = 61_000;
    await live.schoolSpellings(); // no copy: a request starts the load
    await live.warm();
    expect(live.version).toBe("v1");

    source.version_ = "v2"; // a build finished: requests within the hour don't reload
    now = 61_000 + 30 * 60_000;
    await live.schoolSpellings();
    expect(live.version).toBe("v1");
    now = 61_000 + 61 * 60_000;
    await live.schoolSpellings();
    await live.warm(); // joins the load the request started
    expect(live.version).toBe("v2");
  });

  it("keeps answering from the old copy while a new one loads (PR 7f)", async () => {
    const d = await demo();
    const source = new FakeSource(d.tables);
    const live = new LiveCrmStore(new MemoryCrmStore(d.build, null, null, () => new Set()), source, new MemoryAdminStore(), makeLogger(() => {}), 60_000, 3_600_000, () => 0);
    await live.warm();
    source.version_ = "v2";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const read = source.read.bind(source);
    source.read = async (t, c) => (await gate, read(t, c));
    const loading = live.warm();
    await new Promise((r) => setTimeout(r, 5));
    expect(live.ready).toBe(true);
    expect(live.version).toBe("v1");
    expect((await live.schoolSpellings()).length).toBeGreaterThan(0);
    release();
    expect((await loading).state).toBe("loaded");
    expect(live.version).toBe("v2");
  });
});

describe("the deploy self-check of the memory copy (PR 7e)", () => {
  const ids = (d: Awaited<ReturnType<typeof demo>>) => ({
    personId: [...d.build.people].sort((a, b) => b.recordCount - a.recordCount)[0]!.personId,
    householdId: [...d.build.households].sort((a, b) => b.memberCount - a.memberCount)[0]!.householdId,
  });

  it("passes when memory and the tables agree, logging counts and booleans only", async () => {
    const d = await demo();
    const lines: string[] = [];
    const crm = new MemoryCrmStore(d.build, d.activity, d.aid, () => new Set(), BUILT_AT_SHOWN, d.details, d.hubspot);
    expect(await checkSnapshot({ source: new FakeSource(d.tables), crm, admin: new MemoryAdminStore() }, ids(d), makeLogger((l) => lines.push(l)))).toBe(true);
    const all = lines.join("\n").toLowerCase();
    expect(all).toMatch(/memory searches/);
    expect(all).not.toMatch(/\[refused\]/);
    const esc = (x: string) => x.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const secret of demoSecrets()) expect(all).not.toMatch(new RegExp(`(^|[^a-z0-9])${esc(secret)}([^a-z0-9]|$)`));
  });

  it("fails when the copy reads a table differently", async () => {
    const d = await demo();
    const crm = new MemoryCrmStore(d.build, d.activity, d.aid, () => new Set(), BUILT_AT_SHOWN, d.details, d.hubspot);
    const { householdId } = ids(d);
    const tables = { ...d.tables, household_members: d.tables.household_members!.filter((r) => r.household_id !== householdId) };
    expect(await checkSnapshot({ source: new FakeSource(tables), crm, admin: new MemoryAdminStore() }, ids(d), makeLogger(() => {}))).toBe(false);
  });
});

describe("notes and aid rules in memory (PR 7e)", () => {
  it("lists notes as the store does, and re-reads after every write", async () => {
    const inner = new MemoryAdminStore();
    let reads = 0;
    const all = inner.allNotes.bind(inner);
    inner.allNotes = async () => (reads++, all());
    const cached = new CachedAdminStore(inner);
    const t = { kind: "person" as const, id: "p_00000000000000aa", records: ["fareharbor:a:1"] };
    const moved = { kind: "person" as const, id: "p_00000000000000bb", records: ["fareharbor:a:1", "shopify:b"] };
    await cached.addNote(t, "n_0000000000000001", "first", "a@x.org");
    await cached.addNote(t, "n_0000000000000002", "second", "a@x.org");
    await cached.addNote({ kind: "household", id: "h_00000000000000aa", records: ["fareharbor:a:1"] }, "n_0000000000000003", "home", "a@x.org");
    const r0 = reads;
    expect(await cached.listNotes(moved)).toEqual(await inner.listNotes(moved));
    expect((await cached.listNotes(moved)).map((n) => n.body)).toEqual(["second", "first"]);
    expect(reads).toBe(r0); // served from memory
    await cached.editNote("n_0000000000000001", "first, edited", "b@x.org");
    expect(await cached.listNotes(t)).toEqual(await inner.listNotes(t));
    expect((await cached.listNotes(t))[1]!.versions.map((v) => v.body)).toEqual(["first"]);
    await cached.deleteNote("n_0000000000000002");
    expect((await cached.listNotes(t)).map((n) => n.noteId)).toEqual(["n_0000000000000001"]);
    expect(await cached.deleteNotesFor(t)).toBe(1);
    expect(await cached.listNotes(t)).toEqual([]);
    expect(await cached.listNotes({ kind: "household", id: "h_00000000000000aa", records: [] })).toHaveLength(1);
  });

  it("keeps the aid rules until they're saved", async () => {
    const inner = new MemoryAdminStore();
    inner.aidRules = [{ kind: "category", value: "Financial Aid" }];
    const cached = new CachedAdminStore(inner);
    expect(await cached.getAidRules()).toEqual([{ kind: "category", value: "Financial Aid" }]);
    inner.aidRules = []; // changed behind its back: not seen
    expect(await cached.getAidRules()).toHaveLength(1);
    await cached.setAidRules([{ kind: "item", value: "Scholarship" }], "a@x.org");
    expect(await cached.getAidRules()).toEqual([{ kind: "item", value: "Scholarship" }]);
  });
});

describe("the warm-up address (PR 7e)", () => {
  const app = (warm?: Parameters<typeof createCustomersApi>[0]["warm"]) => {
    const build = buildMatches(DEMO_CONTACTS, new Map());
    const admin = new MemoryAdminStore();
    return createCustomersApi({
      auth: { allowedDomains: ["calleva.org"], verifyIdToken: async () => ({ email: "x@calleva.org", email_verified: true, firebase: { sign_in_provider: "google.com" } }) },
      allowedDomains: ["calleva.org"],
      access: new MemoryAccessList({ viewers: [], sensitive: [], admins: ["x@calleva.org"] }),
      preview: new MemoryPreviewStore(build),
      crm: new MemoryCrmStore(build, null, null, admin.removedIds),
      admin,
      log: makeLogger(() => {}),
      hashKey: async () => KEY,
      warm,
    });
  };
  const run = async () => ({ state: "current" as const, ms: 1, heapMb: 1 });

  it("refuses calls without the scheduler's signed token, and runs for it", async () => {
    let runs = 0;
    const warm = { verify: async (t: string) => t === "good", run: async () => (runs++, run()) };
    expect((await request(app(warm)).post("/customers-api/internal/warm")).status).toBe(401);
    expect((await request(app(warm)).post("/customers-api/internal/warm").set("Authorization", "Bearer bad")).status).toBe(401);
    // A user's sign-in token isn't the scheduler's.
    expect((await request(app(warm)).post("/customers-api/internal/warm").set("Authorization", "Bearer t:x@calleva.org")).status).toBe(401);
    expect(runs).toBe(0);
    const ok = await request(app(warm)).post("/customers-api/internal/warm").set("Authorization", "Bearer good");
    expect(ok.status).toBe(200);
    expect(ok.body.state).toBe("current");
    expect(runs).toBe(1);
  });

  it("refuses everything when no warm-up is configured", async () => {
    expect((await request(app()).post("/customers-api/internal/warm").set("Authorization", "Bearer good")).status).toBe(401);
  });
});
