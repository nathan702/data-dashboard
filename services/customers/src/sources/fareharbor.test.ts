import { describe, expect, it } from "vitest";
import { fareharborSurvey, ingest, selfCheck } from "../job.js";
import { isRateLimit } from "../bigqueryStore.js";
import { makeLogger } from "../log.js";
import { emailRemovalHash } from "../removal.js";
import { MemorySecrets } from "../secrets.js";
import { MemoryContactStore } from "../store.js";
import { contactFromBooking, FareharborContacts, fieldLabel } from "./fareharbor.js";

const KEY = "k".repeat(64);
const SECRETS = {
  "fareharbor-companies": "calleva, theriverschool",
  "fareharbor-calleva-client-id": "id1",
  "fareharbor-calleva-client-secret": "s1",
  "fareharbor-theriverschool-client-id": "id2",
  "fareharbor-theriverschool-client-secret": "s2",
};

const booking = (uuid: string, createdAt: string, contact: Record<string, unknown>) => ({
  uuid,
  created_at: createdAt,
  contact,
  custom_field_values: [{ name: "Allergies", value: "peanuts" }],
  note: "call grandma",
});

/** A fake FareHarbor: bookings per company, filtered by created_after and paged. */
function fakeApi(bookings: Record<string, ReturnType<typeof booking>[]>) {
  const calls: URL[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.pathname.endsWith("/authentication/token/")) return new Response(JSON.stringify({ token: "t" }), { status: 200 });
    const company = url.searchParams.get("company_shortname")!;
    const after = Date.parse(url.searchParams.get("created_after")!);
    const offset = Number(url.searchParams.get("offset"));
    const limit = Number(url.searchParams.get("limit"));
    const rows = (bookings[company] ?? []).filter((b) => Date.parse(b.created_at) >= after).sort((a, b) => a.created_at.localeCompare(b.created_at));
    return new Response(JSON.stringify({ data: rows.slice(offset, offset + limit) }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function reader(store: MemoryContactStore, api: ReturnType<typeof fakeApi>, now = "2026-12-17T12:00:00Z", lines: string[] = []) {
  return new FareharborContacts({
    secrets: new MemorySecrets(SECRETS),
    store,
    log: makeLogger((l) => lines.push(l)),
    pseudonymizationKey: KEY,
    fetchImpl: api.fetchImpl,
    sleep: async () => {},
    now: () => new Date(now),
  });
}

describe("booking contacts", () => {
  it("keep only name, email, phone and the subscribe box", () => {
    const r = contactFromBooking(booking("u1", "2026-01-01T00:00:00Z", { name: "Erik Lindqvist", email: "erik.l@example.com", phone: "202-555-0121", is_subscribed_for_email_updates: true }), "calleva")!;
    expect(r).toEqual({
      source: "fareharbor", sourceId: "calleva:u1", kind: "customer", firstName: "Erik", lastName: "Lindqvist",
      emails: ["erik.l@example.com"], phones: ["202-555-0121"], address: null, emailConsent: true,
    });
    expect(JSON.stringify(r)).not.toMatch(/peanuts|grandma|Allergies/);
  });
  it("prefer the normalized phone and split first/last when given separately", () => {
    const r = contactFromBooking(booking("u2", "2026-01-01T00:00:00Z", { first_name: "Sam", last_name: "Achterberg", phone: "(202) 555-0150", normalized_phone: "+12025550150" }), "calleva")!;
    expect(r.firstName).toBe("Sam");
    expect(r.phones).toEqual(["+12025550150"]);
    expect(r.emailConsent).toBeNull();
  });
  it("skip bookings with nothing to identify anyone by", () => {
    expect(contactFromBooking(booking("u3", "2026-01-01T00:00:00Z", { name: "", email: "" }), "calleva")).toBeNull();
    expect(contactFromBooking({ contact: { email: "x@example.com" } }, "calleva")).toBeNull();
  });
});

describe("FareHarbor contacts run", () => {
  const many = Array.from({ length: 230 }, (_, i) =>
    booking(`b${i}`, new Date(Date.parse("2024-01-01T00:00:00Z") + i * 3_600_000).toISOString(), { name: `Guest Number${i}`, email: `guest${i}@example.com` }),
  );

  it("reads every booking on the first run, across pages and companies, and keeps a cursor", async () => {
    const store = new MemoryContactStore();
    const api = fakeApi({ calleva: many, theriverschool: [booking("r1", "2025-05-01T00:00:00Z", { name: "Ada Okonkwo", email: "ada@example.org" })] });
    const res = await reader(store, api).run();
    expect(res.status).toBe("ok");
    expect(res.counts.contacts).toBe(231);
    const stored = await store.all("fareharbor");
    expect(stored).toHaveLength(231);
    expect(stored.map((r) => r.sourceId)).toContain("theriverschool:r1");
    expect(await store.getCursor("fareharbor:new:calleva")).toBe(many[229]!.created_at);
    expect(await store.getCursor("fareharbor:full_done:calleva")).toBeTruthy();
  });

  it("asks only for new bookings next time, and skips the weekly re-read within the week", async () => {
    const store = new MemoryContactStore();
    const api = fakeApi({ calleva: many });
    await reader(store, api).run();
    const before = api.calls.length;
    await reader(store, api, "2026-12-18T12:00:00Z").run();
    const later = api.calls.slice(before).filter((u) => u.pathname.endsWith("/bookings/"));
    expect(later.every((u) => Date.parse(u.searchParams.get("created_after")!) > Date.parse("2024-01-10T00:00:00Z"))).toBe(true);
    // A week on, everything is read again.
    const mark = api.calls.length;
    await reader(store, api, "2026-12-25T12:00:00Z").run();
    expect(api.calls.slice(mark).some((u) => u.searchParams.get("created_after")?.startsWith("2018-12-31"))).toBe(true);
  });

  it("never stores a removed person, and purges one removed after storing", async () => {
    const store = new MemoryContactStore();
    const api = fakeApi({ calleva: many.slice(0, 5) });
    store.removals = [emailRemovalHash("GUEST1@example.com", KEY)!];
    const res = await reader(store, api).run();
    expect((await store.all("fareharbor")).map((r) => r.sourceId)).not.toContain("calleva:b1");
    expect(res.counts.removed).toBe(1);
    store.removals.push(emailRemovalHash("guest2@example.com", KEY)!);
    await store.setCursor("fareharbor:new:calleva", "2030-01-01T00:00:00Z"); // nothing new to read
    await reader(store, api).run();
    expect((await store.all("fareharbor")).map((r) => r.sourceId)).not.toContain("calleva:b2");
  });

  it("writes in batches, not once per page, to stay under BigQuery's per-table limit", async () => {
    const store = new MemoryContactStore();
    const writes: number[] = [];
    const upsert = store.upsert.bind(store);
    store.upsert = async (src, recs) => (writes.push(recs.length), upsert(src, recs));
    const big = Array.from({ length: 6200 }, (_, i) =>
      booking(`g${i}`, new Date(Date.parse("2022-01-01T00:00:00Z") + i * 60_000).toISOString(), { name: `Guest Number${i}`, email: `g${i}@example.com` }),
    );
    const res = await reader(store, fakeApi({ calleva: big })).run();
    expect(res.status).toBe("ok");
    expect(writes).toHaveLength(2); // 63 pages, 2 writes
    expect(writes[0]).toBeGreaterThanOrEqual(5000);
    expect(writes[0]! + writes[1]!).toBe(6200);
    expect(await store.all("fareharbor")).toHaveLength(6200);
    expect(await store.getCursor("fareharbor:new:calleva")).toBe(big[6199]!.created_at);
  });

  it("pages by creation time, never by deep offsets, and counts each booking once", async () => {
    const store = new MemoryContactStore();
    const api = fakeApi({ calleva: many });
    const res = await reader(store, api).run();
    const pages = api.calls.filter((u) => u.pathname.endsWith("/bookings/"));
    expect(pages.every((u) => u.searchParams.get("offset") === "0")).toBe(true);
    expect(res.counts.bookings).toBe(230);
  });

  it("uses offset only when a whole page shares one creation time", async () => {
    const store = new MemoryContactStore();
    const same = Array.from({ length: 250 }, (_, i) => booking(`s${i}`, "2025-03-01T10:00:00Z", { name: `Guest Number${i}`, email: `s${i}@example.com` }));
    const api = fakeApi({ calleva: same });
    const res = await reader(store, api).run();
    expect(res.status).toBe("ok");
    expect(await store.all("fareharbor")).toHaveLength(250);
    // The second "0" re-asks from just before that time; it finds nothing new, so offset takes over.
    const offsets = api.calls.filter((u) => u.pathname.endsWith("/bookings/") && u.searchParams.get("company_shortname") === "calleva").map((u) => u.searchParams.get("offset"));
    expect(offsets).toEqual(["0", "0", "100", "200"]);
  });

  it("one company timing out doesn't stop the others, and what it read is kept", async () => {
    const store = new MemoryContactStore();
    const api = fakeApi({ calleva: many, theriverschool: [booking("r1", "2025-05-01T00:00:00Z", { name: "Ada Okonkwo", email: "ada@example.org" })] });
    let calleva = 0;
    const flaky = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get("company_shortname") === "calleva" && url.pathname.endsWith("/bookings/") && ++calleva > 1) return new Response("", { status: 504 });
      return api.fetchImpl(input);
    }) as typeof fetch;
    const lines: string[] = [];
    const res = await new FareharborContacts({
      secrets: new MemorySecrets(SECRETS), store, log: makeLogger((l) => lines.push(l)), pseudonymizationKey: KEY,
      fetchImpl: flaky, sleep: async () => {}, now: () => new Date("2026-12-17T12:00:00Z"),
    }).run();
    expect(res.status).toBe("partial");
    expect(res.counts.companiesFailed).toBe(1);
    const ids = (await store.all("fareharbor")).map((r) => r.sourceId);
    expect(ids).toContain("theriverschool:r1");
    expect(ids.filter((id) => id.startsWith("calleva:"))).toHaveLength(100); // first page kept
    expect(await store.getCursor("fareharbor:new:calleva")).toBe(many[99]!.created_at);
    expect(lines.join("\n")).toMatch(/fareharbor company failed.*HTTP 504/);
  });

  it("fails the run when every company fails", async () => {
    const store = new MemoryContactStore();
    const down = (async (input: string | URL) =>
      String(input).includes("/bookings/") ? new Response("", { status: 504 }) : new Response(JSON.stringify({ token: "t" }), { status: 200 })) as typeof fetch;
    const r = new FareharborContacts({ secrets: new MemorySecrets(SECRETS), store, log: makeLogger(() => {}), pseudonymizationKey: KEY, fetchImpl: down, sleep: async () => {} });
    await expect(r.run()).rejects.toThrow(/504/);
  });

  it("a run that's out of time writes nothing half-done and says partial", async () => {
    const store = new MemoryContactStore();
    const r = new FareharborContacts({
      secrets: new MemorySecrets(SECRETS), store, log: makeLogger(() => {}), pseudonymizationKey: KEY,
      fetchImpl: fakeApi({ calleva: many }).fetchImpl, sleep: async () => {}, budgetMs: -1,
    });
    expect((await r.run()).status).toBe("partial");
    expect(await store.getCursor("fareharbor:new:calleva")).toBeNull();
  });

  it("reports not connected without companies or keys", async () => {
    const store = new MemoryContactStore();
    const r = new FareharborContacts({ secrets: new MemorySecrets({}), store, log: makeLogger(() => {}), pseudonymizationKey: KEY });
    expect((await r.run()).status).toBe("not_connected");
  });

  it("logs counts only, never a contact detail", async () => {
    const lines: string[] = [];
    const store = new MemoryContactStore();
    await reader(store, fakeApi({ calleva: many.slice(0, 3) }), undefined, lines).run();
    const all = lines.join("\n");
    expect(all).not.toMatch(/@example|Guest|Number/);
  });
});

