import { describe, expect, it } from "vitest";
import { ingest, selfCheck } from "../job.js";
import { makeLogger } from "../log.js";
import { emailRemovalHash } from "../removal.js";
import { MemorySecrets } from "../secrets.js";
import { MemoryContactStore } from "../store.js";
import { birthYear, CampminderContacts, parseContactsSheet, type SheetReader } from "./campminder.js";

const KEY = "k".repeat(64);
/** The CRM export's header row, exactly as the report has it. */
const HEADER =
  "PersonID	Primary Childhood ID	Last Name	First Name	Birth Date	Primary Childhood HomeAddr1	Primary Childhood HomeAddr2	Primary Childhood HomeCity	Primary Childhood HomeState	Primary Childhood HomeZip	F1P1 Last Name	F1P1 First Name	F1P1 Cell Phone	F1P1 Login/Email	Primary Childhood HomePhone	F1P2 Last Name	F1P2 First Name	F1P2 Cell Phone	F1P2 Login/Email	Alternate Childhood HomeAddr1	Alternate Childhood HomeAddr2	Alternate Childhood HomeCity	Alternate Childhood HomeState	Alternate Childhood HomeZip	F2P1 Last Name	F2P1 First Name	F2P1 Cell Phone	F2P1 Login/Email	F2P2 Last Name	F2P2 First Name	F2P2 Cell Phone	F2P2 Login/Email".split("\t");

/** A row by column name; made-up people only. */
function row(v: Record<string, string>): string[] {
  return HEADER.map((h) => v[h] ?? "");
}
const MAYA = row({
  PersonID: "1001", "Primary Childhood ID": "501", "Last Name": "Okafor", "First Name": "Maya", "Birth Date": "4/12/2015",
  "Primary Childhood HomeAddr1": "12 Example Ln", "Primary Childhood HomeCity": "Poolesville", "Primary Childhood HomeState": "MD", "Primary Childhood HomeZip": "20837",
  "F1P1 Last Name": "Okafor", "F1P1 First Name": "Chidi", "F1P1 Cell Phone": "202-555-0101", "F1P1 Login/Email": "chidi.o@example.com",
  "Primary Childhood HomePhone": "202-555-0100",
  "F1P2 Last Name": "Okafor", "F1P2 First Name": "Lena", "F1P2 Login/Email": "lena.o@example.com",
  "Alternate Childhood HomeAddr1": "9 Sample Ct", "Alternate Childhood HomeCity": "Leesburg", "Alternate Childhood HomeState": "VA", "Alternate Childhood HomeZip": "20176",
  "F2P1 Last Name": "Brandt", "F2P1 First Name": "Jonas", "F2P1 Cell Phone": "202-555-0109",
});
// Maya's brother: same household, same parents, a newer email for Chidi.
const THEO = row({
  PersonID: "1002", "Primary Childhood ID": "501", "Last Name": "Okafor", "First Name": "Theo", "Birth Date": "2018-07-01",
  "Primary Childhood HomeAddr1": "12 Example Ln", "Primary Childhood HomeCity": "Poolesville", "Primary Childhood HomeState": "MD", "Primary Childhood HomeZip": "20837",
  "F1P1 Last Name": "Okafor", "F1P1 First Name": "Chidi", "F1P1 Cell Phone": "202-555-0101", "F1P1 Login/Email": "chidi.work@example.com",
  "Primary Childhood HomePhone": "202-555-0100",
});
const SOLO = row({ PersonID: "2001", "Primary Childhood ID": "777", "Last Name": "Ferreira", "First Name": "Ana", "Primary Childhood HomePhone": "202-555-0177" });

