import { DEFAULT_CRM_HUBSPOT_SETTINGS, parseCrmHubspotSettings, type CrmHubspotSettings } from "@dash/shared";
import { describe, expect, it } from "vitest";
import { ingest, selfCheck } from "../job.js";
import { makeLogger } from "../log.js";
import { emailRemovalHash } from "../removal.js";
import { MemorySecrets } from "../secrets.js";
import { MemoryContactStore } from "../store.js";
import { birthYearOf, hsDate, HubspotContacts, marketingConsent, MemoryHubspotStore, shapeContacts } from "./hubspot.js";

const KEY = "k".repeat(64);
const SECRETS = { "hubspot-customers-key": "hs-test-key", "pseudonymization-key": KEY };

const CHILD = "USER_DEFINED:11";
const PARENT = "USER_DEFINED:12";
const EMERGENCY = "USER_DEFINED:13";
const SIGNER = "USER_DEFINED:21";
const SETTINGS: CrmHubspotSettings = {
  ...DEFAULT_CRM_HUBSPOT_SETTINGS,
  contactTypeProperty: "contact_type",
  participantTypes: ["Waiver Submission"],
  schoolTypes: ["School Staff"],
  childLabels: [CHILD],
  parentLabels: [PARENT],
  excludedLabels: [EMERGENCY],
  signerOnlyLabels: [SIGNER],
  marketingProperty: "marketing_ok",
  marketingYes: ["Yes"],
  marketingNo: ["No"],
  birthDateProperty: "date_of_birth",
};

/** Made-up HubSpot contacts (example.com emails, 555 numbers). Every property a real contact might carry, to check only the allow-list is kept. */
const contact = (id: string, p: Record<string, string>) => ({ id, properties: { allergies: "peanuts", notes: "call grandma", hs_emergency_phone: "202-555-0177", ...p } });
const CONTACTS = [
  // A waiver child, signed for by a parent who opted out of marketing.
  contact("101", { firstname: "Wren", lastname: "Halloway", email: "wren.parent@example.com", contact_type: "Waiver Submission", date_of_birth: "2015-04-02", createdate: "2026-05-01T14:00:00.000Z" }),
  contact("102", { firstname: "Morgan", lastname: "Halloway", email: "wren.parent@example.com", marketing_ok: "No", contact_type: "Waiver Submission", createdate: "2026-05-01T14:00:00.000Z" }),
  // Morgan's emergency contact: left out.
  contact("103", { firstname: "Pat", lastname: "Ocampo", phone: "202-555-0176" }),
  // A teacher: school program contact, with phone, address and job title.
  contact("104", { firstname: "Dana", lastname: "Whitlock", email: "dwhitlock@example-school.org", phone: "202-555-0190", address: "1 School House Road", city: "Poolesville", state: "MD", zip: "20837", contact_type: "School Staff", jobtitle: "4th grade teacher", marketing_ok: "Yes" }),
  // An adult who took part, no birthday, marketing blank.
  contact("105", { firstname: "Ivo", lastname: "Brandt", email: "ivo.b@example.com", contact_type: "Waiver Submission" }),
  // Nothing to know them by.
  contact("106", {}),
];

