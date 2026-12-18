import { describe, expect, it } from "vitest";
import { DEMO_CONTACTS } from "../demo.js";
import type { ContactRecord } from "../types.js";
import { buildMatches, DEFAULT_SETTINGS, stableIds, type BuildResult, type PreviousIds } from "./build.js";

const personOf = (res: BuildResult, key: string) => res.sourceRecords.find((r) => `${r.source}:${r.sourceId}` === key)!.personId;
const householdsOf = (res: BuildResult, key: string) => res.sourceRecords.find((r) => `${r.source}:${r.sourceId}` === key)!.householdIds;
const stat = (res: BuildResult, metric: string, dimension: string) => res.stats.find((s) => s.metric === metric && s.dimension === dimension)?.value;
const rec = (over: Partial<ContactRecord> & { sourceId: string }): ContactRecord => ({
  source: "fareharbor", kind: "customer", firstName: null, lastName: null, emails: [], phones: [], address: null, ...over,
});
const previousFrom = (res: BuildResult) => new Map<string, PreviousIds>(res.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));

describe("people", () => {
  const res = buildMatches(DEMO_CONTACTS, new Map());

  it("join on email, across +tags and gmail dots", () => {
    expect(personOf(res, "fareharbor:fh-9001")).toBe(personOf(res, "campminder:cm-1001")); // +mhf tag
    expect(personOf(res, "fareharbor:fh-9201")).toBe(personOf(res, "hubspot:hs-4001")); // gmail dots, googlemail
  });

  it("join on a phone when the first names are compatible (Tom ~ Thomas)", () => {
    expect(personOf(res, "shopify:sh-7001")).toBe(personOf(res, "campminder:cm-1002"));
    const tom = res.people.find((p) => p.personId === personOf(res, "campminder:cm-1002"))!;
    expect(tom.firstName).toBe("Thomas"); // Campminder's name wins
    expect(tom.sources).toEqual(["campminder", "shopify"]);
    expect(tom.emailConsent).toBe(false); // Shopify says unsubscribed
  });

  it("don't join a shared family phone with different first names, but put them in one household", () => {
    expect(personOf(res, "fareharbor:fh-9101")).not.toBe(personOf(res, "campminder:cm-1201"));
    expect(householdsOf(res, "fareharbor:fh-9101")).toEqual(householdsOf(res, "campminder:cm-1201"));
    expect(res.links.some((l) => l.rule === "phone_name" && l.blocked && l.reason === "different_first_names")).toBe(true);
  });

  it("never merge people through a school's office email or phone", () => {
    expect(personOf(res, "hubspot:hs-4101")).not.toBe(personOf(res, "hubspot:hs-4102"));
    expect(householdsOf(res, "hubspot:hs-4101")).not.toEqual(householdsOf(res, "hubspot:hs-4102"));
  });

  it("keep campers as they are", () => {
    const camper = res.people.find((p) => p.personId === personOf(res, "campminder:person:1003"))!;
    expect(camper.kind).toBe("camper");
    expect(camper.recordCount).toBe(1);
  });

  it("don't merge spouses who share one email", () => {
    const r = buildMatches(
      [
        rec({ source: "campminder", sourceId: "household:1:F1P1", kind: "guardian", firstName: "Dana", lastName: "Fox", emails: ["foxfamily@example.com"], sourceHouseholdId: "1" }),
        rec({ source: "campminder", sourceId: "household:1:F1P2", kind: "guardian", firstName: "Robin", lastName: "Fox", emails: ["foxfamily@example.com"], sourceHouseholdId: "1" }),
        rec({ sourceId: "co:b1", firstName: "Robin", lastName: "Fox", emails: ["FoxFamily@example.com"] }),
        rec({ sourceId: "co:b2", emails: ["foxfamily@example.com"] }), // no name: joins the first person
      ],
      new Map(),
    );
    expect(personOf(r, "campminder:household:1:F1P1")).not.toBe(personOf(r, "campminder:household:1:F1P2"));
    expect(personOf(r, "fareharbor:co:b1")).toBe(personOf(r, "campminder:household:1:F1P2"));
    expect(personOf(r, "fareharbor:co:b2")).toBe(personOf(r, "campminder:household:1:F1P1"));
    expect(new Set(r.sourceRecords.flatMap((x) => x.householdIds)).size).toBe(1);
  });

  it("join on address and unit with the same last name and a compatible first name, not across apartments", () => {
    const r = buildMatches(
      [
        rec({ sourceId: "a", firstName: "Katherine", lastName: "Moss", address: { line1: "400 Elm Street Apt 3B", line2: null, city: null, state: null, zip: "20850" } }),
        rec({ sourceId: "b", firstName: "Kate", lastName: "Moss", address: { line1: "400 Elm St", line2: "Apartment 3B", city: null, state: null, zip: "20850" } }),
        rec({ sourceId: "c", firstName: "Kate", lastName: "Moss", address: { line1: "400 Elm St", line2: "Apt 5C", city: null, state: null, zip: "20850" } }),
      ],
      new Map(),
    );
    expect(personOf(r, "fareharbor:a")).toBe(personOf(r, "fareharbor:b"));
    expect(personOf(r, "fareharbor:c")).not.toBe(personOf(r, "fareharbor:a"));
    expect(stat(r, "person_links", "address_name")).toBe(1);
  });

  it("never chain incompatible names into one person (Chris → Christopher, Chris → Christina)", () => {
    const r = buildMatches(
      [
        rec({ sourceId: "1", firstName: "Christopher", lastName: "Lane", emails: ["c.lane@example.com"] }),
        rec({ sourceId: "2", firstName: "Chris", lastName: "Lane", emails: ["c.lane@example.com"], phones: ["202-555-0150"] }),
        rec({ sourceId: "3", firstName: "Christina", lastName: "Lane", phones: ["202-555-0150"] }),
      ],
      new Map(),
    );
    expect(personOf(r, "fareharbor:1")).toBe(personOf(r, "fareharbor:2"));
    expect(personOf(r, "fareharbor:3")).not.toBe(personOf(r, "fareharbor:2"));
  });

  it("leave out identifiers seen with more than three last names, and excluded domains", () => {
    const names = ["Ames", "Bell", "Cruz", "Diaz"];
    const r = buildMatches(
      [
        ...names.map((n, i) => rec({ sourceId: `s${i}`, firstName: "Jo", lastName: n, phones: ["202-555-0177"] })),
        rec({ sourceId: "w1", firstName: "Sam", lastName: "Hart", emails: ["sam@calleva.org"] }),
        rec({ sourceId: "w2", firstName: "Sam", lastName: "Hartley", emails: ["sam@calleva.org"] }),
      ],
      new Map(),
    );
    expect(new Set(names.map((_, i) => personOf(r, `fareharbor:s${i}`))).size).toBe(4);
    expect(stat(r, "guarded", "phone")).toBe(1);
    expect(personOf(r, "fareharbor:w1")).not.toBe(personOf(r, "fareharbor:w2"));
    // Settings can drop the domain default.
    const r2 = buildMatches([rec({ sourceId: "w1", firstName: "Sam", emails: ["sam@calleva.org"] }), rec({ sourceId: "w2", firstName: "Sam", emails: ["sam@calleva.org"] })], new Map(), { ...DEFAULT_SETTINGS, excludedEmailDomains: [] });
    expect(personOf(r2, "fareharbor:w1")).toBe(personOf(r2, "fareharbor:w2"));
  });
});

