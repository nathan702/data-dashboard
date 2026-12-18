import request from "supertest";
import { describe, expect, it } from "vitest";
import { CRM_SEARCH_KINDS, PREVIEW_VIEWS, type CrmHouseholdDetail, type CrmPersonDetail, type CrmSearchResponse, type PreviewListResponse, type PreviewPersonDetail } from "@dash/shared";
import { DEMO_CONTACTS, demoSecrets } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildActivity } from "../match/activity.js";
import { buildAid } from "../match/aid.js";
import { buildMatches } from "../match/build.js";
import { buildDetails } from "../match/details.js";
import { demoMarts } from "../match/store.js";
import { accessLevel, cleanAccessList, decideSignIn, MemoryAccessList, type VerifiedToken } from "./access.js";
import { createCustomersApi } from "./app.js";
import { apiSelfCheck } from "./selfCheck.js";
import { MemoryAdminStore, MemoryCrmStore, MemoryPreviewStore } from "./store.js";

const DOMAINS = ["calleva.org"];
const ADMIN = "admin@calleva.org";
const google = (email: string): VerifiedToken => ({ email, email_verified: true, firebase: { sign_in_provider: "google.com" } });
const KEY = "k".repeat(40);
const VIEWER = "viewer@calleva.org";

/** The demo warehouse: one build of the demo people and their activity from the demo marts. */
function demoWarehouse() {
  const res = buildMatches(DEMO_CONTACTS, new Map());
  const previous = new Map(res.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  const marts = demoMarts(KEY);
  const aid = buildAid(previous, marts.aidCredits, [{ kind: "category", value: "Financial Aid" }], KEY);
  return { res, previous, crm: new MemoryCrmStore(res, buildActivity(previous, marts.camp, marts.bookings, KEY), aid, undefined, undefined, buildDetails(previous, marts.details, KEY)) };
}

function setup(list = { viewers: ["viewer@calleva.org"], sensitive: ["sensitive@calleva.org"], admins: [ADMIN] }) {
  const lines: string[] = [];
  const access = new MemoryAccessList(list);
  const admin = new MemoryAdminStore();
  const preview = new MemoryPreviewStore(buildMatches(DEMO_CONTACTS, new Map()));
  const warehouse = demoWarehouse();
  const app = createCustomersApi({
    auth: {
      allowedDomains: DOMAINS,
      // Tokens in tests are "t:<email>"; anything else is an expired session.
      async verifyIdToken(t) {
        if (!t.startsWith("t:")) throw new Error("expired");
        return google(t.slice(2));
      },
    },
    allowedDomains: DOMAINS,
    access,
    preview,
    crm: warehouse.crm,
    admin,
    log: makeLogger((l) => lines.push(l)),
    hashKey: async () => KEY,
  });
  const get = (path: string, email = ADMIN) => request(app).get(`/customers-api${path}`).set("Authorization", `Bearer t:${email}`);
  const search = (q: unknown, email = VIEWER) => request(app).post("/customers-api/search").set("Authorization", `Bearer t:${email}`).send({ q });
  return { app, access, admin, preview, lines, get, search, warehouse };
}

describe("who may use the customer database", () => {
  it("signs in like the dashboard: verified Google accounts in an allowed domain", () => {
    expect(decideSignIn(google("a@calleva.org"), DOMAINS)).toEqual({ ok: true, email: "a@calleva.org" });
    expect(decideSignIn(google("a@example.com"), DOMAINS).ok).toBe(false);
    expect(decideSignIn({ ...google("a@calleva.org"), email_verified: false }, DOMAINS).ok).toBe(false);
    expect(decideSignIn({ ...google("a@calleva.org"), firebase: { sign_in_provider: "password" } }, DOMAINS).ok).toBe(false);
  });

  it("gives the highest level an email is listed at; empty lists mean nobody", () => {
    const list = { viewers: ["v@calleva.org", "A@calleva.org"], sensitive: ["s@calleva.org"], admins: ["a@calleva.org"] };
    expect(accessLevel("a@calleva.org", list)).toBe("admin");
    expect(accessLevel("S@calleva.org", list)).toBe("sensitive");
    expect(accessLevel("v@calleva.org", list)).toBe("viewer");
    expect(accessLevel("x@calleva.org", list)).toBeNull();
    expect(accessLevel("a@calleva.org", { viewers: [], sensitive: [], admins: [] })).toBeNull();
  });

  it("cleans a saved list and refuses one that locks the saver or everyone out", () => {
    const ok = cleanAccessList({ viewers: [" V@Calleva.org ", "v@calleva.org"], sensitive: [], admins: [ADMIN] }, DOMAINS, ADMIN);
    expect(ok).toEqual({ ok: true, list: { viewers: ["v@calleva.org"], sensitive: [], admins: [ADMIN] } });
    expect(cleanAccessList({ viewers: [], sensitive: [], admins: [] }, DOMAINS, ADMIN).ok).toBe(false);
    expect(cleanAccessList({ viewers: [], sensitive: [], admins: ["other@calleva.org"] }, DOMAINS, ADMIN).ok).toBe(false);
    expect(cleanAccessList({ viewers: ["someone@example.com"], sensitive: [], admins: [ADMIN] }, DOMAINS, ADMIN).ok).toBe(false);
    expect(cleanAccessList({ viewers: ["not an email"], sensitive: [], admins: [ADMIN] }, DOMAINS, ADMIN).ok).toBe(false);
  });
});

describe("customers-api", () => {
  it("refuses unsigned and expired requests, and accounts outside the domain", async () => {
    const { app, get } = setup();
    expect((await request(app).get("/customers-api/me")).status).toBe(401);
    expect((await request(app).get("/customers-api/me").set("Authorization", "Bearer nope")).status).toBe(401);
    expect((await get("/me", "someone@example.com")).status).toBe(403);
    expect((await request(app).get("/customers-api/preview/summary")).status).toBe(401);
  });

  it("tells each account its level; only admins open the preview and the access list", async () => {
    const { get } = setup();
    expect((await get("/me", "nobody@calleva.org")).body).toEqual({ email: "nobody@calleva.org", level: null });
    expect((await get("/me", "viewer@calleva.org")).body.level).toBe("viewer");
    expect((await get("/me")).body.level).toBe("admin");
    for (const email of ["nobody@calleva.org", "viewer@calleva.org", "sensitive@calleva.org"]) {
      expect((await get("/preview/summary", email)).status).toBe(403);
      expect((await get("/preview/list?view=overlap", email)).status).toBe(403);
      expect((await get("/access", email)).status).toBe(403);
    }
    expect((await get("/preview/summary")).status).toBe(200);
  });

  it("gives nobody access while the list is empty", async () => {
    const { get } = setup({ viewers: [], sensitive: [], admins: [] });
    expect((await get("/me")).body.level).toBeNull();
    expect((await get("/preview/summary")).status).toBe(403);
  });

  it("serves the summary and every list, paged", async () => {
    const { get } = setup();
    const summary = (await get("/preview/summary")).body;
    expect(summary.builtAt).toEqual(expect.any(String));
    expect(summary.stats.find((s: { metric: string; dimension: string }) => s.metric === "total" && s.dimension === "records").value).toBe(DEMO_CONTACTS.length);
    for (const view of PREVIEW_VIEWS) {
      const res = await get(`/preview/list?view=${view}&page=1`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ view, page: 1, pageSize: 50 });
      expect(res.body.total).toBeGreaterThanOrEqual(res.body.rows.length);
    }
    const largest = (await get("/preview/list?view=largest_people")).body as PreviewListResponse;
    const counts = (largest.rows as Array<{ recordCount: number }>).map((r) => r.recordCount);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    const overlap = (await get("/preview/list?view=overlap")).body as PreviewListResponse;
    expect((overlap.rows as Array<{ sources: string[] }>).every((r) => r.sources.length > 1)).toBe(true);
    const kept = (await get("/preview/list?view=kept_apart&reason=different_first_names")).body as PreviewListResponse;
    expect(kept.rows.length).toBeGreaterThan(0);
    expect((kept.rows as Array<{ reason: string; blocked: boolean }>).every((r) => r.reason === "different_first_names" && r.blocked)).toBe(true);
    expect((await get("/preview/list?view=kept_apart&page=2")).body.rows).toEqual([]);
  });

  it("refuses unknown views, pages and reasons", async () => {
    const { get } = setup();
    for (const q of ["view=everyone", "view=overlap&page=0", "view=overlap&page=x", "view=kept_apart&reason=because"]) expect((await get(`/preview/list?${q}`)).status).toBe(400);
  });

  it("shows a person's source records side by side, with links made and refused", async () => {
    const { get } = setup();
    const largest = (await get("/preview/list?view=largest_people")).body.rows[0];
    const d = (await get(`/preview/person/${largest.personId}`)).body as PreviewPersonDetail;
    expect(d.records).toHaveLength(largest.recordCount);
    expect(d.records.every((r) => r.personId === largest.personId)).toBe(true);
    expect(d.links.some((l) => !l.blocked)).toBe(true);
    expect(d.households.length).toBeGreaterThan(0);
    // Lindqvist: a shared family phone, refused as one person.
    const lind = (await get("/preview/list?view=kept_apart")).body.rows.find((r: { a: { lastName: string } }) => r.a.lastName === "Lindqvist");
    const p = (await get(`/preview/person/${lind.a.personId}`)).body as PreviewPersonDetail;
    expect(p.links.some((l) => l.blocked && l.reason === "different_first_names")).toBe(true);
    expect((await get("/preview/person/p_0000000000000000")).status).toBe(404);
    expect((await get("/preview/person/' OR 1=1 --")).status).toBe(404);
  });

  it("shows a household's members, records and household links", async () => {
    const { get } = setup();
    const largest = (await get("/preview/list?view=largest_households")).body.rows[0];
    const d = (await get(`/preview/household/${largest.householdId}`)).body;
    expect(d.members).toHaveLength(largest.memberCount);
    expect(d.records.length).toBeGreaterThanOrEqual(largest.memberCount);
    expect((await get("/preview/household/h_0000000000000000")).status).toBe(404);
  });

  it("writes an access-log row for every admin view: who, what, how many rows, never contact details", async () => {
    const { get, admin } = setup();
    await get("/preview/summary");
    const list = (await get("/preview/list?view=overlap")).body;
    const person = list.rows[0].personId;
    await get(`/preview/person/${person}`);
    await get("/preview/person/p_0000000000000000");
    await get("/access");
    await get("/me");
    expect(admin.log.map((e) => [e.email, e.action, e.targetId])).toEqual([
      [ADMIN, "summary", null],
      [ADMIN, "overlap", null],
      [ADMIN, "person", person],
      [ADMIN, "person", "p_0000000000000000"],
      [ADMIN, "access_list", null],
    ]);
    expect(admin.log[1]!.rowCount).toBe(list.rows.length);
    expect(admin.log[3]!.rowCount).toBe(0);
    const logged = JSON.stringify(admin.log).toLowerCase();
    for (const secret of demoSecrets()) expect(logged).not.toContain(secret.toLowerCase());
  });

  it("sends nothing when the access log can't be written", async () => {
    const { get, admin } = setup();
    admin.logAccess = async () => {
      throw new Error("Access Denied: Table customers_admin.access_log");
    };
    const res = await get("/preview/list?view=overlap");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: expect.any(String) });
    expect(JSON.stringify(res.body)).not.toMatch(/Brightwater|example\.com/);
  });

  it("lets admins edit the access list, which takes effect at once", async () => {
    const { app, get, access, admin } = setup();
    const put = (body: unknown, email = ADMIN) => request(app).put("/customers-api/access").set("Authorization", `Bearer t:${email}`).send(body);
    expect((await get("/access")).body).toMatchObject({ admins: [ADMIN], allowedDomains: DOMAINS });
    expect((await put({ viewers: ["new@calleva.org"], sensitive: [], admins: [] })).status).toBe(400);
    expect((await put({ viewers: [], sensitive: [], admins: ["other@calleva.org"] })).status).toBe(400);
    expect((await put({ viewers: "x" })).status).toBe(400);
    expect((await put({ viewers: ["new@calleva.org"], sensitive: [], admins: [ADMIN] }, "viewer@calleva.org")).status).toBe(403);
    const ok = await put({ viewers: ["New@calleva.org"], sensitive: [], admins: [ADMIN, "second@calleva.org"] });
    expect(ok.status).toBe(200);
    expect(access.list.viewers).toEqual(["new@calleva.org"]);
    expect((await get("/me", "new@calleva.org")).body.level).toBe("viewer");
    expect((await get("/me", "viewer@calleva.org")).body.level).toBeNull();
    expect(admin.log.at(-1)).toMatchObject({ action: "access_update", rowCount: 3 });
  });

  it("logs errors scrubbed, never contact details", async () => {
    const { get, preview, lines } = setup();
    preview.person = async () => {
      throw new Error(`Query failed near ${JSON.stringify(DEMO_CONTACTS[0])} for Alexandra Brightwater <alex.brightwater@example.com>`);
    };
    const id = (await get("/preview/list?view=largest_people")).body.rows[0].personId;
    expect((await get(`/preview/person/${id}`)).status).toBe(500);
    const all = lines.join("\n").toLowerCase();
    expect(all).toMatch(/request failed/);
    for (const secret of demoSecrets()) expect(all).not.toContain(secret.toLowerCase());
  });
});