/** A fake HubSpot API, answering the calls the reader makes. */
function fakeHubspot(contacts = CONTACTS) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if ((init?.headers as Record<string, string>)?.Authorization !== "Bearer hs-test-key") return new Response("{}", { status: 401 });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const p = url.pathname;
    if (p === "/crm/properties/2026-09/contacts")
      return json({ results: [
        { name: "firstname", label: "First name", type: "string" },
        { name: "contact_type", label: "Contact type", type: "enumeration", options: [{ value: "Waiver Submission", label: "Waiver Submission" }, { value: "School Staff", label: "School Staff" }] },
        { name: "marketing_ok", label: "Marketing OK?", type: "enumeration", options: [{ value: "Yes", label: "Yes" }, { value: "No", label: "No" }] },
        { name: "date_of_birth", label: "Date of birth", type: "date" },
        { name: "jobtitle", label: "Job title", type: "string" },
        { name: "secret_thing", label: "Hidden", type: "string", hidden: true },
      ] });
    if (p === "/crm/properties/2026-09/deals") return json({ results: [{ name: "start_datetime", label: "Start", type: "datetime" }, { name: "dealname", label: "Deal name", type: "string" }] });
    if (p === "/crm/associations/2026-09/contacts/contacts/labels")
      return json({ results: [{ category: "USER_DEFINED", typeId: 11, label: "Child" }, { category: "USER_DEFINED", typeId: 12, label: "Parent/Guardian" }, { category: "USER_DEFINED", typeId: 13, label: "Emergency contact" }, { category: "HUBSPOT_DEFINED", typeId: 449, label: null }] });
    if (p === "/crm/associations/2026-09/contacts/deals/labels") return json({ results: [{ category: "USER_DEFINED", typeId: 21, label: "Waiver Signer Only" }] });
    if (p === "/crm/objects/2026-09/0-1") {
      const after = Number(url.searchParams.get("after") ?? 0);
      const props = url.searchParams.get("properties")!.split(",");
      // HubSpot returns only what's asked for.
      const page = contacts.slice(after, after + 2).map((c) => ({ id: c.id, properties: Object.fromEntries(Object.entries(c.properties).filter(([k]) => props.includes(k))) }));
      return json({ results: page, ...(after + 2 < contacts.length ? { paging: { next: { after: String(after + 2) } } } : {}) });
    }
    const assoc = (map: Record<string, Array<{ toObjectId: number; associationTypes: Array<{ category: string; typeId: number; label: string | null }> }>>) =>
      json({ status: "COMPLETE", results: (body.inputs as Array<{ id: string }>).filter((i) => map[i.id]).map((i) => ({ from: { id: i.id }, to: map[i.id] })) });
    const t = (id: string) => ({ category: id.split(":")[0]!, typeId: Number(id.split(":")[1]), label: "x" });
    if (p === "/crm/associations/2026-09/contacts/contacts/batch/read")
      return assoc({
        // Read from the child: the label on 101→102 describes 101 ("Child").
        "101": [{ toObjectId: 102, associationTypes: [t(CHILD)] }],
        "102": [{ toObjectId: 101, associationTypes: [t(PARENT)] }, { toObjectId: 103, associationTypes: [t("HUBSPOT_DEFINED:449")] }],
        "103": [{ toObjectId: 102, associationTypes: [t(EMERGENCY)] }],
      });
    if (p === "/crm/associations/2026-09/contacts/companies/batch/read") return assoc({ "104": [{ toObjectId: 501, associationTypes: [t("HUBSPOT_DEFINED:1")] }], "101": [{ toObjectId: 501, associationTypes: [t("HUBSPOT_DEFINED:279")] }] });
    if (p === "/crm/associations/2026-09/contacts/deals/batch/read")
      return assoc({
        "101": [{ toObjectId: 701, associationTypes: [t("HUBSPOT_DEFINED:4")] }],
        "102": [{ toObjectId: 701, associationTypes: [t(SIGNER)] }],
        "104": [{ toObjectId: 702, associationTypes: [t("HUBSPOT_DEFINED:4")] }],
        "105": [{ toObjectId: 701, associationTypes: [t("HUBSPOT_DEFINED:4")] }, { toObjectId: 702, associationTypes: [t("HUBSPOT_DEFINED:4")] }],
      });
    if (p === "/crm/objects/2026-09/0-2/batch/read") return json({ results: (body.inputs as Array<{ id: string }>).map((i) => ({ id: i.id, properties: { name: "Example Elementary", phone: "202-555-0100" } })) });
    if (p === "/crm/objects/2026-09/0-3/batch/read")
      return json({ results: (body.inputs as Array<{ id: string }>).map((i) => ({ id: i.id, properties: { dealname: i.id === "701" ? "Farm Day May 2026" : "Stream Study", pipeline: "edu", start_datetime: i.id === "701" ? "2026-05-09T13:30:00.000Z" : "2026-06-01" } })) });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function reader(store: MemoryContactStore, hs: MemoryHubspotStore, api: ReturnType<typeof fakeHubspot>, lines: string[] = [], budgetMs?: number) {
  return new HubspotContacts({
    secrets: new MemorySecrets(SECRETS),
    store,
    hubspot: hs,
    log: makeLogger((l) => lines.push(l)),
    pseudonymizationKey: KEY,
    fetchImpl: api.fetchImpl,
    sleep: async () => {},
    now: () => new Date("2026-12-18T12:00:00Z"),
    budgetMs,
  });
}

