import request from "supertest";
import { describe, expect, it } from "vitest";
import { NEVER_FILTER_OR_EXPORT, NOTE_MAX_LENGTH, type CrmHouseholdDetail, type CrmNotesResponse, type CrmRemoveResponse } from "@dash/shared";
import { DEMO_CONTACTS, demoSecrets } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildActivity } from "../match/activity.js";
import { buildAid } from "../match/aid.js";
import { buildMatches, type PreviousIds } from "../match/build.js";
import { runBuild } from "../match/run.js";
import { demoMarts, MemoryBuildStore } from "../match/store.js";
import { RemovalFilter } from "../removal.js";
import { MemoryAccessList, type VerifiedToken } from "./access.js";
import { createCustomersApi } from "./app.js";
import { MemoryAdminStore, MemoryCrmStore, MemoryPreviewStore } from "./store.js";

/**
 * PR 8: notes, financial aid, removal. Notes and aid need the sensitive level
 * (admins have it); viewers never receive them, from the API or the pages.
 */
const DOMAINS = ["calleva.org"];
const ADMIN = "admin@calleva.org";
const SENSITIVE = "sensitive@calleva.org";
const VIEWER = "viewer@calleva.org";
const KEY = "k".repeat(40);
const google = (email: string): VerifiedToken => ({ email, email_verified: true, firebase: { sign_in_provider: "google.com" } });
const AID_RULES = [{ kind: "category" as const, value: "Financial Aid" }];
/**
 * Whether `text` carries `word` as a whole word. A plain substring check fails
 * now and then: "Ada" (a made-up name) is spelled in hex letters and turns up
 * inside random ids such as a removal's r_… (about 1 run in 300).
 */