describe("search and the person and household pages (viewers)", () => {
  const recordPerson = (w: ReturnType<typeof demoWarehouse>, record: string) => w.previous.get(record)!.personId;

  it("is open to everyone on the list, and nobody else", async () => {
    const { search, get, warehouse } = setup();
    const id = recordPerson(warehouse, "campminder:cm-1001");
    for (const email of [VIEWER, "sensitive@calleva.org", ADMIN]) {
      expect((await search("Brightwater", email)).status).toBe(200);
      expect((await get(`/person/${id}`, email)).status).toBe(200);
    }
    expect((await search("Brightwater", "nobody@calleva.org")).status).toBe(403);
    expect((await get(`/person/${id}`, "nobody@calleva.org")).status).toBe(403);
    expect((await get(`/household/${warehouse.previous.get("campminder:cm-1001")!.householdIds[0]}`, "nobody@calleva.org")).status).toBe(403);
    // Viewers still can't open the admins' pages.
    expect((await get("/preview/summary", VIEWER)).status).toBe(403);
  });

  it("finds people by each kind of search, with their households", async () => {
    const { search } = setup();
    const names = (b: CrmSearchResponse) => b.people.map((p) => `${p.firstName} ${p.lastName}`).sort();
    const cases: Array<[string, string, string[]]> = [
      ["Alex.Brightwater+MHF@example.com", "email", ["Alexandra Brightwater"]],
      ["(202) 555-0102", "phone", ["Thomas Brightwater"]],
      ["20850", "zip", ["Ada Okonkwo-Reyes", "Ngozi Okonkwo", "Priya Okonkwo"]],
      ["400 Elm St, Apartment 5C", "address", ["Priya Okonkwo"]],
      ["Tom Brightwater", "name", ["Thomas Brightwater"]],
    ];
    for (const [q, kind, expected] of cases) {
      const res = await search(q);
      expect(res.status).toBe(200);
      expect(res.body.kind).toBe(kind);
      expect(names(res.body)).toEqual(expected);
      expect(res.body.total).toBe(expected.length);
    }
    expect(CRM_SEARCH_KINDS).toEqual(["email", "phone", "zip", "address", "name"]);
    const b = (await search("Brightwater")).body as CrmSearchResponse;
    expect(b.people.every((p) => p.households.length === 1 && p.households[0]!.label === "Brightwater household")).toBe(true);
    const juniper = b.people.find((p) => p.firstName === "Juniper")!;
    expect(juniper.households[0]!.role).toBe("camper");
  });

  it("refuses searches it can't read, and takes the text only in the body", async () => {
    const { app, search, admin } = setup();
    for (const q of ["", "a", "123", 7, null]) expect((await search(q)).status).toBe(400);
    expect((await request(app).get("/customers-api/search?q=Brightwater").set("Authorization", `Bearer t:${VIEWER}`)).status).toBe(404);
    expect(admin.log.filter((e) => e.action === "search")).toHaveLength(0);
  });

  it("shows a person's contacts, households and activity by season", async () => {
    const { get, warehouse } = setup();
    const alexandra = recordPerson(warehouse, "campminder:cm-1001");
    const d = (await get(`/person/${alexandra}`, VIEWER)).body as CrmPersonDetail;
    expect(d.person).toMatchObject({ firstName: "Alexandra", lastName: "Brightwater", kind: "guardian", birthYear: null });
    expect(d.person.emails).toContain("alex.brightwater@example.com");
    expect(d.person.sources).toEqual(["campminder", "fareharbor"]);
    expect(d.households).toEqual([expect.objectContaining({ label: "Brightwater household", role: "guardian", memberCount: 3 })]);
    expect(d.activity).toEqual([{ season: 2025, businessLine: "haunted_forest", campSessions: 0, bookings: 1, guests: 4 }]);
    expect((await get("/person/p_0000000000000000", VIEWER)).status).toBe(404);
    expect((await get("/person/' OR 1=1 --", VIEWER)).status).toBe(404);
  });

  it("shows campers by first and last name and birth year only", async () => {
    const { get, warehouse } = setup();
    const juniper = recordPerson(warehouse, "campminder:person:1003");
    const d = (await get(`/person/${juniper}`, VIEWER)).body as CrmPersonDetail;
    expect(d.person).toMatchObject({ kind: "camper", firstName: "Juniper", lastName: "Brightwater", birthYear: 2016, emails: [], phones: [], address: null, emailConsent: null });
    expect(d.activity.map((a) => [a.season, a.businessLine, a.campSessions])).toEqual([[2026, "camp", 2], [2026, "school_year", 1], [2025, "camp", 3]]);
  });

  it("shows a household's members by role and its activity, with first and latest season", async () => {
    const { get, warehouse } = setup();
    const id = warehouse.previous.get("campminder:person:1003")!.householdIds[0]!;
    const d = (await get(`/household/${id}`, VIEWER)).body as CrmHouseholdDetail;
    expect(d.household).toMatchObject({ label: "Brightwater household", firstSeason: 2025, latestSeason: 2026, memberCount: 3, camperCount: 1 });
    expect(d.household.address?.line1).toBe("12 Heron Lane");
    expect(d.members.map((m) => [m.role, m.firstName, m.lastName])).toEqual([["guardian", "Alexandra", "Brightwater"], ["guardian", "Thomas", "Brightwater"], ["camper", "Juniper", "Brightwater"]]);
    const camper = d.members.find((m) => m.role === "camper")!;
    expect(camper).toMatchObject({ emails: [], phones: [], birthYear: 2016 });
    expect(d.members.filter((m) => m.role !== "camper").every((m) => m.birthYear === null && m.emails.length > 0)).toBe(true);
    // Activity totals: the camp sessions and booking of its members.
    const total = (k: "campSessions" | "bookings" | "guests") => d.activity.reduce((a, r) => a + r[k], 0);
    expect([total("campSessions"), total("bookings"), total("guests")]).toEqual([6, 1, 4]);
    expect((await get("/household/h_0000000000000000", VIEWER)).status).toBe(404);
  });

  it("writes an access-log row for every search and page: the search's kind and count, never its text", async () => {
    const { get, search, admin, warehouse } = setup();
    const id = recordPerson(warehouse, "campminder:cm-1001");
    const hh = warehouse.previous.get("campminder:cm-1001")!.householdIds[0]!;
    await search("alex.brightwater@example.com");
    await search("Brightwater");
    await search("400 Elm Street");
    await get(`/person/${id}`, VIEWER);
    await get(`/household/${hh}`, VIEWER);
    expect(admin.log.map((e) => [e.email, e.action, e.targetId, e.rowCount])).toEqual([
      [VIEWER, "search", "email", 1],
      [VIEWER, "search", "name", 3],
      [VIEWER, "search", "address", 3],
      [VIEWER, "person_page", id, 1],
      [VIEWER, "household_page", hh, 3],
    ]);
    const logged = JSON.stringify(admin.log).toLowerCase();
    for (const secret of [...demoSecrets(), "400 elm", "12 heron"]) expect(logged).not.toContain(secret.toLowerCase());
  });

  it("sends nothing when the access log can't be written, and logs errors scrubbed", async () => {
    const { search, admin, lines, warehouse } = setup();
    admin.logAccess = async () => {
      throw new Error("Access Denied: Table customers_admin.access_log");
    };
    const res = await search("Brightwater");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/Brightwater|example\.com/);
    warehouse.crm.search = async () => {
      throw new Error("Query failed for alex.brightwater@example.com near 12 Heron Lane, Alexandra Brightwater");
    };
    expect((await search("alex.brightwater@example.com")).status).toBe(500);
    // Whole words: "Tom" is a demo first name, and inside "customers".
    const all = lines.join("\n").toLowerCase();
    expect(all).toMatch(/request failed/);
    const esc = (s: string) => s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const secret of demoSecrets()) expect(all).not.toMatch(new RegExp(`(^|[^a-z0-9])${esc(secret)}([^a-z0-9]|$)`));
  });
});

