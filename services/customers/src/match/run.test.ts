import { describe, expect, it } from "vitest";
import { DEMO_CONTACTS, DEMO_HUBSPOT, demoSecrets } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildSelfCheck, runBuild } from "./run.js";
import { demoMarts, MemoryBuildStore } from "./store.js";

const KEY = "k".repeat(40);

describe("matching build job", () => {
  it("builds, then skips while nothing changed, then rebuilds keeping ids", async () => {
    const store = new MemoryBuildStore();
    store.records = DEMO_CONTACTS;
    const lines: string[] = [];
    const log = makeLogger((l) => lines.push(l));
    expect(await runBuild(store, log, KEY)).toBe(true);
    expect(store.writes).toBe(1);
    const ids = store.written!.sourceRecords.map((r) => r.personId);

    expect(await runBuild(store, log, KEY)).toBe(true);
    expect(store.writes).toBe(1);
    expect(lines.some((l) => /build skipped.*unchanged/.test(l))).toBe(true);
    // Activity is rewritten every run, even when matching is skipped.
    expect(store.activityWrites).toBe(2);

    store.records = [...DEMO_CONTACTS, { source: "fareharbor", sourceId: "fh-new", kind: "customer", firstName: "Ada", lastName: "Lovelace", emails: ["ada.l@example.com"], phones: [], address: null }];
    expect(await runBuild(store, log, KEY)).toBe(true);
    expect(store.writes).toBe(2);
    expect(store.written!.sourceRecords.slice(0, ids.length).map((r) => r.personId)).toEqual(ids);
  });

  it("logs counts only, never a name, email or phone", async () => {
    const store = new MemoryBuildStore();
    store.records = DEMO_CONTACTS;
    const lines: string[] = [];
    await runBuild(store, makeLogger((l) => lines.push(l)), KEY);
    const all = lines.join("\n");
    expect(all).toMatch(/"people":\d+/);
    for (const secret of demoSecrets()) expect(all).not.toContain(secret);
  });

  it("keeps HubSpot out of matching until it is turned on, and copies its lists", async () => {
    const store = new MemoryBuildStore();
    store.records = DEMO_CONTACTS;
    store.hubspotCatalog = [{ kind: "contact_property", name: "contact_type" }];
    const lines: string[] = [];
    expect(await runBuild(store, makeLogger((l) => lines.push(l)), KEY)).toBe(true);
    expect(DEMO_CONTACTS.some((r) => r.source === "hubspot")).toBe(true);
    expect(store.written!.sourceRecords.some((r) => r.source === "hubspot")).toBe(false);
    expect(store.hubspotCatalogCopy).toEqual(store.hubspotCatalog);
    expect(lines.some((l) => /hubspot catalog copied.*"rows":1/.test(l))).toBe(true);
  });

  it("previews HubSpot while it's off, then joins it once turned on, keeping everyone else's ids", async () => {
    const store = new MemoryBuildStore();
    store.records = [...DEMO_CONTACTS, ...DEMO_HUBSPOT.records];
    store.hubspotLinks = DEMO_HUBSPOT.links.concat(
      DEMO_HUBSPOT.familyLinks.slice(2).map((l) => ({ contactId: l.parent.slice(8), toType: "contact" as const, toId: l.child.slice(8), relation: "parent_of" as const, labelIds: [] })),
    );
    store.hubspotCompanies = DEMO_HUBSPOT.companies;
    store.hubspotPrograms = DEMO_HUBSPOT.programs;
    const lines: string[] = [];
    const log = makeLogger((l) => lines.push(l));
    expect(await runBuild(store, log, KEY)).toBe(true);
    const off = store.written!;
    expect(off.sourceRecords.some((r) => r.source === "hubspot")).toBe(false);
    const v = (metric: string, dimension: string) => store.hubspotPreview!.stats.find((s) => s.metric === metric && s.dimension === dimension)?.value;
    expect(v("state", "off")).toBe(1);
    expect(v("hubspot_records", "total")).toBe(DEMO_CONTACTS.filter((r) => r.source === "hubspot").length + DEMO_HUBSPOT.records.length);
    expect(v("joined_by", "child_camper")).toBe(1); // Juni is the camper Juniper
    expect(v("family_links", "guarded_parents")).toBe(1); // the teacher labelled for a class
    expect(store.hubspotPreview!.items.some((i) => i.itemKind === "new_household" && i.hubspotIds.includes("hs-6101"))).toBe(true);
    expect(store.hubspotPeople).toEqual([]); // nobody from HubSpot is in the live build yet
    expect(lines.some((l) => /hubspot preview.*"status":"off"/.test(l))).toBe(true);

    store.hubspotOn = true;
    expect(await runBuild(store, log, KEY)).toBe(true);
    const on = store.written!;
    expect(on.sourceRecords.some((r) => r.source === "hubspot")).toBe(true);
    const id = (w: typeof on, k: string) => w.sourceRecords.find((r) => `${r.source}:${r.sourceId}` === k)?.personId;
    expect(id(on, "hubspot:hs-6002")).toBe(id(on, "campminder:person:1003"));
    for (const r of off.sourceRecords.filter((x) => x.source === "fareharbor")) expect(id(on, `fareharbor:${r.sourceId}`)).toBe(r.personId);
    const items = store.hubspotPeople!;
    const juniper = id(on, "campminder:person:1003")!;
    expect(items.filter((i) => i.personId === juniper).map((i) => i.itemKind).sort()).toEqual(["program", "waiver"]);
    expect(items.some((i) => i.itemKind === "signer_only" && i.itemName === "Spring Pond Study")).toBe(true);
    expect(items.some((i) => i.itemKind === "job_title" && i.itemName === "Science teacher")).toBe(true);
    expect(items.some((i) => i.itemKind === "company")).toBe(true);
    expect(v("state", "on")).toBe(1);

    const all = lines.join("\n");
    for (const secret of demoSecrets()) expect(all).not.toContain(secret);
  });

  it("reports a failure instead of crashing", async () => {
    const store = new MemoryBuildStore();
    store.fingerprint = async () => {
      throw new Error("Query error: Unrecognized name: row_hsh");
    };
    expect(await runBuild(store, makeLogger(() => {}), KEY)).toBe(false);
  });
});

