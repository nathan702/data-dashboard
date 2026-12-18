import request from "supertest";
import type { CrmHubspotPreviewResponse, CrmPersonDetail } from "@dash/shared";
import { describe, expect, it } from "vitest";
import { DEMO_CONTACTS, DEMO_HUBSPOT, demoSecrets } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildMatches } from "../match/build.js";
import { hubspotPersonItems, previewHubspot } from "../match/hubspot.js";
import { MemoryAccessList, type VerifiedToken } from "./access.js";
import { createCustomersApi } from "./app.js";
import { MemoryAdminStore, MemoryCrmStore, MemoryPreviewStore } from "./store.js";

/** PR 10b: Match preview → HubSpot, the switch, and the person page's HubSpot section. */
const ADMIN = "admin@calleva.org";
const VIEWER = "viewer@calleva.org";
const google = (email: string): VerifiedToken => ({ email, email_verified: true, firebase: { sign_in_provider: "google.com" } });

function setup() {
  const lines: string[] = [];
  const admin = new MemoryAdminStore();
  const others = DEMO_CONTACTS.filter((r) => r.source !== "hubspot");
  const base = buildMatches(others, new Map());
  const trial = buildMatches([...DEMO_CONTACTS, ...DEMO_HUBSPOT.records], new Map(), undefined, DEMO_HUBSPOT.familyLinks);
  const preview = new MemoryPreviewStore(base, "2026-12-18T15:25:00Z");
  preview.hubspotPreviewData = previewHubspot(base, trial);
  preview.hubspotPreviewData.stats.push({ metric: "state", dimension: "off", value: 1 });
  // The person pages as they'd be with HubSpot on.
  const previous = new Map(trial.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  const facts = [...DEMO_CONTACTS, ...DEMO_HUBSPOT.records].filter((r) => r.source === "hubspot").map((r) => ({ contactId: r.sourceId, kind: r.kind, addedAt: r.addedAt ?? null, jobTitle: r.jobTitle ?? null }));
  const items = hubspotPersonItems(previous, { facts, links: DEMO_HUBSPOT.links, companies: DEMO_HUBSPOT.companies, programs: DEMO_HUBSPOT.programs });
  const app = createCustomersApi({
    auth: {
      allowedDomains: ["calleva.org"],
      async verifyIdToken(t) {
        return google(t.slice(2));
      },
    },
    allowedDomains: ["calleva.org"],
    access: new MemoryAccessList({ viewers: [VIEWER], sensitive: [], admins: [ADMIN] }),
    preview,
    crm: new MemoryCrmStore(trial, null, null, undefined, undefined, null, items),
    admin,
    log: makeLogger((l) => lines.push(l)),
    hashKey: async () => "k".repeat(40),
  });
  const as = (email: string) => `Bearer t:${email}`;
  const get = (query: string, email = ADMIN) => request(app).get(`/customers-api/preview/hubspot${query}`).set("Authorization", as(email));
  const turn = (body: unknown, email = ADMIN) => request(app).put("/customers-api/preview/hubspot/switch").set("Authorization", as(email)).send(body);
  const person = (id: string) => request(app).get(`/customers-api/person/${id}`).set("Authorization", as(VIEWER));
  return { admin, get, turn, person, lines, trial };
}

describe("Match preview → HubSpot", () => {
  it("shows admins the counts and each list, paged, and logs the opening", async () => {
    const t = setup();
    const res = await t.get("?view=new_household");
    expect(res.status).toBe(200);
    const body = res.body as CrmHubspotPreviewResponse;
    expect(body.builtWith).toBe("off");
    expect(body.builtAt).toBe("2026-12-18T15:25:00Z");
    expect(body.switch.on).toBe(false);
    expect(body.stats.some((s) => s.metric === "people" && s.dimension === "join_existing" && s.value > 0)).toBe(true);
    expect(body.stats.some((s) => s.metric === "state")).toBe(false);
    expect(body.items.some((i) => i.hubspotIds.includes("hs-6101"))).toBe(true);
    expect(body.total).toBe(body.items.length);
    const guarded = (await t.get("?view=guarded_parent")).body as CrmHubspotPreviewResponse;
    expect(guarded.items).toEqual([expect.objectContaining({ hubspotIds: ["hs-6300"], n: 11 })]);
    const camper = (await t.get("?view=joins_person")).body as CrmHubspotPreviewResponse;
    expect(camper.items.some((i) => i.rule === "child_camper" && i.hubspotIds.includes("hs-6002") && i.personName === "Juniper Brightwater")).toBe(true);
    expect(t.admin.log.filter((e) => e.action === "hubspot_preview").map((e) => e.targetId)).toEqual(["new_household", "guarded_parent", "joins_person"]);
  });

  it("is for admins only, and refuses unknown lists and pages", async () => {
    const t = setup();
    expect((await t.get("", VIEWER)).status).toBe(403);
    expect((await t.turn({ on: true }, VIEWER)).status).toBe(403);
    expect((await t.get("?view=everyone")).status).toBe(400);
    expect((await t.get("?view=new_person&page=0")).status).toBe(400);
    expect((await t.get("")).body.view).toBe("joins_person");
  });

  it("turns HubSpot on and off, saying who and when, and logs each change", async () => {
    const t = setup();
    expect((await t.turn({ on: "yes" })).status).toBe(400);
    const on = await t.turn({ on: true });
    expect(on.status).toBe(200);
    expect(on.body).toEqual(expect.objectContaining({ on: true, setBy: ADMIN }));
    expect(((await t.get("")).body as CrmHubspotPreviewResponse).switch.on).toBe(true);
    expect((await t.turn({ on: false })).body.on).toBe(false);
    expect(t.admin.log.filter((e) => e.action === "hubspot_switch").map((e) => e.targetId)).toEqual(["on", "off"]);
  });

  it("never logs a name, email, program or school", async () => {
    const t = setup();
    for (const view of ["joins_person", "new_household", "backwards_link"]) await t.get(`?view=${view}`);
    const all = t.lines.join("\n");
    for (const secret of demoSecrets()) expect(all).not.toContain(secret);
  });
});

describe("the person page's HubSpot section", () => {
  it("shows programs, schools, the waiver date and job title, programs newest first", async () => {
    const t = setup();
    const id = (k: string) => t.trial.sourceRecords.find((r) => `${r.source}:${r.sourceId}` === k)!.personId;
    const juniper = (await t.person(id("campminder:person:1003"))).body as CrmPersonDetail;
    expect(juniper.hubspot).toEqual([
      { kind: "program", name: "Spring Pond Study", date: "2026-05-16" },
      { kind: "waiver", name: null, date: "2026-05-02" },
    ]);
    const teacher = (await t.person(id("hubspot:hs-6401"))).body as CrmPersonDetail;
    expect(teacher.hubspot.map((i) => i.kind)).toEqual(["program", "company", "job_title"]);
    const rosa = (await t.person(id("hubspot:hs-6101"))).body as CrmPersonDetail;
    expect(rosa.hubspot).toEqual([{ kind: "signer_only", name: "Summer Bird Walk", date: "2026-06-20" }]);
    expect(rosa.person.emailConsent).toBe(false); // Marketing OK? No
    const nobody = (await t.person(id("campminder:cm-1102"))).body as CrmPersonDetail;
    expect(nobody.hubspot).toEqual([]);
  });
});