describe("kept-apart links say why", () => {
  it("different first names, different last names, a missing name", () => {
    const at = { line1: "8 Ford Rd", line2: null, city: null, state: null, zip: "20837" };
    const r = buildMatches(
      [
        rec({ sourceId: "f1", firstName: "Dana", lastName: "Fox", emails: ["fox@example.com"] }),
        rec({ sourceId: "f2", firstName: "Robin", lastName: "Fox", emails: ["fox@example.com"] }),
        rec({ sourceId: "a1", firstName: "Kim", lastName: "Hale", address: at }),
        rec({ sourceId: "a2", firstName: "Kim", lastName: "Ortiz", address: at }),
        rec({ sourceId: "p1", firstName: "Lou", lastName: "Gray", phones: ["202-555-0170"] }),
        rec({ sourceId: "p2", phones: ["202-555-0170"] }),
      ],
      new Map(),
    );
    const reason = (x: string, y: string) => r.links.find((l) => l.blocked && [l.a, l.b].sort().join() === [`fareharbor:${x}`, `fareharbor:${y}`].sort().join())?.reason;
    expect(reason("f1", "f2")).toBe("different_first_names");
    expect(reason("a1", "a2")).toBe("different_last_names");
    expect(reason("p1", "p2")).toBe("missing_name");
    expect(stat(r, "blocked_reasons", "different_last_names")).toBe(1);
    expect(stat(r, "blocked_reasons", "missing_name")).toBe(1);
  });

  it("list identifiers left out as shared", () => {
    const r = buildMatches(["Ames", "Bell", "Cruz", "Diaz"].map((n, i) => rec({ sourceId: `s${i}`, firstName: "Jo", lastName: n, phones: ["202-555-0177"] })), new Map());
    expect(r.guards).toEqual([{ kind: "phone", value: "+12025550177", lastNames: 4, records: 4 }]);
  });
});