describe("deploy self-check", () => {
  it("passes on a working store and logs no probe details", async () => {
    const lines: string[] = [];
    expect(await selfCheck(new MemoryContactStore(), makeLogger((l) => lines.push(l)))).toBe(true);
    expect(lines.join("\n")).not.toMatch(/probe@|Selfcheck|Example St/);
    expect(lines).toHaveLength(7);
  });
  it("fails when a query fails", async () => {
    const store = new MemoryContactStore();
    store.getCursor = async () => {
      throw new Error("Query error: Unrecognized name: kye at [1:8]");
    };
    expect(await selfCheck(store, makeLogger(() => {}))).toBe(false);
  });
});

describe("one run at a time", () => {
  it("skips cleanly while another run holds the lock, and runs once the lock is stale", async () => {
    const store = new MemoryContactStore();
    const lines: string[] = [];
    const secrets = new MemorySecrets({ "pseudonymization-key": KEY });
    await store.setCursor("lock:ingest", new Date(Date.now() - 5 * 60_000).toISOString());
    expect(await ingest(secrets, store, makeLogger((l) => lines.push(l)))).toBe(true);
    expect(lines.join("\n")).toMatch(/already_running/);
    expect(lines.join("\n")).not.toMatch(/contacts ingested/);

    lines.length = 0;
    await store.setCursor("lock:ingest", new Date(Date.now() - 60 * 60_000).toISOString());
    expect(await ingest(secrets, store, makeLogger((l) => lines.push(l)))).toBe(true);
    expect(lines.join("\n")).toMatch(/contacts ingested/);
    expect(await store.getCursor("lock:ingest")).toBe(""); // released
  });

  it("releases the lock when the run fails", async () => {
    const store = new MemoryContactStore();
    store.removalHashes = async () => {
      throw new Error("boom");
    };
    expect(await ingest(new MemorySecrets({ ...SECRETS, "pseudonymization-key": KEY }), store, makeLogger(() => {}))).toBe(false);
    expect(await store.getCursor("lock:ingest")).toBe("");
  });
});