describe("HubSpot settings", () => {
  it("fall back to the defaults when missing or invalid, field by field", () => {
    expect(parseCrmHubspotSettings(null)).toEqual(DEFAULT_CRM_HUBSPOT_SETTINGS);
    expect(parseCrmHubspotSettings("not json")).toEqual(DEFAULT_CRM_HUBSPOT_SETTINGS);
    expect(parseCrmHubspotSettings(JSON.stringify({ marketingNo: ["No"] })).marketingNo).toEqual(["No"]);
    expect(parseCrmHubspotSettings(JSON.stringify({ contactTypeProperty: "bad name; DROP" }))).toEqual(DEFAULT_CRM_HUBSPOT_SETTINGS);
  });

  it("read Marketing OK? as yes, no or unknown, ignoring case", () => {
    expect(marketingConsent("yes", SETTINGS)).toBe(true);
    expect(marketingConsent("No", SETTINGS)).toBe(false);
    expect(marketingConsent("Yes;No", SETTINGS)).toBe(false);
    expect(marketingConsent("", SETTINGS)).toBeNull();
    expect(marketingConsent("Maybe", SETTINGS)).toBeNull();
  });

  it("dates: Eastern program dates, birth years only", () => {
    expect(hsDate("2026-05-10T02:00:00.000Z")).toBe("2026-05-09");
    expect(hsDate("2026-06-01")).toBe("2026-06-01");
    expect(birthYearOf("2015-04-02", new Date("2026-12-18"))).toBe(2015);
    expect(birthYearOf("1776-07-04", new Date("2026-12-18"))).toBeNull();
  });
});