describe("households", () => {
  const res = buildMatches(DEMO_CONTACTS, new Map());

  it("follow Campminder household ids; a camper with two homes is in both", () => {
    expect(householdsOf(res, "campminder:cm-1001")).toEqual(householdsOf(res, "campminder:person:1003"));
    const r = buildMatches(
      [
        rec({ source: "campminder", sourceId: "person:9", kind: "camper", firstName: "Ada", lastName: "Reyes", sourceHouseholdId: "77" }),
        rec({ source: "campminder", sourceId: "household:77:F1P1", kind: "guardian", firstName: "Ngozi", lastName: "Okonkwo", emails: ["n@example.com"], sourceHouseholdId: "77" }),
        rec({ source: "campminder", sourceId: "household:77:F2P1", kind: "guardian", firstName: "Mateo", lastName: "Reyes", emails: ["m@example.com"], sourceHouseholdId: "77:F2" }),
      ],
      new Map(),
    );
    // Ada is a camper in household 77; her parents' homes are 77 and 77:F2.
    expect(householdsOf(r, "campminder:household:77:F1P1")).not.toEqual(householdsOf(r, "campminder:household:77:F2P1"));
    expect(r.households).toHaveLength(2);
    expect(r.members.filter((m) => m.role === "camper")).toHaveLength(1);
  });

  it("take in a FareHarbor customer at the same address with the same last name", () => {
    const r = buildMatches(
      [
        rec({ source: "campminder", sourceId: "household:5:F1P1", kind: "guardian", firstName: "Ana", lastName: "Silva", address: { line1: "3 Mill Rd", line2: null, city: null, state: null, zip: "20837" }, sourceHouseholdId: "5" }),
        rec({ sourceId: "x", firstName: "Joao", lastName: "Silva", address: { line1: "3 Mill Road", line2: null, city: null, state: null, zip: "20837" } }),
        rec({ sourceId: "y", firstName: "Pat", lastName: "Kim", address: { line1: "3 Mill Road", line2: null, city: null, state: null, zip: "20837" } }),
      ],
      new Map(),
    );
    expect(householdsOf(r, "fareharbor:x")).toEqual(householdsOf(r, "campminder:household:5:F1P1"));
    expect(householdsOf(r, "fareharbor:y")).not.toEqual(householdsOf(r, "campminder:household:5:F1P1"));
    expect(r.households.find((h) => h.householdId === householdsOf(r, "fareharbor:x")[0])!.label).toBe("Silva household");
  });

  it("don't grow past three last names", () => {
    const g = (hh: string, slot: string, first: string, last: string, phones: string[] = []) =>
      rec({ source: "campminder", sourceId: `household:${hh}:${slot}`, kind: "guardian", firstName: first, lastName: last, phones, sourceHouseholdId: hh });
    // Two households, each with two last names, sharing an Ames phone: joining them would make four.
    const r = buildMatches([g("1", "F1P1", "Kay", "Ames", ["202-555-0160"]), g("1", "F1P2", "Lou", "Bell"), g("2", "F1P1", "Max", "Ames", ["202-555-0160"]), g("2", "F1P2", "Ned", "Cruz"), g("2", "F2P1", "Oli", "Diaz")], new Map());
    expect(r.links.some((l) => l.rule === "household_phone" && l.reason === "too_many_last_names")).toBe(true);
    expect(r.households).toHaveLength(2);
  });
});