const hasWord = (text: string, word: string) =>
  new RegExp(`(^|[^a-z0-9])${word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(text.toLowerCase());
/** Words no log line may carry: a note's text. */
const NOTE_TEXT = "prefers pickup by grandmother wednesdays";

/** The demo build, with Ada Okonkwo-Reyes in both her parents' homes (as a camper with two homes is). */
function twoHomes() {
  const build = buildMatches(DEMO_CONTACTS, new Map());
  const ada = build.sourceRecords.find((r) => r.sourceId === "person:1103")!;
  const mateo = build.sourceRecords.find((r) => r.sourceId === "cm-1102")!;
  ada.householdIds = [...ada.householdIds, mateo.householdIds[0]!];
  build.members.push({ householdId: mateo.householdIds[0]!, personId: ada.personId, role: "camper" });
  return build;
}

function setup(build = twoHomes()) {
  const lines: string[] = [];
  const admin = new MemoryAdminStore();
  const previous = new Map(build.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  const marts = demoMarts(KEY);
  const crm = new MemoryCrmStore(build, buildActivity(previous, marts.camp, marts.bookings, KEY), buildAid(previous, marts.aidCredits, AID_RULES, KEY), admin.removedIds);
  const app = createCustomersApi({
    auth: {
      allowedDomains: DOMAINS,
      async verifyIdToken(t) {
        if (!t.startsWith("t:")) throw new Error("expired");
        return google(t.slice(2));
      },
    },
    allowedDomains: DOMAINS,
    access: new MemoryAccessList({ viewers: [VIEWER], sensitive: [SENSITIVE], admins: [ADMIN] }),
    preview: new MemoryPreviewStore(build),
    crm,
    admin,
    log: makeLogger((l) => lines.push(l)),
    hashKey: async () => KEY,
  });
  const auth = (r: request.Test, email: string) => r.set("Authorization", `Bearer t:${email}`);
  const api = {
    get: (path: string, email = ADMIN) => auth(request(app).get(`/customers-api${path}`), email),
    post: (path: string, body: unknown, email = ADMIN) => auth(request(app).post(`/customers-api${path}`), email).send(body as object),
    put: (path: string, body: unknown, email = ADMIN) => auth(request(app).put(`/customers-api${path}`), email).send(body as object),
    del: (path: string, email = ADMIN) => auth(request(app).delete(`/customers-api${path}`), email),
  };
  const person = (record: string) => previous.get(record)!.personId;
  const household = (record: string) => previous.get(record)!.householdIds[0]!;
  return { app, api, admin, crm, lines, previous, person, household, build };
}

describe("the privacy checks of these tests", () => {
  it("find a name as a word, not inside a random hex id", () => {
    expect(hasWord('{"removalId":"r_9adaf0c3e1b2d4a5","who":"Ada"}', "Ada")).toBe(true);
    expect(hasWord('{"removalId":"r_9adaf0c3e1b2d4a5"}', "Ada")).toBe(false);
    expect(hasWord("phone (202) 555-0101", "(202) 555-0101")).toBe(true);
    expect(hasWord("called 2025550101 today", "2025550101")).toBe(true);
  });
});

describe("who gets notes and financial aid", () => {
  it("only sensitive people and admins; viewers get 403, never the data", async () => {
    const { api, person, household } = setup();
    const p = person("campminder:cm-1001");
    const h = household("campminder:cm-1001");
    expect((await api.post(`/notes/person/${p}`, { body: "Met at the open day" })).status).toBe(201);
    for (const email of [SENSITIVE, ADMIN]) {
      expect((await api.get(`/notes/person/${p}`, email)).body.notes).toHaveLength(1);
      expect((await api.get(`/household/${h}/aid`, email)).status).toBe(200);
    }
    for (const email of [VIEWER, "nobody@calleva.org"]) {
      const notes = await api.get(`/notes/person/${p}`, email);
      expect(notes.status).toBe(403);
      expect(JSON.stringify(notes.body)).not.toMatch(/open day/);
      expect((await api.post(`/notes/person/${p}`, { body: "x" }, email)).status).toBe(403);
      expect((await api.get(`/household/${h}/aid`, email)).status).toBe(403);
    }
    // Sensitive people can't open the admins' pages.
    expect((await api.get("/settings/aid", SENSITIVE)).status).toBe(403);
    expect((await api.get("/removals", SENSITIVE)).status).toBe(403);
    expect((await api.post(`/person/${p}/remove`, { reason: "requested" }, SENSITIVE)).status).toBe(403);
  });

  it("leaves notes and aid out of the page replies themselves, for everyone", async () => {
    const { api, person, household } = setup();
    const p = person("campminder:cm-1001");
    const h = household("campminder:cm-1001");
    await api.post(`/notes/person/${p}`, { body: "Met at the open day" });
    await api.post(`/notes/household/${h}`, { body: "Met at the open day" });
    for (const email of [VIEWER, ADMIN]) {
      for (const path of [`/person/${p}`, `/household/${h}`]) {
        const text = JSON.stringify((await api.get(path, email)).body);
        expect(text).not.toMatch(/open day|"notes"|"aid"|amount/i);
      }
    }
  });
});

describe("notes", () => {
  it("adds, edits (keeping the earlier text) and deletes, newest first", async () => {
    const { api, person, admin } = setup();
    const p = person("campminder:cm-1001");
    const a = (await api.post(`/notes/person/${p}`, { body: "  First note  " })).body.noteId;
    const b = (await api.post(`/notes/person/${p}`, { body: "Second note" }, SENSITIVE)).body.noteId;
    expect(a).toMatch(/^n_[0-9a-f]{16}$/);
    let notes = ((await api.get(`/notes/person/${p}`)).body as CrmNotesResponse).notes;
    expect(notes.map((n) => [n.body, n.createdBy])).toEqual([["Second note", SENSITIVE], ["First note", ADMIN]]);
    expect((await api.put(`/notes/${a}`, { body: "First note, corrected" }, SENSITIVE)).status).toBe(200);
    expect((await api.put(`/notes/${a}`, { body: "First note, corrected again" })).status).toBe(200);
    notes = ((await api.get(`/notes/person/${p}`)).body as CrmNotesResponse).notes;
    const first = notes.find((n) => n.noteId === a)!;
    expect(first).toMatchObject({ body: "First note, corrected again", editedBy: ADMIN, createdBy: ADMIN });
    expect(first.versions.map((v) => [v.body, v.writtenBy])).toEqual([["First note, corrected", SENSITIVE], ["First note", ADMIN]]);
    expect((await api.del(`/notes/${b}`)).status).toBe(200);
    expect((await api.del(`/notes/${b}`)).status).toBe(404);
    expect(((await api.get(`/notes/person/${p}`)).body as CrmNotesResponse).notes.map((n) => n.noteId)).toEqual([a]);
    expect(admin.versions.every((v) => v.noteId === a)).toBe(true);
    // A deleted note's versions go with it.
    await api.del(`/notes/${a}`);
    expect(admin.versions).toHaveLength(0);
  });

  it("caps the text at 2,000 characters and refuses empty notes, unknown targets and ids", async () => {
    const { api, person, household } = setup();
    const p = person("campminder:cm-1001");
    expect((await api.post(`/notes/person/${p}`, { body: "x".repeat(NOTE_MAX_LENGTH) })).status).toBe(201);
    expect((await api.post(`/notes/person/${p}`, { body: "x".repeat(NOTE_MAX_LENGTH + 1) })).status).toBe(400);
    for (const body of ["", "   ", 7, null]) expect((await api.post(`/notes/person/${p}`, { body })).status).toBe(400);
    expect((await api.post("/notes/person/p_0000000000000000", { body: "x" })).status).toBe(404);
    expect((await api.post(`/notes/household/${p}`, { body: "x" })).status).toBe(404);
    expect((await api.post(`/notes/camper/${p}`, { body: "x" })).status).toBe(404);
    expect((await api.get(`/notes/household/${household("campminder:cm-1001")}`)).status).toBe(200);
    expect((await api.put("/notes/n_0000000000000000", { body: "x" })).status).toBe(404);
    expect((await api.put("/notes/' OR 1=1", { body: "x" })).status).toBe(400);
  });

  it("follows its person through their source records when a re-match changes the person's id", async () => {
    const s1 = setup();
    const before = s1.person("campminder:cm-1001");
    await s1.api.post(`/notes/person/${before}`, { body: "Prefers email" });
    // The next build has no memory of the old ids: Alexandra gets a new id.
    const rebuilt = buildMatches([...DEMO_CONTACTS].reverse(), new Map<string, PreviousIds>([["campminder:cm-1001", { personId: "p_aaaaaaaaaaaaaaaa", householdIds: [] }]]));
    const after = rebuilt.sourceRecords.find((r) => r.sourceId === "cm-1001")!.personId;
    expect(after).not.toBe(before);
    const crm = new MemoryCrmStore(rebuilt, null, null, s1.admin.removedIds);
    const records = (await crm.noteRecords("person", after))!;
    const notes = await s1.admin.listNotes({ kind: "person", id: after, records });
    expect(notes.map((n) => n.body)).toEqual(["Prefers email"]);
    // Another person's notes don't follow along.
    const tom = rebuilt.sourceRecords.find((r) => r.sourceId === "cm-1002")!.personId;
    expect(await s1.admin.listNotes({ kind: "person", id: tom, records: (await crm.noteRecords("person", tom))! })).toEqual([]);
  });

  it("keeps a household note off the other home of a camper with two", async () => {
    const { api, household, admin, crm } = setup();
    const home1 = household("campminder:cm-1101");
    const home2 = household("campminder:cm-1102");
    await api.post(`/notes/household/${home1}`, { body: "Gate code changes often" });
    expect((await api.get(`/notes/household/${home1}`)).body.notes).toHaveLength(1);
    expect((await api.get(`/notes/household/${home2}`)).body.notes).toHaveLength(0);
    expect(admin.notes[0]!.records.every((r) => !r.includes("person:1103"))).toBe(true);
    expect(await crm.noteRecords("household", home1)).not.toContain("campminder:person:1103");
  });

  it("writes notes_open (target and count) and note_add / note_edit / note_delete (the note id only)", async () => {
    const { api, person, admin } = setup();
    const p = person("campminder:cm-1001");
    const id = (await api.post(`/notes/person/${p}`, { body: NOTE_TEXT })).body.noteId;
    await api.get(`/notes/person/${p}`, SENSITIVE);
    await api.put(`/notes/${id}`, { body: `${NOTE_TEXT} and fridays` });
    await api.del(`/notes/${id}`);
    expect(admin.log.map((e) => [e.email, e.action, e.targetId, e.rowCount])).toEqual([
      [ADMIN, "note_add", id, 1],
      [SENSITIVE, "notes_open", p, 1],
      [ADMIN, "note_edit", id, 1],
      [ADMIN, "note_delete", id, 1],
    ]);
    expect(JSON.stringify(admin.log)).not.toMatch(/grandmother|fridays/);
  });

  it("never lets a note's text reach the logs, even when a write fails or the body isn't JSON", async () => {
    const { app, api, person, admin, lines } = setup();
    const p = person("campminder:cm-1001");
    admin.addNote = async (_t, _id, body) => {
      throw new Error(`insert failed: ${body}`);
    };
    expect((await api.post(`/notes/person/${p}`, { body: NOTE_TEXT })).status).toBe(500);
    admin.editNote = async (_id, body) => {
      throw new TypeError(`update failed near ${body}`);
    };
    expect((await api.put("/notes/n_0000000000000001", { body: NOTE_TEXT })).status).toBe(500);
    const raw = await request(app).post(`/customers-api/notes/person/${p}`).set("Authorization", `Bearer t:${ADMIN}`).set("Content-Type", "application/json").send(`{"body": "${NOTE_TEXT}`);
    expect(raw.status).toBe(400);
    const all = lines.join("\n").toLowerCase();
    expect(all).toMatch(/request failed/);
    for (const word of NOTE_TEXT.split(" ").filter((w) => w.length > 3)) expect(all).not.toContain(word);
    for (const secret of demoSecrets()) expect(hasWord(all, secret), secret).toBe(false);
  });

  it("counts notes and earlier versions that look like a card number or SSN", async () => {
    const { api, person, admin } = setup();
    const p = person("campminder:cm-1001");
    await api.post(`/notes/person/${p}`, { body: "Paid by card 4111 1111 1111 1111" });
    const id = (await api.post(`/notes/person/${p}`, { body: "SSN 123-45-6789 on file" })).body.noteId;
    await api.post(`/notes/person/${p}`, { body: "Called 202-555-0101 about week 3" });
    await api.put(`/notes/${id}`, { body: "Removed" });
    expect(await admin.countSensitiveNotes()).toBe(2);
  });
});

