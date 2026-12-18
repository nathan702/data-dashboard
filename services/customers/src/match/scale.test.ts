import { describe, expect, it } from "vitest";
import type { ContactRecord } from "../types.js";
import { buildActivity } from "./activity.js";
import { appendRecords } from "./bigqueryBuildStore.js";
import { buildMatches } from "./build.js";

/**
 * The real tables are far larger than the demo (FareHarbor alone has more
 * than 100k bookings). Nothing in the build may pass a whole table as
 * function arguments or recurse per record: a production build once failed
 * with "Maximum call stack size exceeded".
 */
describe("build at production size", () => {
  it("reads a source table of 300k rows", () => {
    const rows = Array.from({ length: 300_000 }, (_, i) => ({ source_id: `co:uuid-${i}`, kind: "customer", first_name: "A", last_name: "B", emails: [], phones: [] }));
    expect(appendRecords([], "fareharbor", rows)).toHaveLength(300_000);
  });

  it("matches, makes search keys and joins activity for 250k records", () => {
    const n = 250_000;
    const records: ContactRecord[] = Array.from({ length: n }, (_, i) => ({
      source: "fareharbor",
      sourceId: `co:uuid-${i}`,
      kind: "customer",
      firstName: `First${i % 5000}`,
      lastName: `Last${i % 20000}`,
      emails: [`person${i % 120_000}@example.com`],
      phones: [`202555${String(i % 10_000).padStart(4, "0")}`],
      address: null,
    }));
    const res = buildMatches(records, new Map());
    expect(res.sourceRecords).toHaveLength(n);
    expect(res.searchKeys.length).toBeGreaterThan(0);
    const previous = new Map(res.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
    const bookings = Array.from({ length: n }, (_, i) => ({ bookingUuid: `uuid-${i}`, season: 2020 + (i % 7), businessLine: "events", guests: 2 }));
    const act = buildActivity(previous, [], bookings, "k".repeat(40));
    expect(act.totals.bookings).toBe(n);
  }, 120_000);
});