describe("build self-check", () => {
  it("passes on working stores, keeps ids across its rebuild, and drops its scratch tables", async () => {
    const real = new MemoryBuildStore();
    const scratch = Object.assign(new MemoryBuildStore(), { dropped: false, async dropScratch() { this.dropped = true; } });
    const lines: string[] = [];
    expect(await buildSelfCheck(real, scratch, makeLogger((l) => lines.push(l)), KEY)).toBe(true);
    expect(scratch.dropped).toBe(true);
    expect(lines.filter((l) => /"step"/.test(l))).toHaveLength(19);
  });

  it("checks activity on scratch tables against the marts' own totals for the real build's records", async () => {
    const real = new MemoryBuildStore();
    real.records = DEMO_CONTACTS;
    real.marts = demoMarts(KEY);
    await runBuild(real, makeLogger(() => {}), KEY);
    const scratch = Object.assign(new MemoryBuildStore(), { marts: real.marts, dropped: false, async dropScratch() { this.dropped = true; } });
    const lines: string[] = [];
    expect(await buildSelfCheck(real, scratch, makeLogger((l) => lines.push(l)), KEY)).toBe(true);
    // Juniper 6 sessions + Ada 2 (the unmatched camper's 4 don't count); two bookings, 6 guests.
    expect(await scratch.readActivityTotals()).toEqual({ campSessions: 8, bookings: 2, guests: 6 });
    expect(lines.join("\n")).toMatch(/"campersWithSessions":2/);
    const all = lines.join("\n");
    for (const secret of demoSecrets()) expect(all).not.toContain(secret);

    // A different key (the hashes don't match the marts'): the self-check fails.
    const scratch2 = Object.assign(new MemoryBuildStore(), { marts: real.marts, async dropScratch() {} });
    expect(await buildSelfCheck(real, scratch2, makeLogger(() => {}), "x".repeat(40))).toBe(false);

    // Totals that don't add up: fails.
    const scratch3 = Object.assign(new MemoryBuildStore(), { marts: real.marts, async dropScratch() {} });
    scratch3.martTotalsFor = async () => ({ campSessions: 9, bookings: 2, guests: 6 });
    expect(await buildSelfCheck(real, scratch3, makeLogger(() => {}), KEY)).toBe(false);
  });
  it("checks financial aid on scratch tables against the marts' own credit lines (PR 8)", async () => {
    const real = new MemoryBuildStore();
    real.records = DEMO_CONTACTS;
    real.marts = demoMarts(KEY);
    await runBuild(real, makeLogger(() => {}), KEY);
    // The hourly run wrote candidates (no rules ticked yet, so no household aid).
    expect(real.aid!.candidates.length).toBeGreaterThan(0);
    expect(real.aid!.households).toEqual([]);
    const scratch = Object.assign(new MemoryBuildStore(), { marts: real.marts, async dropScratch() {} });
    const lines: string[] = [];
    expect(await buildSelfCheck(real, scratch, makeLogger((l) => lines.push(l)), KEY)).toBe(true);
    // With no rules ticked, every credit category stands in: Juniper's 400 and 50, Ada's 300.50.
    expect(await scratch.readAidTotals()).toMatchObject({ categoryLines: 4, categoryCents: 95050, householdLines: 3, householdCents: 75050 });
    expect(lines.join("\n")).toMatch(/"totalsMatch":true/);
    // Ticked rules are used when there are some.
    real.aidRules = [{ kind: "item", value: "Campership" }];
    const scratch2 = Object.assign(new MemoryBuildStore(), { marts: real.marts, async dropScratch() {} });
    expect(await buildSelfCheck(real, scratch2, makeLogger(() => {}), KEY)).toBe(true);
    expect((await scratch2.readAidTotals()).householdCents).toBe(30050);
    // Totals that don't add up: fails.
    const scratch3 = Object.assign(new MemoryBuildStore(), { marts: real.marts, async dropScratch() {} });
    scratch3.martAidTotalsFor = async () => ({ categoryLines: 4, categoryCents: 95050, itemLines: 4, itemCents: 95050, householdLines: 1, householdCents: 30049 });
    expect(await buildSelfCheck(real, scratch3, makeLogger(() => {}), KEY)).toBe(false);
  });

  it("checks the copied detail tables against the marts' own counts (PR 7b)", async () => {
    const real = new MemoryBuildStore();
    real.records = DEMO_CONTACTS;
    real.marts = demoMarts(KEY);
    await runBuild(real, makeLogger(() => {}), KEY);
    expect(real.details!.camperSessions.length).toBeGreaterThan(0);
    const scratch = Object.assign(new MemoryBuildStore(), { marts: real.marts, async dropScratch() {} });
    const lines: string[] = [];
    expect(await buildSelfCheck(real, scratch, makeLogger((l) => lines.push(l)), KEY)).toBe(true);
    expect(lines.join("\n")).toMatch(/"step":"details_write_and_counts","ok":true/);
    expect(lines.join("\n")).toMatch(/"moneyMatch":true/);
    const scratch2 = Object.assign(new MemoryBuildStore(), { marts: real.marts, async dropScratch() {} });
    scratch2.martDetailCountsFor = async () => ({ sessions: 1, bookings: 0, moneyLines: 0, moneyCents: 0 });
    expect(await buildSelfCheck(real, scratch2, makeLogger(() => {}), KEY)).toBe(false);
  });

  it("fails when a query fails, and still drops the scratch tables", async () => {
    const real = new MemoryBuildStore();
    real.readSettings = async () => {
      throw new Error("Access Denied: Table customers_admin.match_exclusions");
    };
    const scratch = Object.assign(new MemoryBuildStore(), { dropped: false, async dropScratch() { this.dropped = true; } });
    expect(await buildSelfCheck(real, scratch, makeLogger(() => {}), KEY)).toBe(false);
    expect(scratch.dropped).toBe(true);
  });
});