describe("financial aid", () => {
  const credit = (personId: string, season: number, category: string | null, item: string | null, cents: number) => ({ personHash: personId, season, category, item, lines: 1, cents });

  it("counts only the credits the ticked rules pick, linked to households through their campers", () => {
    const res = twoHomes();
    const previous = new Map(res.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
    const marts = demoMarts(KEY);
    const hh = (record: string) => previous.get(record)!.householdIds;
    const juniper = hh("campminder:person:1003")[0]!;
    const [ada1, ada2] = hh("campminder:person:1103");
    const byCategory = buildAid(previous, marts.aidCredits, AID_RULES, KEY);
    // Juniper's 2025 scholarship: 400, not the reversed 150 nor its reversal.
    expect(byCategory.households).toEqual([{ householdId: juniper, season: 2025, lines: 1, cents: 40000 }]);
    expect(byCategory.totals).toMatchObject({ matchedLines: 2, linkedLines: 1, unlinkedLines: 1 });
    // Ticking a line item instead: Ada's campership, in both her homes.
    const byItem = buildAid(previous, marts.aidCredits, [{ kind: "item", value: "Campership" }], KEY);
    expect(byItem.households.map((h) => [h.householdId, h.season, h.cents]).sort()).toEqual([[ada1, 2026, 30050], [ada2, 2026, 30050]].sort());
    expect(buildAid(previous, marts.aidCredits, [], KEY).households).toEqual([]);
    // Candidates list every credit category and line item, ticked or not; payments never.
    expect(byItem.candidates.map((c) => [c.kind, c.value, c.lines, c.cents])).toEqual([
      ["category", "Financial Aid", 2, 60000],
      ["category", "Summer Camp", 2, 35050],
      ["item", "Camp Scholarship", 2, 60000],
      ["item", "Campership", 1, 30050],
      ["item", "Early Bird Discount", 1, 5000],
    ]);
    // A line matching both a category and an item rule counts once.
    const both = buildAid(previous, [credit(byCategory.households.length ? marts.aidCredits[0]!.personHash! : "", 2025, "Financial Aid", "Camp Scholarship", 100)], [...AID_RULES, { kind: "item", value: "Camp Scholarship" }], KEY);
    expect(both.totals.householdCents).toBe(100);
  });

  it("shows aid by season on the household, and writes aid_view", async () => {
    const { api, household, admin } = setup();
    const h = household("campminder:person:1003");
    const res = await api.get(`/household/${h}/aid`, SENSITIVE);
    expect(res.body).toEqual({ rows: [{ season: 2025, aid: true, amount: 400, lines: 1 }] });
    expect(admin.log.at(-1)).toMatchObject({ email: SENSITIVE, action: "aid_view", targetId: h, rowCount: 1 });
    expect((await api.get("/household/h_0000000000000000/aid")).body.rows).toEqual([]);
  });

  it("lists the candidates on Settings and saves the ticked rules, admins only", async () => {
    const { api, admin } = setup();
    const s = (await api.get("/settings/aid")).body;
    expect(s.builtAt).toEqual(expect.any(String));
    expect(s.candidates.find((c: { value: string }) => c.value === "Financial Aid")).toEqual({ kind: "category", value: "Financial Aid", lines: 2, total: 600 });
    expect(s.rules).toEqual([]);
    const rules = [{ kind: "category", value: "Financial Aid" }, { kind: "item", value: "Campership" }, { kind: "item", value: "Campership" }];
    expect((await api.put("/settings/aid", { rules })).body.rules).toHaveLength(2);
    expect((await api.get("/settings/aid")).body.rules).toEqual([{ kind: "category", value: "Financial Aid" }, { kind: "item", value: "Campership" }]);
    for (const bad of [{ rules: [{ kind: "tag", value: "x" }] }, { rules: [{ kind: "item", value: "" }] }, { rules: "all" }]) expect((await api.put("/settings/aid", bad)).status).toBe(400);
    expect((await api.put("/settings/aid", { rules: [] }, SENSITIVE)).status).toBe(403);
    expect(admin.log.map((e) => e.action)).toEqual(["aid_settings", "aid_rules_update", "aid_settings"]);
  });

  it("is never a filter, a search or an export", async () => {
    const { api, person } = setup();
    expect(NEVER_FILTER_OR_EXPORT).toEqual(expect.arrayContaining(["financial_aid", "aid", "notes"]));
    // Search reads the box as a name; nothing about aid comes back.
    const res = await api.post("/search", { q: "aid" }, ADMIN);
    expect(JSON.stringify(res.body)).not.toMatch(/"aid"|amount/);
    // No export or bulk route exists.
    for (const path of ["/export", "/aid", "/households/aid", `/person/${person("campminder:cm-1001")}/aid`, "/audiences"]) expect((await api.get(path)).status).toBe(404);
  });
});

describe("remove and undo", () => {
  it("hides the person at once, stores keyed hashes only, deletes their notes and lists where they still are", async () => {
    const { api, person, household, admin } = setup();
    const p = person("campminder:cm-1001");
    const h = household("campminder:cm-1001");
    await api.post(`/notes/person/${p}`, { body: "Asked to be removed" });
    const keep = (await api.post(`/notes/household/${h}`, { body: "Household note stays" })).body.noteId;
    expect((await api.post(`/person/${p}/remove`, { reason: "because" })).status).toBe(400);
    expect((await api.post(`/person/${p}/remove`, { reason: "requested" }, VIEWER)).status).toBe(403);
    const res = await api.post(`/person/${p}/remove`, { reason: "requested" });
    expect(res.status).toBe(200);
    const body = res.body as CrmRemoveResponse;
    expect(body).toMatchObject({ sources: ["campminder", "fareharbor"], notesDeleted: 1, skippedShared: 0 });
    // Two source records, one email (both records' emails match as one) and one phone.
    expect(body.identifiers).toBe(4);
    expect((await api.get(`/person/${p}`)).status).toBe(404);
    expect((await api.post("/search", { q: "Brightwater" })).body.people.map((x: { firstName: string }) => x.firstName).sort()).toEqual(["Juniper", "Thomas"]);
    expect(((await api.get(`/household/${h}`)).body as CrmHouseholdDetail).members.map((m) => m.firstName)).toEqual(["Thomas", "Juniper"]);
    expect(admin.notes.map((n) => n.noteId)).toEqual([keep]);
    const stored = JSON.stringify(admin.removals).toLowerCase();
    for (const secret of demoSecrets()) expect(hasWord(stored, secret), secret).toBe(false);
    expect(admin.removals.filter((r) => r.kind === "person")).toEqual([expect.objectContaining({ personId: p, reason: "requested", sources: ["campminder", "fareharbor"] })]);
    expect((await api.post(`/person/${p}/remove`, { reason: "requested" })).status).toBe(404);
  });

  it("leaves out emails and phones another person has, so the other parent and the real person of a duplicate stay", async () => {
    const { api, person, admin } = setup();
    // Margaret and Erik Lindqvist share a family phone.
    const margaret = person("campminder:cm-1201");
    const res = (await api.post(`/person/${margaret}/remove`, { reason: "duplicate_or_test" })).body as CrmRemoveResponse;
    expect(res.skippedShared).toBe(1);
    const filter = new RemovalFilter(admin.removals.map((r) => r.hash), KEY);
    const dropped = DEMO_CONTACTS.filter((r) => filter.isRemoved(r)).map((r) => r.sourceId);
    expect(dropped).toEqual(["cm-1201"]);
  });

  it("makes ingestion and the build drop them, and undo brings them back at the next build", async () => {
    const { api, person, admin } = setup();
    const p = person("campminder:cm-1001");
    const removalId = (await api.post(`/person/${p}/remove`, { reason: "requested" })).body.removalId;
    // Ingestion's filter (the same hashes) drops Alexandra's two records and nobody else's.
    const filter = new RemovalFilter(admin.removals.map((r) => r.hash), KEY);
    expect(DEMO_CONTACTS.filter((r) => filter.isRemoved(r)).map((r) => r.sourceId).sort()).toEqual(["cm-1001", "fh-9001"]);
    // The build leaves them out even before ingestion has run.
    const store = new MemoryBuildStore();
    store.records = DEMO_CONTACTS;
    store.removals = admin.removals.map((r) => r.hash);
    expect(await runBuild(store, makeLogger(() => {}), KEY)).toBe(true);
    expect(store.written!.people.some((x) => x.firstName === "Alexandra")).toBe(false);
    expect(store.written!.people.some((x) => x.firstName === "Thomas")).toBe(true);

    const list = (await api.get("/removals")).body.removals;
    expect(list).toEqual([expect.objectContaining({ removalId, removedBy: ADMIN, reason: "requested", sources: ["campminder", "fareharbor"], identifiers: 4 })]);
    // Staff emails (who removed) are fine; never the person's details.
    expect(JSON.stringify(list)).not.toMatch(/brightwater|555|heron/i);
    expect((await api.post("/removals/r_0000000000000000/undo", {})).status).toBe(404);
    expect((await api.post(`/removals/${removalId}/undo`, {}, SENSITIVE)).status).toBe(403);
    expect((await api.post(`/removals/${removalId}/undo`, {})).status).toBe(200);
    expect(admin.removals).toEqual([]);
    expect(admin.undos).toEqual([expect.objectContaining({ removalId, by: ADMIN })]);
    expect((await api.get(`/person/${p}`)).status).toBe(200);
    store.removals = [];
    expect(await runBuild(store, makeLogger(() => {}), KEY)).toBe(true);
    expect(store.written!.people.some((x) => x.firstName === "Alexandra")).toBe(true);
  });

  it("writes remove and remove_undo with the removal id only", async () => {
    const { api, person, admin } = setup();
    const p = person("campminder:cm-1001");
    const id = (await api.post(`/person/${p}/remove`, { reason: "other" })).body.removalId;
    await api.get("/removals");
    await api.post(`/removals/${id}/undo`, {});
    expect(admin.log.map((e) => [e.action, e.targetId, e.rowCount])).toEqual([
      ["remove", id, 4],
      ["removals_list", null, 1],
      ["remove_undo", id, 1],
    ]);
  });

  it("refuses to remove when the hash key can't be read, and writes nothing", async () => {
    const s = setup();
    const app = createCustomersApi({
      auth: null, allowedDomains: DOMAINS, access: new MemoryAccessList(), preview: new MemoryPreviewStore(s.build), crm: s.crm, admin: s.admin,
      log: makeLogger(() => {}), hashKey: async () => undefined,
    });
    const res = await request(app).post(`/customers-api/person/${s.person("campminder:cm-1001")}/remove`).send({ reason: "requested" });
    expect(res.status).toBe(500);
    expect(s.admin.removals).toEqual([]);
  });
});