describe("BigQuery rate limits", () => {
  it("are recognized so the query is tried again", () => {
    expect(isRateLimit(new Error("Exceeded rate limits: too many table update operations for this table."))).toBe(true);
    expect(isRateLimit({ message: "x", errors: [{ reason: "rateLimitExceeded" }] })).toBe(true);
    expect(isRateLimit(new Error("Unrecognized name: kye"))).toBe(false);
    expect(isRateLimit(null)).toBe(false);
  });
});

describe("FareHarbor field survey", () => {
  it("counts field paths and guest custom fields, logging names and counts only", async () => {
    const withGuests = {
      ...booking("g1", "2026-06-01T00:00:00Z", { name: "Erik Lindqvist", email: "erik.l@example.com" }),
      customers: [
        { pk: 1, custom_field_values: [{ custom_field: { name: "Guest Full Name" }, display_value: "Ada Okonkwo" }, { custom_field: { name: "Guest Email" }, display_value: "ada@example.org" }] },
        { pk: 2, custom_field_values: [{ custom_field: { name: "Guest Full Name" }, display_value: "" }] },
      ],
    };
    const api = fakeApi({ calleva: [withGuests as ReturnType<typeof booking>] });
    const lines: string[] = [];
    const ok = await fareharborSurvey(new MemorySecrets(SECRETS), new MemoryContactStore(), makeLogger((l) => lines.push(l)), api.fetchImpl);
    expect(ok).toBe(true);
    const all = lines.join("\n");
    const field = (col: string) => JSON.parse(lines.find((l) => l.includes(`"column":"${col}"`))!);
    expect(field("guest_field.guest_full_name")).toMatchObject({ seen: 2, withValue: 1 });
    expect(field("guest_field.guest_email")).toMatchObject({ seen: 1, emailLike: 1 });
    expect(field("booking.contact.email")).toMatchObject({ emailLike: 1 });
    expect(all).not.toMatch(/Ada|Okonkwo|Erik|example\.(com|org)|peanuts|grandma/);
  });

  it("makes labels the logger accepts", () => {
    expect(fieldLabel("booking.customers.custom_field_values.custom_field.name")).toMatch(/^[a-z][a-z0-9_.:-]{0,40}$/);
    expect(fieldLabel("guest_field.Waiver – Signed (Y/N)?")).toBe("guest_field.waiver_signed_y_n");
  });
});

