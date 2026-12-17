import request from "supertest";
import { describe, expect, it } from "vitest";
import { PREVIEW_VIEWS, type PreviewListResponse, type PreviewPersonDetail } from "@dash/shared";
import { DEMO_CONTACTS, demoSecrets } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildMatches } from "../match/build.js";
import { accessLevel, cleanAccessList, decideSignIn, MemoryAccessList, type VerifiedToken } from "./access.js";
import { createCustomersApi } from "./app.js";
import { apiSelfCheck } from "./selfCheck.js";
import { MemoryAdminStore, MemoryPreviewStore } from "./store.js";

const DOMAINS = ["calleva.org"];
const ADMIN = "admin@calleva.org";
const google = (email: string): VerifiedToken => ({ email, email_verified: true, firebase: { sign_in_provider: "google.com" } });

function setup(list = { viewers: ["viewer@calleva.org"], sensitive: ["sensitive@calleva.org"], admins: [ADMIN] }) {
  const lines: string[] = [];
  const access = new MemoryAccessList(list);
  const admin = new MemoryAdminStore();
  const preview = new MemoryPreviewStore(buildMatches(DEMO_CONTACTS, new Map()));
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
    admin,
    log: makeLogger((l) => lines.push(l)),
  });
  const get = (path: string, email = ADMIN) => request(app).get(`/customers-api${path}`).set("Authorization", `Bearer t:${email}`);
  return { app, access, admin, preview, lines, get };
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

describe("customers-api self-check", () => {
  const deps = () => {
    const scratch = Object.assign(new MemoryAdminStore(), { dropped: false, async dropScratch() { this.dropped = true; } });
    return {
      preview: new MemoryPreviewStore(buildMatches(DEMO_CONTACTS, new Map())),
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