describe("CRM export rows", () => {
  it("become campers and parents, siblings sharing their parents", () => {
    const { records, missing, rows } = parseContactsSheet([HEADER, MAYA, THEO], new Date("2026-12-17"));
    expect(rows).toBe(2);
    expect(missing).toEqual([]);
    const byId = new Map(records.map((r) => [r.sourceId, r]));
    expect([...byId.keys()].sort()).toEqual(["household:501:F1P1", "household:501:F1P2", "household:501:F2P1", "person:1001", "person:1002"]);

    const maya = byId.get("person:1001")!;
    expect(maya).toMatchObject({ kind: "camper", firstName: "Maya", lastName: "Okafor", emails: [], phones: [], sourceHouseholdId: "501", birthYear: 2015 });
    expect(maya.address).toEqual({ line1: "12 Example Ln", line2: null, city: "Poolesville", state: "MD", zip: "20837" });
    expect(JSON.stringify(maya)).not.toMatch(/4\/12/); // birth date itself never kept

    const chidi = byId.get("household:501:F1P1")!;
    expect(chidi.kind).toBe("guardian");
    expect(chidi.emails).toEqual(["chidi.o@example.com", "chidi.work@example.com"]);
    expect(chidi.phones).toEqual(["202-555-0101", "202-555-0100"]);
    expect(chidi.sourceHouseholdId).toBe("501");

    // The other home: its own household, its own address, no primary home phone.
    const jonas = byId.get("household:501:F2P1")!;
    expect(jonas.sourceHouseholdId).toBe("501:F2");
    expect(jonas.address?.city).toBe("Leesburg");
    expect(jonas.phones).toEqual(["202-555-0109"]);
  });

  it("don't invent a parent from a blank slot, even with a home phone", () => {
    const { records } = parseContactsSheet([HEADER, SOLO]);
    expect(records.map((r) => r.sourceId)).toEqual(["person:2001"]);
  });

  it("match headers without minding case or spacing, and name any column not found", () => {
    const header = HEADER.map((h) => h.toUpperCase().replace(/ /g, "")).filter((h) => !h.startsWith("F2P2"));
    const { records, missing } = parseContactsSheet([header, MAYA.slice(0, header.length)]);
    expect(records.some((r) => r.sourceId === "person:1001")).toBe(true);
    expect(missing).toEqual(["f2p2_last_name", "f2p2_first_name", "f2p2_cell_phone", "f2p2_login_email"]);
  });

  it("refuse a sheet without the id or name columns", () => {
    expect(() => parseContactsSheet([HEADER.filter((h) => h !== "PersonID"), []])).toThrow(/personid/);
  });

  it("skip rows without a usable PersonID", () => {
    const bad = [...MAYA];
    bad[0] = "1001'; DROP";
    expect(parseContactsSheet([HEADER, bad]).records).toHaveLength(0);
  });

  it("turn birth dates into a year only when it's a sensible one", () => {
    expect(birthYear("4/12/2015")).toBe(2015);
    expect(birthYear("2018-07-01")).toBe(2018);
    expect(birthYear("")).toBeNull();
    expect(birthYear("13/45/2999", new Date("2026-01-01"))).toBeNull();
  });
});

function fakeSheet(values: string[][]): SheetReader & { reads: number; values: string[][] } {
  const r = {
    reads: 0,
    values,
    async read() {
      r.reads++;
      return r.values;
    },
  };
  return r;
}

function reader(store: MemoryContactStore, sheet: SheetReader, lines: string[] = [], secrets: Record<string, string> = { "campminder-contacts-sheet-id": "SHEET" }) {
  return new CampminderContacts({ secrets: new MemorySecrets(secrets), store, log: makeLogger((l) => lines.push(l)), pseudonymizationKey: KEY, reader: sheet });
}

describe("Campminder contacts run", () => {
  it("stores the latest copy and drops people no longer in the report", async () => {
    const store = new MemoryContactStore();
    const sheet = fakeSheet([HEADER, MAYA, THEO, SOLO]);
    const first = await reader(store, sheet).run();
    expect(first.status).toBe("ok");
    expect(first.counts).toMatchObject({ rows: 3, campers: 3, guardians: 3, withBirthYear: 2 });
    sheet.values = [HEADER, MAYA, THEO]; // Ana left Campminder
    const second = await reader(store, sheet).run();
    expect(second.counts.deleted).toBe(1);
    expect((await store.all("campminder")).map((r) => r.sourceId)).not.toContain("person:2001");
  });

  it("does nothing when the sheet hasn't changed", async () => {
    const store = new MemoryContactStore();
    const sheet = fakeSheet([HEADER, MAYA]);
    await reader(store, sheet).run();
    const writes: number[] = [];
    store.upsert = async (_s, r) => (writes.push(r.length), r.length);
    expect((await reader(store, sheet).run()).status).toBe("unchanged");
    expect(writes).toEqual([]);
  });

  it("skips a sheet with far fewer people than stored (mid-rewrite)", async () => {
    const store = new MemoryContactStore();
    const sheet = fakeSheet([HEADER, MAYA, THEO, SOLO]);
    await reader(store, sheet).run();
    sheet.values = [HEADER, SOLO];
    expect((await reader(store, sheet).run()).status).toBe("too_few");
    expect(await store.all("campminder")).toHaveLength(6);
  });

  it("never stores a removed person, and purges one removed later even if the sheet is unchanged", async () => {
    const store = new MemoryContactStore();
    store.removals = [emailRemovalHash("lena.o@example.com", KEY)!];
    const sheet = fakeSheet([HEADER, MAYA]);
    const res = await reader(store, sheet).run();
    expect(res.counts.removed).toBe(1);
    expect((await store.all("campminder")).map((r) => r.sourceId)).not.toContain("household:501:F1P2");
    store.removals.push(emailRemovalHash("CHIDI.O@example.com", KEY)!);
    expect((await reader(store, sheet).run()).status).toBe("unchanged");
    expect((await store.all("campminder")).map((r) => r.sourceId)).not.toContain("household:501:F1P1");
  });

  it("is not connected until the sheet id secret is readable", async () => {
    const store = new MemoryContactStore();
    const sheet = fakeSheet([HEADER, MAYA]);
    expect((await reader(store, sheet, [], {}).run()).status).toBe("not_connected");
    expect(sheet.reads).toBe(0);
  });

  it("logs counts and column labels only, never a contact detail", async () => {
    const lines: string[] = [];
    const store = new MemoryContactStore();
    await reader(store, fakeSheet([HEADER.slice(0, -4), MAYA.slice(0, -4), THEO.slice(0, -4)]), lines).run();
    const all = lines.join("\n");
    expect(all).toMatch(/f2p2_login_email/);
    expect(all).not.toMatch(/Okafor|Maya|Chidi|example\.com|555|Example Ln|1001|501/);
  });
});

