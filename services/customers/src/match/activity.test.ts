import { describe, expect, it } from "vitest";
import { pseudonymize } from "../../../connectors/src/core/privacy.js";
import { DEMO_BOOKINGS, DEMO_CAMP_SESSIONS, DEMO_CONTACTS } from "../demo.js";
import { activityKeys, buildActivity } from "./activity.js";
import { buildMatches } from "./build.js";
import { demoMarts } from "./store.js";

const KEY = "k".repeat(40);

function setup() {
  const res = buildMatches(DEMO_CONTACTS, new Map());
  const previous = new Map(res.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  const { camp, bookings } = demoMarts(KEY);
  const act = buildActivity(previous, camp, bookings, KEY);
  const personOf = (record: string) => previous.get(record)!.personId;
  const householdsOf = (record: string) => previous.get(record)!.householdIds;
  return { res, previous, act, personOf, householdsOf };
}

describe("activity from the marts", () => {
  it("keys campers by the marts' camper_hash (the connectors' pseudonymize of the PersonID) and bookings by uuid", () => {
    const keys = activityKeys(["campminder:person:1003", "campminder:household:501:F1P1", "fareharbor:calleva:fh-9001", "shopify:sh-1"], KEY);
    expect(keys).toEqual([
      { record: "campminder:person:1003", kind: "camper", key: pseudonymize("1003", KEY) },
      { record: "fareharbor:calleva:fh-9001", kind: "booking", key: "fh-9001" },
    ]);
  });

  it("totals per person match the marts' counts for matched people: enrolled sessions and bookings not cancelled", () => {
    const { act, personOf } = setup();
    const juniper = act.people.filter((a) => a.personId === personOf("campminder:person:1003"));
    expect(juniper.map((a) => [a.season, a.businessLine, a.campSessions])).toEqual([
      [2026, "camp", 2],
      [2026, "school_year", 1],
      [2025, "camp", 3],
    ]);
    // Alex's FareHarbor booking lands on the person matched with Alexandra's Campminder record.
    expect(act.people.filter((a) => a.personId === personOf("campminder:cm-1001")).map((a) => [a.season, a.businessLine, a.bookings, a.guests])).toEqual([[2025, "haunted_forest", 1, 4]]);
    // Hand count from the demo marts: EN sessions of matched campers; bookings of matched records, not cancelled.
    const matched = new Set(["1003", "1103"]);
    const sessions = DEMO_CAMP_SESSIONS.filter((r) => r.statusCode === "EN" && matched.has(r.personId)).length;
    const contactBookings = new Set(DEMO_CONTACTS.filter((r) => r.source === "fareharbor").map((r) => r.sourceId));
    const booked = DEMO_BOOKINGS.filter((b) => b.status !== "cancelled" && contactBookings.has(b.bookingUuid));
    expect(act.totals).toMatchObject({
      camperRecords: 2, campersWithSessions: 2, campSessions: sessions,
      bookingRecords: 3, bookingsFound: 2, bookings: booked.length, guests: booked.reduce((a, b) => a + b.guests, 0),
    });
    expect(act.people.reduce((a, r) => a + r.campSessions, 0)).toBe(sessions);
  });

  it("sums households over their members, counts campers, and gives first and latest season", () => {
    const { act, householdsOf } = setup();
    const [bright] = householdsOf("campminder:person:1003");
    const rows = act.households.filter((h) => h.householdId === bright);
    expect(rows.map((h) => [h.season, h.businessLine, h.campSessions, h.campers, h.bookings, h.guests])).toEqual([
      [2026, "camp", 2, 1, 0, 0],
      [2026, "school_year", 1, 1, 0, 0],
      [2025, "camp", 3, 1, 0, 0],
      [2025, "haunted_forest", 0, 0, 1, 4],
    ]);
    expect(rows.every((h) => h.firstSeason === 2025 && h.latestSeason === 2026)).toBe(true);
    // A camper's sessions count in each household she belongs to (one here; both homes when two).
    for (const h of householdsOf("campminder:person:1103")) expect(act.households.filter((x) => x.householdId === h).map((x) => [x.season, x.campSessions, x.campers])).toEqual([[2026, 2, 1]]);
    const twoHomes = buildActivity(new Map([["campminder:person:1103", { personId: "p_a", householdIds: ["h_1", "h_2"] }]]), demoMarts(KEY).camp, [], KEY);
    expect(twoHomes.households.map((h) => [h.householdId, h.campSessions])).toEqual([["h_1", 2], ["h_2", 2]]);
  });

  it("is empty for a build with no keys in the marts", () => {
    const { previous } = setup();
    expect(buildActivity(previous, [], [], KEY)).toMatchObject({ people: [], households: [], totals: { campSessions: 0, bookings: 0 } });
  });
});
