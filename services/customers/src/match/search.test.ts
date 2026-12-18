import { describe, expect, it } from "vitest";
import { DEMO_CONTACTS } from "../demo.js";
import { buildMatches } from "./build.js";
import type { ContactRecord } from "../types.js";
import { keysMatch, parseSearch, searchKeys, type ParsedSearch } from "./search.js";

const res = buildMatches(DEMO_CONTACTS, new Map());
const parsed = (q: string): ParsedSearch => {
  const p = parseSearch(q);
  if (!p.ok) throw new Error(p.error);
  return p.search;
};
/** Last names of the people a search finds, sorted. */
const find = (q: string) => {
  const s = parsed(q);
  return res.people
    .filter((p) => keysMatch(s, res.searchKeys.filter((k) => k.personId === p.personId)))
    .map((p) => `${p.firstName} ${p.lastName}`)
    .sort();
};

describe("reading the search box", () => {
  it("tells email, phone, ZIP, street address and name apart", () => {
    expect(parsed("Alex.Brightwater+mhf@Example.com")).toEqual({ kind: "email", email: "alex.brightwater@example.com", prefix: "alexbrightwater" });
    expect(parsed("(202) 555-0101")).toEqual({ kind: "phone", phone: "+12025550101" });
    expect(parsed("+1 202 555 0101")).toEqual({ kind: "phone", phone: "+12025550101" });
    expect(parsed("20837")).toEqual({ kind: "zip", zip: "20837" });
    expect(parsed("20837-1234")).toEqual({ kind: "zip", zip: "20837" });
    expect(parsed("12 Heron Lane, Poolesville")).toEqual({ kind: "address", street: "12 HERON LN", unit: "" });
    expect(parsed("400 Elm St Apt 3B")).toEqual({ kind: "address", street: "400 ELM ST", unit: "3B" });
    expect(parsed("Brightwater, Alex")).toMatchObject({ kind: "name", last: "brightwater", either: false });
    expect(parsed("Lindqvist")).toMatchObject({ kind: "name", last: "lindqvist", either: true });
  });

  it("refuses what it can't read, in plain words", () => {
    for (const q of ["", "a", "x".repeat(201), "@", "ab@", "@example.com", "123", "2025550", "12", "!!"]) expect(parseSearch(q).ok).toBe(false);
    expect(parseSearch(42).ok).toBe(false);
  });
});

describe("search keys, normalized like matching", () => {
  it("finds by email match key (Gmail dots, +tags), whichever record had it", () => {
    expect(find("alex.brightwater@example.com")).toEqual(["Alexandra Brightwater"]);
    expect(find("ALEX.BRIGHTWATER+camp@example.com")).toEqual(["Alexandra Brightwater"]);
    expect(find("sam.achter.berg@gmail.com")).toEqual(["Samuel Achterberg"]);
    expect(find("nobody@example.com")).toEqual([]);
  });

  it("narrows by the start of an email as it's typed (live search)", () => {
    expect(parsed("alex.bri")).toEqual({ kind: "email", email: "", prefix: "alexbri" });
    expect(find("alex.bri")).toEqual(["Alexandra Brightwater"]);
    expect(find("alex.brightwater@exa")).toEqual(["Alexandra Brightwater"]);
    // A whole-looking address still finds the person while the last letter is missing.
    expect(find("alex.brightwater@example.co")).toEqual(["Alexandra Brightwater"]);
    // Gmail keys have no dots, so a dotted start still finds them.
    expect(find("sam.achter")).toEqual(["Samuel Achterberg"]);
    expect(find("nobody.here")).toEqual([]);
    // Phones with dots and initials stay what they were.
    expect(parsed("202.555.0102")).toMatchObject({ kind: "phone" });
    expect(parsed("J.R. Smith")).toMatchObject({ kind: "name" });
    expect(parsed("J.R.")).toMatchObject({ kind: "name" });
  });

  it("finds a last name of several words typed on its own (\"de la\", \"de la cruz\")", () => {
    const keys = searchKeys(
      [{ source: "campminder", sourceId: "x1", kind: "customer", firstName: "Maria", lastName: "de la Cruz", emails: [], phones: [], address: null } as unknown as ContactRecord],
      () => "p_1",
    );
    const hit = (q: string) => {
      const p = parseSearch(q);
      return p.ok && keysMatch(p.search, keys);
    };
    for (const q of ["de la", "De La Cruz", "de la cr", "cruz", "Maria Cruz", "Maria de la Cruz", "de la Cruz, Maria"]) expect(hit(q), q).toBe(true);
    for (const q of ["la de", "Maria Lopez", "de lo"]) expect(hit(q), q).toBe(false);
    // "Last, First": the first name isn't read as part of a last name.
    expect(parsed("de la Cruz, Maria")).toMatchObject({ wholeLast: "" });
  });

  it("asks to keep typing while a phone, ZIP or address is incomplete", () => {
    for (const q of ["301", "301-55", "2083", "12"]) expect(parseSearch(q)).toMatchObject({ ok: false, error: expect.stringMatching(/^Keep typing/) });
  });

  it("finds by phone in any format", () => {
    expect(find("202.555.0102")).toEqual(["Thomas Brightwater"]);
    // A shared family phone finds both people it links.
    expect(find("2025550121")).toEqual(["Erik Lindqvist", "Margaret Lindqvist"]);
  });

  it("finds by ZIP", () => {
    expect(find("20850")).toEqual(["Ada Okonkwo-Reyes", "Ngozi Okonkwo", "Priya Okonkwo"]);
  });

  it("finds by street, and by unit only when one is typed", () => {
    expect(find("12 Heron Ln.")).toEqual(["Alexandra Brightwater", "Juniper Brightwater", "Thomas Brightwater"]);
    expect(find("400 Elm Street")).toEqual(["Ada Okonkwo-Reyes", "Ngozi Okonkwo", "Priya Okonkwo"]);
    expect(find("400 Elm St #5C")).toEqual(["Priya Okonkwo"]);
    expect(find("400 Elm")).toEqual(["Ada Okonkwo-Reyes", "Ngozi Okonkwo", "Priya Okonkwo"]);
    expect(find("40 Elm St")).toEqual([]);
  });

  it("finds by name with nicknames, initials and the start of a last name", () => {
    expect(find("Tom Brightwater")).toEqual(["Thomas Brightwater"]);
    expect(find("Alex Brightwater")).toEqual(["Alexandra Brightwater"]);
    expect(find("J Brightwater")).toEqual(["Juniper Brightwater"]);
    expect(find("Brightwater, Juniper")).toEqual(["Juniper Brightwater"]);
    expect(find("Bright")).toEqual(["Alexandra Brightwater", "Juniper Brightwater", "Thomas Brightwater"]);
    expect(find("Reyes")).toEqual(["Ada Okonkwo-Reyes", "Mateo Reyes"]);
    expect(find("Okonkwo-Reyes")).toEqual(["Ada Okonkwo-Reyes"]);
    expect(find("Margaret")).toEqual(["Margaret Lindqvist"]);
    expect(find("Ada Smith")).toEqual([]);
  });
});
