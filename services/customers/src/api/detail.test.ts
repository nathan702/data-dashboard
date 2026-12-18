import request from "supertest";
import { describe, expect, it } from "vitest";
import type { CrmHouseholdDetail, CrmMoneyResponse, CrmPersonDetail } from "@dash/shared";
import { DEMO_CONTACTS, demoSecrets } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildActivity } from "../match/activity.js";
import { buildMatches } from "../match/build.js";
import { buildDetails } from "../match/details.js";
import { demoMarts } from "../match/store.js";
import { MemoryAccessList, type VerifiedToken } from "./access.js";
import { createCustomersApi } from "./app.js";
import { MemoryPageSettings } from "./pageSettings.js";
import { MemoryAdminStore, MemoryCrmStore, MemoryPreviewStore, moneyBySeason, moneyLineCount } from "./store.js";

/**
 * PR 7b: full person and household detail. Every CRM viewer gets camp
 * sessions, what Campminder says per season, and bookings without amounts;
 * money (charges, credits, booking totals) is for admins only.
 */
const DOMAINS = ["calleva.org"];
const ADMIN = "admin@calleva.org";
const SENSITIVE = "sensitive@calleva.org";
const VIEWER = "viewer@calleva.org";
const KEY = "k".repeat(40);
const google = (email: string): VerifiedToken => ({ email, email_verified: true, firebase: { sign_in_provider: "google.com" } });