describe("hourly job", () => {
  it("runs Campminder and FareHarbor, and one failing doesn't stop the other", async () => {
    const store = new MemoryContactStore();
    const lines: string[] = [];
    const broken: SheetReader = {
      async read() {
        throw new Error("boom");
      },
    };
    const ok = await ingest(new MemorySecrets({ "pseudonymization-key": KEY, "campminder-contacts-sheet-id": "SHEET" }), store, makeLogger((l) => lines.push(l)), { sheetReader: broken });
    expect(ok).toBe(false);
    expect(lines.some((l) => l.includes('"source":"campminder"') && l.includes("ERROR"))).toBe(true);
    expect(lines.some((l) => l.includes("contacts ingested") && l.includes('"source":"fareharbor"'))).toBe(true);

    lines.length = 0;
    expect(await ingest(new MemorySecrets({ "pseudonymization-key": KEY, "campminder-contacts-sheet-id": "SHEET" }), store, makeLogger((l) => lines.push(l)), { sheetReader: fakeSheet([HEADER, MAYA]) })).toBe(true);
    expect(lines.some((l) => l.includes("contacts ingested") && l.includes('"source":"campminder"') && l.includes('"status":"ok"'))).toBe(true);
  });
});

describe("deploy self-check of the contacts sheet", () => {
  const secrets = new MemorySecrets({ "campminder-contacts-sheet-id": "SHEET" });
  it("passes when the sheet reads and has the required columns", async () => {
    const asked: boolean[] = [];
    const sheet: SheetReader = { async read(_id, _tab, headerOnly) { asked.push(!!headerOnly); return [HEADER]; } };
    expect(await selfCheck(new MemoryContactStore(), makeLogger(() => {}), { secrets, reader: sheet })).toBe(true);
    expect(asked).toEqual([true]); // header row only
  });
  it("fails when the sheet can't be read or lacks the id column", async () => {
    const unshared: SheetReader = { async read() { throw new Error("can't read the contacts sheet (HTTP 403)"); } };
    expect(await selfCheck(new MemoryContactStore(), makeLogger(() => {}), { secrets, reader: unshared })).toBe(false);
    const noId: SheetReader = { async read() { return [HEADER.slice(1)]; } };
    expect(await selfCheck(new MemoryContactStore(), makeLogger(() => {}), { secrets, reader: noId })).toBe(false);
  });
  it("passes, saying not connected, before the sheet id is set", async () => {
    const lines: string[] = [];
    expect(await selfCheck(new MemoryContactStore(), makeLogger((l) => lines.push(l)), { secrets: new MemorySecrets({}) })).toBe(true);
    expect(lines.join("\n")).toMatch(/campminder contacts not connected/);
  });
});

describe("an undone removal (PR 8)", () => {
  it("drops the removed person, and reads the unchanged sheet again once the removal is undone", async () => {
    const store = new MemoryContactStore();
    const secrets = new MemorySecrets({ "pseudonymization-key": KEY, "campminder-contacts-sheet-id": "SHEET" });
    const run = () => ingest(secrets, store, makeLogger(() => {}), { sheetReader: fakeSheet([HEADER, MAYA]) });
    expect(await run()).toBe(true);
    const lena = (rs: Awaited<ReturnType<MemoryContactStore["all"]>>) => rs.some((r) => r.firstName === "Lena");
    expect(lena(await store.all("campminder"))).toBe(true);
    store.removals = [emailRemovalHash("lena.o@example.com", KEY)!];
    expect(await run()).toBe(true);
    expect(lena(await store.all("campminder"))).toBe(false);
    // Undo: the hashes go, the sheet hasn't changed, yet Lena comes back.
    store.removals = [];
    store.undoneAt = "2026-12-18T15:00:00Z";
    expect(await run()).toBe(true);
    expect(lena(await store.all("campminder"))).toBe(true);
    expect(await store.getCursor("removals:undo_seen")).toBe("2026-12-18T15:00:00Z");
  });
});