describe("ids that survive rebuilds", () => {
  it("stay the same when nothing changed", () => {
    const first = buildMatches(DEMO_CONTACTS, new Map());
    const second = buildMatches(DEMO_CONTACTS, previousFrom(first));
    expect(second.sourceRecords.map((r) => [r.personId, r.householdIds])).toEqual(first.sourceRecords.map((r) => [r.personId, r.householdIds]));
    expect(second.idChanges).toEqual([]);
  });

  it("keep the id with more history on a merge, and say which went where", () => {
    const a = rec({ sourceId: "a1", firstName: "Lee", lastName: "Park", emails: ["lee@example.com"] });
    const a2 = rec({ sourceId: "a2", firstName: "Lee", lastName: "Park", emails: ["lee@example.com"] });
    const b = rec({ sourceId: "b1", firstName: "Lee", lastName: "Park", phones: ["202-555-0144"] });
    const first = buildMatches([a, a2, b], new Map());
    const keep = personOf(first, "fareharbor:a1");
    const lose = personOf(first, "fareharbor:b1");
    expect(keep).not.toBe(lose);
    // Lee adds the phone to a booking: now one person.
    const second = buildMatches([a, { ...a2, phones: ["202-555-0144"] }, b], previousFrom(first));
    expect(personOf(second, "fareharbor:b1")).toBe(keep);
    expect(second.idChanges).toContainEqual({ kind: "person", oldId: lose, newId: keep, reason: "merged" });
  });

  it("let the larger part keep the id on a split", () => {
    const ids = stableIds([["x1", "x2"], ["x3"]], () => ["p_old"], "p_", "person");
    expect(ids.ids[0]).toBe("p_old");
    expect(ids.ids[1]).not.toBe("p_old");
    expect(ids.changes).toEqual([{ kind: "person", oldId: "p_old", newId: ids.ids[1], reason: "split" }]);
  });
});

describe("preview statistics", () => {
  it("count people per source and overlaps, numbers only", () => {
    const res = buildMatches(DEMO_CONTACTS, new Map());
    expect(stat(res, "overlap_people", "campminder+fareharbor")).toBe(1); // Alexandra
    expect(stat(res, "total", "records")).toBe(DEMO_CONTACTS.length);
    for (const s of res.stats) expect(typeof s.value).toBe("number");
    expect(JSON.stringify(res.stats)).not.toMatch(/example|Brightwater|555/);
  });
});