function setup(schoolSettings: unknown = null) {
  const lines: string[] = [];
  const build = buildMatches(DEMO_CONTACTS, new Map());
  const previous = new Map(build.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  const marts = demoMarts(KEY);
  const admin = new MemoryAdminStore();
  const crm = new MemoryCrmStore(build, buildActivity(previous, marts.camp, marts.bookings, KEY), null, admin.removedIds, undefined, buildDetails(previous, marts.details, KEY));
  const app = createCustomersApi({
    auth: { allowedDomains: DOMAINS, verifyIdToken: async (t) => google(t.slice(2)) },
    allowedDomains: DOMAINS,
    access: new MemoryAccessList({ viewers: [VIEWER], sensitive: [SENSITIVE], admins: [ADMIN] }),
    preview: new MemoryPreviewStore(build),
    crm,
    admin,
    log: makeLogger((l) => lines.push(l)),
    hashKey: async () => KEY,
    pageSettings: new MemoryPageSettings(schoolSettings, { "2026": "2025-09-02" }),
  });
  const get = (path: string, email = ADMIN) => request(app).get(`/customers-api${path}`).set("Authorization", `Bearer t:${email}`);
  const person = (record: string) => previous.get(record)!.personId;
  const household = (record: string) => previous.get(record)!.householdIds[0]!;
  return { app, admin, lines, get, person, household };
}

describe("person and household detail (PR 7b)", () => {
  it("shows every viewer a camper's sessions (not enrolled ones flagged), seasons and the calendar", async () => {
    const s = setup();
    const r = await s.get(`/person/${s.person("campminder:person:1003")}`, VIEWER);
    expect(r.status).toBe(200);
    const d = (r.body as CrmPersonDetail).detail;
    expect(d.campminderStarts).toEqual({ "2026": "2025-09-02" });
    expect(d.sessions).toHaveLength(7);
    expect(d.sessions.filter((x) => !x.enrolled).map((x) => x.status)).toEqual(["Cancelled"]);
    expect(d.camperSeasons.map((c) => [c.season, c.schoolGrade, c.gender])).toEqual([
      [2026, "4", "F"],
      [2025, "3", "F"],
    ]);
    // Two spellings of one school, still waiting for review: shown under one name, as the dashboard's reports do.
    expect(new Set(d.camperSeasons.map((c) => c.school)).size).toBe(1);
    expect(d.camperSeasons[0]!.school).toMatch(/^Poolesville Elem/);
    expect(d.camperSeasons[0]!.yearsAsCamper).toBe(2);
  });

  it("names schools as Settings → Schools does", async () => {
    const s = setup({ version: 2, schools: { "c-pes": { name: "Poolesville Elementary School", type: "public", state: "MD", county: null } }, assignments: { "Poolesville Elem": "c-pes", "Poolesville Elementary": "c-pes" } });
    const d = ((await s.get(`/person/${s.person("campminder:person:1003")}`, VIEWER)).body as CrmPersonDetail).detail;
    expect(d.camperSeasons.map((c) => c.school)).toEqual(["Poolesville Elementary School", "Poolesville Elementary School"]);
  });

  it("gives households their members' sessions and bookings, and their home's facts", async () => {
    const s = setup();
    const b = (await s.get(`/household/${s.household("campminder:cm-1001")}`, VIEWER)).body as CrmHouseholdDetail;
    expect(b.detail.sessions.length).toBe(7);
    expect(b.facts).toMatchObject({ location: { lat: 39.147, lon: -77.41 }, parentOccupations: ["Education", "Legal"], heardAbout: "Web Search" });
    expect(b.facts!.distanceMiles).toBeLessThan(2);
  });

  it("shows bookings with guest types to everyone, amounts to admins only", async () => {
    const s = setup();
    const id = s.person("fareharbor:fh-9001");
    const viewer = (await s.get(`/person/${id}`, VIEWER)).body as CrmPersonDetail;
    const booking = viewer.detail.bookings.find((x) => x.bookingUuid === "fh-9001")!;
    expect(booking.guestTypes).toEqual([{ type: "Adult", count: 2 }, { type: "Child", count: 2 }]);
    expect("amount" in booking).toBe(false);
    const sensitive = (await s.get(`/person/${id}`, SENSITIVE)).body as CrmPersonDetail;
    expect(sensitive.detail.bookings.every((x) => !("amount" in x))).toBe(true);
    const admin = (await s.get(`/person/${id}`)).body as CrmPersonDetail;
    expect(admin.detail.bookings.find((x) => x.bookingUuid === "fh-9001")!.amount).toBe(120);
    const cancelled = (await s.get(`/person/${s.person("fareharbor:fh-9201")}`, VIEWER)).body as CrmPersonDetail;
    expect(cancelled.detail.bookings[0]).toMatchObject({ cancelled: true });
  });

  it("never sends money to viewers or the sensitive level", async () => {
    const s = setup();
    const h = s.household("campminder:cm-1001");
    for (const email of [VIEWER, SENSITIVE]) {
      expect((await s.get(`/household/${h}/money`, email)).status).toBe(403);
      expect((await s.get(`/person/${s.person("campminder:person:1003")}/money`, email)).status).toBe(403);
      for (const path of [`/household/${h}`, `/person/${s.person("campminder:person:1003")}`, `/person/${s.person("fareharbor:fh-9001")}`]) {
        const text = JSON.stringify((await s.get(path, email)).body);
        expect(text).not.toMatch(/"amount"|"charges"|"credits"|Tuition|"revenue/);
      }
    }
    expect(s.admin.log.filter((e) => e.action === "money_view")).toHaveLength(0);
  });

  it("gives admins money by season (charges and credits, never payments), logged as money_view", async () => {
    const s = setup();
    const h = s.household("campminder:cm-1001");
    const r = await s.get(`/household/${h}/money`);
    expect(r.status).toBe(200);
    const m = r.body as CrmMoneyResponse;
    expect(m.seasons.map((x) => [x.season, x.charges, x.credits, x.net])).toEqual([
      [2026, 1550, 50, 1500],
      [2025, 1350, 400, 950],
    ]);
    expect(m.seasons.flatMap((x) => x.lines).every((l) => l.type === "debit" || l.type === "credit")).toBe(true);
    // FareHarbor bookings with an amount are lines too, grouped by business line.
    expect(m.seasons.flatMap((x) => x.bookingGroups.map((g) => [x.season, g.businessLine, g.total, g.lines.map((l) => l.bookingUuid)]))).toEqual([[2025, "haunted_forest", 120, ["fh-9001"]]]);
    expect(m.seasons.find((x) => x.season === 2025)!.bookings).toBe(120);
    // 8 Campminder lines and 1 booking.
    expect(s.admin.log.filter((e) => e.action === "money_view").map((e) => [e.targetId, e.rowCount])).toEqual([[h, 9]]);
    const booker = await s.get(`/person/${s.person("fareharbor:fh-9001")}/money`);
    expect((booker.body as CrmMoneyResponse).seasons).toEqual([
      {
        season: 2025, charges: 0, credits: 0, net: 0, bookings: 120, lines: [],
        bookingGroups: [{ businessLine: "haunted_forest", total: 120, lines: [{ personId: expect.any(String), bookingUuid: "fh-9001", serviceDate: expect.any(String), item: "Haunted Forest Friday", guests: 4, cancelled: false, amount: 120 }] }],
      },
    ]);
    expect((await s.get("/person/p_0000000000000000/money")).status).toBe(404);
    expect((await s.get("/person/nonsense/money")).status).toBe(404);
  });

  it("leaves a removed person's detail and money out at once", async () => {
    const s = setup();
    const id = s.person("campminder:person:1003");
    const removed = await request(s.app).post(`/customers-api/person/${id}/remove`).set("Authorization", `Bearer t:${ADMIN}`).send({ reason: "duplicate_or_test" });
    expect(removed.status).toBe(200);
    expect((await s.get(`/person/${id}/money`)).status).toBe(404);
    const b = (await s.get(`/household/${s.household("campminder:cm-1001")}`)).body as CrmHouseholdDetail;
    expect(b.detail.sessions).toHaveLength(0);
    const m = (await s.get(`/household/${s.household("campminder:cm-1001")}/money`)).body as CrmMoneyResponse;
    expect(m.seasons.flatMap((x) => x.lines)).toHaveLength(0);
  });

  it("logs no names, schools or money", async () => {
    const s = setup();
    await s.get(`/person/${s.person("campminder:person:1003")}`, VIEWER);
    await s.get(`/household/${s.household("campminder:cm-1001")}/money`);
    const text = s.lines.join("\n");
    for (const v of [...demoSecrets(), "Poolesville Elementary", "Tuition", "1550"]) expect(text).not.toContain(v);
  });

  it("lists FareHarbor money by business line in the dashboard's order, leaving hidden amounts out", () => {
    const b = (bookingUuid: string, businessLine: string, revenueCents: number | null) => ({
      personId: "p_1", bookingUuid, season: 2026, businessLine, item: "Item", status: "booked", serviceDate: "2026-10-01", guests: 2, revenueCents,
    });
    const m = moneyBySeason([], [b("u1", "unassigned", 100), b("u2", "haunted_forest", 200), b("u3", "river_school", 300), b("u4", "events", null), b("u5", "haunted_forest", 50)]);
    expect(m.seasons[0]!.bookingGroups.map((g) => [g.businessLine, g.total, g.lines.length])).toEqual([
      ["river_school", 3, 1],
      ["haunted_forest", 2.5, 2],
      ["unassigned", 1, 1],
    ]);
    expect(m.seasons[0]!.bookings).toBe(6.5);
    expect(moneyLineCount(m)).toBe(4);
  });

  it("shows admins the access log (Access → Access log), filtered by person or action, and logs opening it", async () => {
    const s = setup();
    await request(s.app).post("/customers-api/search").set("Authorization", `Bearer t:${VIEWER}`).send({ q: "Brightwater" });
    await s.get(`/household/${s.household("campminder:cm-1001")}`);
    expect((await s.get("/access-log", VIEWER)).status).toBe(403);
    expect((await s.get("/access-log", SENSITIVE)).status).toBe(403);
    const all = (await s.get("/access-log")).body as { rows: Array<{ email: string; action: string; targetId: string | null; rowCount: number }> };
    expect(all.rows.map((r) => r.action)).toEqual(["household_page", "search"]);
    expect(all.rows[1]).toMatchObject({ email: VIEWER, targetId: "name" });
    const mine = (await s.get(`/access-log?email=${encodeURIComponent(VIEWER)}`)).body as typeof all;
    expect(mine.rows.map((r) => r.action)).toEqual(["search"]);
    const pages = (await s.get("/access-log?action=household_page")).body as typeof all;
    expect(pages.rows.every((r) => r.action === "household_page")).toBe(true);
    // Opening it is logged; the search text never appears.
    expect(s.admin.log.filter((e) => e.action === "access_log_view")).toHaveLength(3);
    expect(JSON.stringify(all)).not.toContain("Brightwater");
  });
});