describe("HubSpot contacts", () => {
  it("reads every contact and keeps only the allow-list, with kinds, parents, programs and companies", async () => {
    const store = new MemoryContactStore();
    const hs = new MemoryHubspotStore();
    hs.settings = JSON.stringify(SETTINGS);
    const lines: string[] = [];
    const api = fakeHubspot();
    const res = await reader(store, hs, api, lines).run();
    expect(res.status).toBe("ok");
    const rows = await store.all("hubspot");
    const byId = new Map(rows.map((r) => [r.sourceId, r]));
    expect([...byId.keys()].sort()).toEqual(["101", "102", "104", "105"]);
    expect(byId.get("101")).toEqual({
      source: "hubspot", sourceId: "101", kind: "participant", firstName: "Wren", lastName: "Halloway", emails: ["wren.parent@example.com"], phones: [], address: null,
      emailConsent: null, birthYear: 2015, addedAt: "2026-05-01T14:00:00.000Z", jobTitle: null,
    });
    expect(byId.get("102")).toMatchObject({ kind: "guardian", emailConsent: false });
    expect(byId.get("104")).toMatchObject({ kind: "org_contact", jobTitle: "4th grade teacher", emailConsent: true, phones: ["202-555-0190"], address: { line1: "1 School House Road", line2: null, city: "Poolesville", state: "MD", zip: "20837" } });
    expect(byId.get("105")).toMatchObject({ kind: "participant", birthYear: null, emailConsent: null });
    // Nothing outside the allow-list reaches the store.
    const stored = JSON.stringify([rows, hs.links, hs.companies, hs.programs, hs.catalog]);
    expect(stored).not.toMatch(/peanuts|grandma|0177|0176|Ocampo|0100/);
    // Links: the parent pair both ways, companies, programs and who signed only.
    const rel = hs.links.map((l) => `${l.contactId}-${l.relation}-${l.toId}`).sort();
    expect(rel).toEqual(["101-child_of-102", "101-company-501", "101-program-701", "102-parent_of-101", "102-signer_only-701", "104-company-501", "104-program-702", "105-program-701", "105-program-702"]);
    expect(hs.companies).toEqual([{ companyId: "501", name: "Example Elementary" }]);
    expect(hs.programs).toEqual([
      { dealId: "701", name: "Farm Day May 2026", date: "2026-05-09", pipeline: "edu" },
      { dealId: "702", name: "Stream Study", date: "2026-06-01", pipeline: "edu" },
    ]);
    // Settings' lists: hidden properties and unlabelled types left out; only date deal properties.
    const kinds = (k: string) => hs.catalog.filter((c) => c.kind === k).map((c) => c.name);
    expect(kinds("contact_property")).toEqual(["contact_type", "date_of_birth", "firstname", "jobtitle", "marketing_ok"]);
    expect(kinds("deal_property")).toEqual(["start_datetime"]);
    expect(kinds("contact_label")).toEqual([CHILD, PARENT, EMERGENCY]);
    expect(kinds("deal_label")).toEqual([SIGNER]);
    const count = (n: string) => hs.catalog.find((c) => c.kind === "count" && c.name === n)?.n;
    expect([count("contacts"), count("kept"), count("participant"), count("guardian"), count("org_contact"), count("excluded")]).toEqual([6, 4, 2, 1, 1, 1]);
    expect([count("marketing_yes"), count("marketing_no"), count("marketing_unknown"), count("signer_only"), count("parent_links")]).toEqual([1, 1, 2, 1, 1]);
    const types = Object.fromEntries(hs.catalog.filter((c) => c.kind === "type_count").map((c) => [c.name, c.n]));
    expect(types).toEqual({ "Waiver Submission": 3, "School Staff": 1, "(blank)": 2 });
    // Logs carry counts only.
    const log = lines.join("\n");
    expect(log).not.toMatch(/Halloway|Whitlock|example|555|Farm Day|Elementary|teacher/);
  });

  it("asks HubSpot only for allow-listed properties and the settings' own", async () => {
    const asked: string[] = [];
    const api = fakeHubspot();
    const inner = api.fetchImpl;
    api.fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/0-1")) asked.push(...u.searchParams.get("properties")!.split(","));
      if (u.pathname.endsWith("/batch/read") && init?.body) asked.push(...((JSON.parse(String(init.body)).properties as string[] | undefined) ?? []));
      return inner(input, init);
    }) as typeof fetch;
    const hs = new MemoryHubspotStore();
    hs.settings = JSON.stringify(SETTINGS);
    await reader(new MemoryContactStore(), hs, api).run();
    expect([...new Set(asked)].sort()).toEqual(
      ["address", "city", "contact_type", "createdate", "date_of_birth", "dealname", "email", "firstname", "jobtitle", "lastname", "marketing_ok", "mobilephone", "name", "phone", "pipeline", "start_datetime", "state", "zip"].sort(),
    );
  });

  it("picks up a changed Marketing OK? and deleted contacts on the next run", async () => {
    const store = new MemoryContactStore();
    const hs = new MemoryHubspotStore();
    hs.settings = JSON.stringify(SETTINGS);
    await reader(store, hs, fakeHubspot()).run();
    const changed = CONTACTS.filter((c) => c.id !== "105").map((c) => (c.id === "102" ? contact("102", { ...c.properties, marketing_ok: "Yes" }) : c));
    await reader(store, hs, fakeHubspot(changed)).run();
    const rows = await store.all("hubspot");
    expect(rows.find((r) => r.sourceId === "102")!.emailConsent).toBe(true);
    expect(rows.some((r) => r.sourceId === "105")).toBe(false);
    expect(hs.links.some((l) => l.contactId === "105")).toBe(false);
  });

  it("label direction: 'to' reads the same links the other way round", () => {
    const s = { ...SETTINGS, labelDescribes: "to" as const };
    const out = shapeContacts(
      [contact("1", { firstname: "A", lastname: "X" }), contact("2", { firstname: "B", lastname: "X" })],
      { contacts: [{ from: "1", to: "2", labelIds: [PARENT] }], companies: [], deals: [] },
      s,
      new Date(),
    );
    // The label describes contact 2: it's the parent.
    expect(out.records.find((r) => r.sourceId === "2")!.kind).toBe("guardian");
    expect(out.records.find((r) => r.sourceId === "1")!.kind).toBe("participant");
  });

  it("companies make school contacts only when switched on, and never a participant or parent", () => {
    const cs = [contact("1", { firstname: "A", lastname: "X", contact_type: "Waiver Submission" }), contact("2", { firstname: "B", lastname: "Y" })];
    const assoc = { contacts: [], companies: [{ from: "1", to: "9", labelIds: [] }, { from: "2", to: "9", labelIds: [] }], deals: [] };
    expect(shapeContacts(cs, assoc, SETTINGS, new Date()).records.map((r) => r.kind)).toEqual(["participant", "customer"]);
    expect(shapeContacts(cs, assoc, { ...SETTINGS, companyMeansSchool: true }, new Date()).records.map((r) => r.kind)).toEqual(["participant", "org_contact"]);
  });

  it("drops removed people and their links before writing", async () => {
    const store = new MemoryContactStore();
    store.removals = [emailRemovalHash("ivo.b@example.com", KEY)!];
    const hs = new MemoryHubspotStore();
    hs.settings = JSON.stringify(SETTINGS);
    const res = await reader(store, hs, fakeHubspot()).run();
    expect(res.counts.removed).toBe(1);
    expect((await store.all("hubspot")).some((r) => r.sourceId === "105")).toBe(false);
    expect(hs.links.some((l) => l.contactId === "105")).toBe(false);
  });

  it("writes nothing but the lists when it runs out of time", async () => {
    const store = new MemoryContactStore();
    const hs = new MemoryHubspotStore();
    await store.upsert("hubspot", [{ source: "hubspot", sourceId: "9", kind: "customer", firstName: "Old", lastName: "Copy", emails: [], phones: [], address: null }]);
    const slow = fakeHubspot();
    const inner = slow.fetchImpl;
    let n = 0;
    slow.fetchImpl = (async (i: string | URL, init?: RequestInit) => {
      // Time passes with each call after the lists.
      if (++n > 4) await new Promise((r) => setTimeout(r, 30));
      return inner(i, init);
    }) as typeof fetch;
    const res = await reader(store, hs, slow, [], 50).run();
    expect(res.status).toBe("partial");
    expect((await store.all("hubspot")).map((r) => r.sourceId)).toEqual(["9"]);
    expect(hs.catalog.some((c) => c.kind === "contact_property")).toBe(true);
  });

  it("isn't connected without the key, and a run without it still succeeds", async () => {
    const store = new MemoryContactStore();
    const hs = new MemoryHubspotStore();
    const lines: string[] = [];
    const ok = await ingest(new MemorySecrets({ "pseudonymization-key": KEY }), store, makeLogger((l) => lines.push(l)), { hubspot: hs, hubspotFetch: fakeHubspot().fetchImpl });
    expect(ok).toBe(true);
    expect(lines.some((l) => l.includes("hubspot contacts not connected"))).toBe(true);
  });

  it("runs in the hourly ingest after Campminder", async () => {
    const store = new MemoryContactStore();
    const hs = new MemoryHubspotStore();
    hs.settings = JSON.stringify(SETTINGS);
    const ok = await ingest(new MemorySecrets(SECRETS), store, makeLogger(() => {}), { hubspot: hs, hubspotFetch: fakeHubspot().fetchImpl });
    expect(ok).toBe(true);
    expect((await store.all("hubspot")).length).toBe(4);
  });

  it("self-check: companion tables, settings and lists", async () => {
    const store = new MemoryContactStore();
    const scratch = Object.assign(new MemoryHubspotStore(), {
      countRows: async function (this: MemoryHubspotStore, t: string) {
        return ({ hubspot_links: this.links, hubspot_companies: this.companies, hubspot_programs: this.programs, hubspot_catalog: this.catalog } as Record<string, unknown[]>)[t]!.length;
      },
      dropScratch: async () => {},
    });
    const lines: string[] = [];
    const ok = await selfCheck(store, makeLogger((l) => lines.push(l)), undefined, { scratch, settingsJson: async () => null, secrets: new MemorySecrets(SECRETS), fetchImpl: fakeHubspot().fetchImpl });
    expect(ok).toBe(true);
    const lists = JSON.parse(lines.find((l) => l.includes('"hubspot lists"'))!);
    expect(lists).toMatchObject({ contactProperties: 5, dealProperties: 1, contactLabels: 3, dealLabels: 1 });
  });
});

describe("raw_contacts rows (BigQuery)", () => {
  it("read added_at as BigQuery returns it, and leave other sources' records as they were", async () => {
    const { fromRow } = await import("../bigqueryStore.js");
    const hs = fromRow("hubspot", { source_id: "101", kind: "participant", first_name: "Wren", emails: [], phones: [], added_at: { value: "2026-05-01T14:00:00.000Z" }, job_title: null });
    expect(hs.addedAt).toBe("2026-05-01T14:00:00.000Z");
    expect("jobTitle" in hs).toBe(false);
    const cm = fromRow("campminder", { source_id: "cm-1", kind: "guardian", emails: [], phones: [], added_at: null, job_title: null });
    expect("addedAt" in cm || "jobTitle" in cm).toBe(false);
  });
});