describe("HubSpot family links (PR 10b)", () => {
  const cm = (over: Partial<ContactRecord> & { sourceId: string }) => rec({ source: "campminder", sourceHouseholdId: "hh-1", lastName: "Smith", ...over });
  const hs = (over: Partial<ContactRecord> & { sourceId: string }) => rec({ source: "hubspot", ...over });
  const base = [
    cm({ sourceId: "cm-1", kind: "guardian", firstName: "Jane", emails: ["jane@example.com"] }),
    cm({ sourceId: "person:2", kind: "camper", firstName: "Samuel", birthYear: 2015 }),
    hs({ sourceId: "10", kind: "guardian", firstName: "Jane", lastName: "Smith", emails: ["jane@example.com"] }),
    hs({ sourceId: "11", kind: "participant", firstName: "Sammy", lastName: "Smith", birthYear: 2015 }),
    hs({ sourceId: "20", kind: "guardian", firstName: "Ola", lastName: "Nwosu", emails: ["ola@example.com"] }),
    hs({ sourceId: "21", kind: "participant", firstName: "Kemi", lastName: "Adeyemi" }),
  ];
  const links = [
    { parent: "hubspot:10", child: "hubspot:11" },
    { parent: "hubspot:20", child: "hubspot:21" },
  ];

  it("merges a HubSpot child with the one camper who fits, through the parent's Campminder household", () => {
    const res = buildMatches(base, new Map(), DEFAULT_SETTINGS, links);
    expect(personOf(res, "hubspot:11")).toBe(personOf(res, "campminder:person:2"));
    expect(res.people.find((p) => p.personId === personOf(res, "hubspot:11"))!.kind).toBe("camper");
    expect(res.links.some((l) => l.rule === "child_camper" && !l.blocked)).toBe(true);
    expect(stat(res, "person_links", "child_camper")).toBe(1);
  });

  it("doesn't merge a child whose birth year differs, or without links", () => {
    const older = base.map((r) => (r.sourceId === "11" ? { ...r, birthYear: 2013 } : r));
    expect(personOf(buildMatches(older, new Map(), DEFAULT_SETTINGS, links), "hubspot:11")).not.toBe(personOf(buildMatches(older, new Map(), DEFAULT_SETTINGS, links), "campminder:person:2"));
    const none = buildMatches(base, new Map());
    expect(personOf(none, "hubspot:11")).not.toBe(personOf(none, "campminder:person:2"));
    expect(none.familyLinks).toEqual([]);
  });

  it("doesn't pick between two campers who both fit", () => {
    const twins = [...base, cm({ sourceId: "person:3", kind: "camper", firstName: "Sam", birthYear: 2015 })];
    const res = buildMatches(twins, new Map(), DEFAULT_SETTINGS, links);
    expect(personOf(res, "hubspot:11")).not.toBe(personOf(res, "campminder:person:2"));
    expect(personOf(res, "hubspot:11")).not.toBe(personOf(res, "campminder:person:3"));
    expect(stat(res, "family_links", "child_camper_ambiguous")).toBe(1);
  });

  it("puts parent and child in one household whatever their last names", () => {
    const res = buildMatches(base, new Map(), DEFAULT_SETTINGS, links);
    expect(householdsOf(res, "hubspot:21")).toEqual(householdsOf(res, "hubspot:20"));
    expect(res.familyLinks.find((l) => l.parent === "hubspot:20")!.status).toBe("joined");
    expect(stat(res, "household_links", "household_parent")).toBeGreaterThanOrEqual(1);
  });

  it("guards a parent labelled for more than 10 children", () => {
    const kids = Array.from({ length: 11 }, (_, i) => hs({ sourceId: `3${i}`, kind: "participant", firstName: `Kid${i}`, lastName: `L${i}` }));
    const teacher = hs({ sourceId: "30x", kind: "guardian", firstName: "Pat", lastName: "Lee" });
    const res = buildMatches([...base, teacher, ...kids], new Map(), DEFAULT_SETTINGS, kids.map((k) => ({ parent: "hubspot:30x", child: `hubspot:${k.sourceId}` })));
    expect(res.familyLinks.every((l) => l.status === "guarded")).toBe(true);
    expect(householdsOf(res, "hubspot:30")).not.toEqual(householdsOf(res, "hubspot:30x"));
    expect(stat(res, "family_links", "guarded_parents")).toBe(1);
  });

  it("never joins past the last-name limit, and reports links to records not in the build", () => {
    const many = [
      ...base,
      hs({ sourceId: "40", kind: "guardian", firstName: "A", lastName: "One", phones: ["2025550199"] }),
      hs({ sourceId: "41", kind: "customer", firstName: "B", lastName: "One", phones: ["2025550199"] }),
      hs({ sourceId: "42", kind: "participant", firstName: "C", lastName: "Two" }),
      hs({ sourceId: "43", kind: "participant", firstName: "D", lastName: "Three" }),
      hs({ sourceId: "44", kind: "participant", firstName: "E", lastName: "Four" }),
    ];
    const fl = ["42", "43", "44", "99"].map((c) => ({ parent: "hubspot:40", child: `hubspot:${c}` }));
    const res = buildMatches(many, new Map(), DEFAULT_SETTINGS, fl);
    const by = (c: string) => res.familyLinks.find((l) => l.child === `hubspot:${c}`)!.status;
    expect([by("42"), by("43"), by("44")]).toEqual(["joined", "joined", "refused"]);
    expect(by("99")).toBe("missing");
  });
});
