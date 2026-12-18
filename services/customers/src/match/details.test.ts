import { describe, expect, it } from "vitest";
import { milesBetween, POOLESVILLE } from "@dash/shared";
import { DEMO_BOOKINGS, DEMO_CAMP_SESSIONS, DEMO_CONTACTS } from "../demo.js";
import { makeLogger } from "../log.js";
import { activityKeys } from "./activity.js";
import { buildMatches, type PreviousIds } from "./build.js";
import { buildDetails } from "./details.js";
import { refreshDetails } from "./run.js";
import { demoMarts, MemoryBuildStore } from "./store.js";

const KEY = "k".repeat(40);

function demo() {
  const res = buildMatches(DEMO_CONTACTS, new Map());
  const previous = new Map<string, PreviousIds>(res.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  return { res, previous, marts: demoMarts(KEY) };
}

describe("full detail copied from the marts (PR 7b)", () => {
  it("copies sessions of every status, bookings (cancelled too) and charges and credits, for matched people only", () => {
    const { previous, marts } = demo();
    const d = buildDetails(previous, marts.details, KEY);
    const matched = new Set(["1003", "1103"]);
    expect(d.camperSessions).toHaveLength(DEMO_CAMP_SESSIONS.filter((s) => matched.has(s.personId)).length);
    expect(d.camperSessions.some((s) => s.statusCode === "CN")).toBe(true);
    expect(d.camperSessions.some((s) => s.statusCode === "WL")).toBe(true);
    const contactBookings = new Set(DEMO_CONTACTS.filter((c) => c.source === "fareharbor").map((c) => c.sourceId));
    expect(d.personBookings.map((b) => b.bookingUuid).sort()).toEqual(DEMO_BOOKINGS.filter((b) => contactBookings.has(b.bookingUuid)).map((b) => b.bookingUuid).sort());
    expect(d.personBookings.some((b) => b.status === "cancelled")).toBe(true);
    // Camper 9999 has no contact record: none of their rows are copied.
    const unmatched = marts.details.money.filter((m) => !d.moneyLines.some((x) => x.cents === m.cents && x.season === m.season && x.item === m.item));
    expect(unmatched.length).toBeGreaterThan(0);
    expect(d.moneyLines.every((m) => m.type === "debit" || m.type === "credit")).toBe(true);
  });

  it("counts equal the marts' own counts for the same people", async () => {
    const { previous, marts } = demo();
    const store = new MemoryBuildStore();
    store.marts = marts;
    const d = buildDetails(previous, marts.details, KEY);
    await store.writeDetails(d);
    expect(await store.readDetailCounts()).toEqual(await store.martDetailCountsFor(activityKeys(previous.keys(), KEY)));
  });

  it("gives a household its home's facts, rounded to about 100 m, with the distance to Poolesville", () => {
    const { res, previous, marts } = demo();
    const d = buildDetails(previous, marts.details, KEY);
    const juniper = res.sourceRecords.find((r) => r.sourceId === "person:1003")!;
    const f = d.householdFacts.find((h) => h.householdId === juniper.householdIds[0])!;
    expect(f.lat).toBe(39.147);
    expect(f.lon).toBe(-77.41);
    expect(f.distanceMiles).toBe(Math.round(milesBetween({ lat: 39.14713, lon: -77.41022 }, POOLESVILLE) * 10) / 10);
    expect(f.parentOccupations).toEqual(["Education", "Legal"]);
    expect(f.heardAbout).toBe("Web Search");
  });

  it("leaves a household whose only Campminder parents are the alternate family (F2) without the primary home's facts", () => {
    const previous = new Map<string, PreviousIds>([
      ["campminder:person:1003", { personId: "p_c", householdIds: ["h_1", "h_2"] }],
      ["campminder:household:501:F1P1", { personId: "p_1", householdIds: ["h_1"] }],
      ["campminder:household:501:F2P1", { personId: "p_2", householdIds: ["h_2"] }],
    ]);
    const d = buildDetails(previous, demoMarts(KEY).details, KEY);
    expect(d.householdFacts.map((h) => h.householdId)).toEqual(["h_1"]);
  });

  it("is rewritten on every build run and logs counts only", async () => {
    const { res, marts } = demo();
    const store = new MemoryBuildStore();
    store.marts = marts;
    await store.write(res);
    const lines: string[] = [];
    expect(await refreshDetails(store, makeLogger((l) => lines.push(l)), KEY)).toBe(true);
    expect(store.details?.camperSessions.length).toBeGreaterThan(0);
    const text = lines.join("\n");
    for (const v of ["Juniper", "Poolesville Elementary", "Haunted Forest", "39.14"]) expect(text).not.toContain(v);
  });
});