describe("customers-api self-check", () => {
  const deps = () => {
    const scratch = Object.assign(new MemoryAdminStore(), { dropped: false, async dropScratch() { this.dropped = true; } });
    return {
      preview: new MemoryPreviewStore(buildMatches(DEMO_CONTACTS, new Map())),
      crm: demoWarehouse().crm,
      admin: new MemoryAdminStore(),
      scratch,
      access: new MemoryAccessList({ viewers: [], sensitive: [], admins: [ADMIN] }),
    };
  };

  it("passes on working stores, writes and reads a scratch log row, drops it, and logs counts only", async () => {
    const d = deps();
    const lines: string[] = [];
    expect(await apiSelfCheck(d, makeLogger((l) => lines.push(l)))).toBe(true);
    expect(d.admin.tables).toBe(true);
    expect(d.scratch.log).toHaveLength(1);
    expect(d.scratch.dropped).toBe(true);
    const all = lines.join("\n").toLowerCase();
    expect(all).not.toContain(ADMIN);
    // Whole words: "Ada" is a demo first name, and inside "readable".
    const esc = (s: string) => s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const secret of demoSecrets()) expect(all).not.toMatch(new RegExp(`(^|[^a-z0-9])${esc(secret)}([^a-z0-9]|$)`));
  });

  it("fails when a query fails or a table is missing, and still drops the scratch table", async () => {
    const d = deps();
    d.preview.household = async () => {
      throw new Error("Unrecognized name: member_cnt");
    };
    expect(await apiSelfCheck(d, makeLogger(() => {}))).toBe(false);
    expect(d.scratch.dropped).toBe(true);
    const d2 = deps();
    expect(await apiSelfCheck({ ...d2, preview: Object.assign(d2.preview, { missingTables: async () => ["match_guards"] }) }, makeLogger(() => {}))).toBe(false);
  });
});
