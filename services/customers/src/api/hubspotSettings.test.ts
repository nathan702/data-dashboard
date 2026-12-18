import request from "supertest";
import { DEFAULT_CRM_HUBSPOT_SETTINGS, type CrmHubspotSettingsResponse } from "@dash/shared";
import { describe, expect, it } from "vitest";
import { DEMO_CONTACTS } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildMatches } from "../match/build.js";
import { MemoryAccessList, type VerifiedToken } from "./access.js";
import { createCustomersApi } from "./app.js";
import { hubspotCatalogFrom, MemoryAdminStore, MemoryCrmStore, MemoryPreviewStore, type HubspotCatalogRow } from "./store.js";

const ADMIN = "admin@calleva.org";
const SENSITIVE = "sensitive@calleva.org";
const google = (email: string): VerifiedToken => ({ email, email_verified: true, firebase: { sign_in_provider: "google.com" } });

const row = (kind: string, name: string, label: string | null, extra: Partial<HubspotCatalogRow> = {}): HubspotCatalogRow => ({
  kind, name, label, fieldType: null, choiceValues: [], choiceLabels: [], n: null, readAt: "2026-12-18T12:00:00Z", ...extra,
});
const CATALOG: HubspotCatalogRow[] = [
  row("contact_property", "contact_type", "Contact type", { fieldType: "enumeration", choiceValues: ["Waiver Submission", "School Staff"], choiceLabels: ["Waiver Submission", "School Staff"] }),
  row("contact_property", "marketing_ok", "Marketing OK?", { fieldType: "enumeration", choiceValues: ["Yes", "No"], choiceLabels: ["Yes", "No"] }),
  row("deal_property", "start_datetime", "Start", { fieldType: "datetime" }),
  row("contact_label", "USER_DEFINED:11", "Child"),
  row("contact_label", "USER_DEFINED:12", "Parent/Guardian"),
  row("deal_label", "USER_DEFINED:21", "Waiver Signer Only"),
  row("count", "contacts", null, { n: 12 }),
  row("type_count", "Waiver Submission", null, { n: 9 }),
  row("type_count", "(blank)", null, { n: 3 }),
];

function setup() {
  const lines: string[] = [];
  const admin = new MemoryAdminStore();
  const build = buildMatches(DEMO_CONTACTS, new Map());
  const preview = new MemoryPreviewStore(build);
  preview.hubspotCatalogRows = CATALOG;
  const app = createCustomersApi({
    auth: {
      allowedDomains: ["calleva.org"],
      async verifyIdToken(t) {
        return google(t.slice(2));
      },
    },
    allowedDomains: ["calleva.org"],
    access: new MemoryAccessList({ viewers: ["viewer@calleva.org"], sensitive: [SENSITIVE], admins: [ADMIN] }),
    preview,
    crm: new MemoryCrmStore(build, null, null),
    admin,
    log: makeLogger((l) => lines.push(l)),
    hashKey: async () => "k".repeat(40),
  });
  const get = (email = ADMIN) => request(app).get("/customers-api/settings/hubspot").set("Authorization", `Bearer t:${email}`);
  const put = (settings: unknown, email = ADMIN) => request(app).put("/customers-api/settings/hubspot").set("Authorization", `Bearer t:${email}`).send({ settings });
  return { admin, get, put, lines };
}

const GOOD = {
  ...DEFAULT_CRM_HUBSPOT_SETTINGS,
  contactTypeProperty: "contact_type",
  participantTypes: ["Waiver Submission", "Waiver Submission"],
  childLabels: ["USER_DEFINED:11"],
  parentLabels: ["USER_DEFINED:12"],
  signerOnlyLabels: ["USER_DEFINED:21"],
  marketingProperty: "marketing_ok",
  marketingYes: ["Yes"],
  marketingNo: ["No"],
};

describe("Settings → HubSpot", () => {
  it("shows HubSpot's lists and the defaults to admins, and logs the opening", async () => {
    const t = setup();
    const res = await t.get();
    expect(res.status).toBe(200);
    const body = res.body as CrmHubspotSettingsResponse;
    expect(body.settings).toEqual(DEFAULT_CRM_HUBSPOT_SETTINGS);
    expect(body.catalog.readAt).toBe("2026-12-18T12:00:00Z");
    expect(body.catalog.contactProperties.map((p) => p.label)).toEqual(["Contact type", "Marketing OK?"]);
    expect(body.catalog.contactProperties[1]!.options).toEqual([{ value: "Yes", label: "Yes" }, { value: "No", label: "No" }]);
    expect(body.catalog.contactLabels).toEqual([{ id: "USER_DEFINED:11", label: "Child" }, { id: "USER_DEFINED:12", label: "Parent/Guardian" }]);
    expect(body.catalog.dealLabels).toEqual([{ id: "USER_DEFINED:21", label: "Waiver Signer Only" }]);
    expect(body.catalog.counts).toEqual([{ name: "contacts", n: 12 }]);
    expect(body.catalog.typeCounts).toEqual([{ value: "Waiver Submission", n: 9 }, { value: "(blank)", n: 3 }]);
    expect(t.admin.log.map((l) => l.action)).toEqual(["hubspot_settings"]);
  });

  it("is for admins only", async () => {
    const t = setup();
    expect((await t.get(SENSITIVE)).status).toBe(403);
    expect((await t.get("viewer@calleva.org")).status).toBe(403);
    expect((await t.put(GOOD, SENSITIVE)).status).toBe(403);
  });

  it("saves valid settings (duplicates removed), logged, and reads them back", async () => {
    const t = setup();
    const res = await t.put(GOOD);
    expect(res.status).toBe(200);
    expect(res.body.settings.participantTypes).toEqual(["Waiver Submission"]);
    expect((await t.get()).body.settings).toEqual({ ...GOOD, participantTypes: ["Waiver Submission"] });
    expect(t.admin.log.map((l) => l.action)).toContain("hubspot_settings_update");
  });

  it("refuses settings it can't use", async () => {
    const t = setup();
    for (const bad of [
      { ...GOOD, contactTypeProperty: "x; DROP TABLE" },
      { ...GOOD, childLabels: ["Child"] },
      { ...GOOD, labelDescribes: "sideways" },
      { ...GOOD, marketingYes: ["Yes"], marketingNo: ["yes"] },
      { ...GOOD, parentLabels: ["USER_DEFINED:11"] },
      { ...GOOD, companyMeansSchool: "yes" },
      null,
    ]) expect((await t.put(bad)).status).toBe(400);
    expect((await t.get()).body.settings).toEqual(DEFAULT_CRM_HUBSPOT_SETTINGS);
  });

  it("an empty catalog before HubSpot was read", () => {
    expect(hubspotCatalogFrom([])).toEqual({ readAt: null, contactProperties: [], dealProperties: [], contactLabels: [], dealLabels: [], counts: [], typeCounts: [] });
  });
});