describe("an undone removal (PR 8)", () => {
  it("reads every booking again when a removal was undone after the last full read", async () => {
    const many = Array.from({ length: 30 }, (_, i) => booking(`u${i}`, new Date(Date.parse("2024-01-01T00:00:00Z") + i * 3_600_000).toISOString(), { name: `Guest Number${i}`, email: `guest${i}@example.com` }));
    const store = new MemoryContactStore();
    const api = fakeApi({ calleva: many });
    await reader(store, api).run();
    const mark = api.calls.length;
    await new FareharborContacts({
      secrets: new MemorySecrets(SECRETS), store, log: makeLogger(() => {}), pseudonymizationKey: KEY, fetchImpl: api.fetchImpl,
      sleep: async () => {}, now: () => new Date("2026-12-18T12:00:00Z"), fullReadAfter: "2026-12-18T11:00:00Z",
    }).run();
    expect(api.calls.slice(mark).some((u) => u.searchParams.get("created_after")?.startsWith("2018-12-31"))).toBe(true);
    // Once that full read is done, the next run doesn't repeat it.
    const mark2 = api.calls.length;
    await new FareharborContacts({
      secrets: new MemorySecrets(SECRETS), store, log: makeLogger(() => {}), pseudonymizationKey: KEY, fetchImpl: api.fetchImpl,
      sleep: async () => {}, now: () => new Date("2026-12-18T13:00:00Z"), fullReadAfter: "2026-12-18T11:00:00Z",
    }).run();
    expect(api.calls.slice(mark2).some((u) => u.searchParams.get("created_after")?.startsWith("2018-12-31"))).toBe(false);
  });
});
