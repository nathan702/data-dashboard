import { describe, expect, it } from "vitest";
import { isRoleAddress, normalizeEmail } from "./email.js";
import { normalizePhone } from "./phone.js";
import { firstNamesCompatible, lastNamesMatch, nameKey, splitFullName, tidyName } from "./name.js";
import { normalizeAddress } from "./address.js";

describe("emails", () => {
  it("lowercases and trims for storage", () => {
    expect(normalizeEmail("  Jane.Doe@Example.COM ")?.email).toBe("jane.doe@example.com");
  });
  it("drops +tags for matching but keeps the address as given", () => {
    const e = normalizeEmail("jane+camp@example.com")!;
    expect(e.email).toBe("jane+camp@example.com");
    expect(e.matchKey).toBe("jane@example.com");
  });
  it("ignores dots only for Gmail, and treats googlemail as gmail", () => {
    expect(normalizeEmail("j.a.n.e@googlemail.com")?.matchKey).toBe("jane@gmail.com");
    expect(normalizeEmail("j.ane@example.com")?.matchKey).toBe("j.ane@example.com");
  });
  it("refuses things that aren't addresses", () => {
    for (const v of ["", "none", "jane@", "@example.com", "jane doe@example.com", null]) expect(normalizeEmail(v)).toBeNull();
  });
  it("spots shared office addresses", () => {
    expect(isRoleAddress(normalizeEmail("Office@example-school.org")!)).toBe(true);
    expect(isRoleAddress(normalizeEmail("dana@example-school.org")!)).toBe(false);
  });
});

describe("phones", () => {
  it("formats US numbers as E.164 however they're written", () => {
    for (const v of ["(202) 555-0101", "202.555.0101", "1-202-555-0101", "+1 202 555 0101", "2025550101 ext. 12", "202-555-0101 x3"]) {
      expect(normalizePhone(v)).toBe("+12025550101");
    }
  });
  it("keeps other countries' codes", () => {
    expect(normalizePhone("+44 20 7946 0018")).toBe("+442079460018");
    expect(normalizePhone("0044 20 7946 0018")).toBe("+442079460018");
  });
  it("refuses impossible numbers", () => {
    for (const v of ["555-0101", "000-000-0000", "123-456-7890", "202-055-0101", "n/a", ""]) expect(normalizePhone(v)).toBeNull();
  });
});

describe("names", () => {
  it("compares without case, accents or punctuation", () => {
    expect(nameKey("  José-María  O'Neil ")).toBe("josemaria oneil");
  });
  it("title-cases names typed in one case only", () => {
    expect(tidyName("JANE")).toBe("Jane");
    expect(tidyName("mary-kate o'neil")).toBe("Mary-Kate O'Neil");
    expect(tidyName("McKenzie")).toBe("McKenzie");
  });
  it("splits a single name field", () => {
    expect(splitFullName("Dr. Jane Q. Smith Jr.")).toEqual({ firstName: "Jane", lastName: "Smith" });
    expect(splitFullName("Smith, Jane")).toEqual({ firstName: "Jane", lastName: "Smith" });
    expect(splitFullName("Cher")).toEqual({ firstName: "Cher", lastName: null });
    expect(splitFullName("  ")).toEqual({ firstName: null, lastName: null });
  });
  it("matches first names by nickname, initial or a long enough start", () => {
    expect(firstNamesCompatible("Tom", "Thomas")).toBe(true);
    expect(firstNamesCompatible("Liz", "Elizabeth")).toBe(true);
    expect(firstNamesCompatible("J", "Jane")).toBe(true);
    expect(firstNamesCompatible("Alex", "Alexandra")).toBe(true);
    expect(firstNamesCompatible("Erik", "Margaret")).toBe(false);
    expect(firstNamesCompatible("Jo", "Joseph")).toBe(false);
    expect(firstNamesCompatible("Nathan", "Jonathan")).toBe(false);
    expect(firstNamesCompatible(null, "Jane")).toBe(false);
  });
  it("matches last names on any shared word", () => {
    expect(lastNamesMatch("Okonkwo-Reyes", "Okonkwo")).toBe(false); // hyphenated names are one word
    expect(lastNamesMatch("Garcia Lopez", "Lopez")).toBe(true);
    expect(lastNamesMatch("Smith", "Smyth")).toBe(false);
  });
});

describe("addresses", () => {
  const a = (line1: string, line2: string | null = null, zip: string | null = "20850", city: string | null = "Rockville", state: string | null = "MD") =>
    normalizeAddress({ line1, line2, city, state, zip });

  it("uses USPS abbreviations for suffixes and directions", () => {
    expect(a("123 North Main Street")?.street).toBe("123 N MAIN ST");
    expect(a("45 Elm Avenue Northwest")?.street).toBe("45 ELM AVE NW");
    expect(a("12 Heron Ln.")?.matchKey).toBe(a("12 heron lane")?.matchKey);
  });
  it("finds the unit on either line, in any common form", () => {
    expect(a("400 Elm St Apt 3B")?.unit).toBe("APT 3B");
    expect(a("400 Elm St", "Apartment 3B")?.unit).toBe("APT 3B");
    expect(a("400 Elm St #3B")?.unit).toBe("# 3B");
    expect(a("400 Elm St", "3B")?.unit).toBe("3B");
  });
  it("matches the same unit written differently", () => {
    expect(a("400 Elm St Apt 3B")?.matchKey).toBe(a("400 Elm Street", "#3B")?.matchKey);
    expect(a("400 Elm St Unit 3B")?.matchKey).toBe(a("400 Elm St", "Apt. 3B")?.matchKey);
  });
  it("never matches different units, or a unit with no unit", () => {
    expect(a("400 Elm St Apt 3B")?.matchKey).not.toBe(a("400 Elm St Apt 5C")?.matchKey);
    expect(a("400 Elm St Apt 3B")?.matchKey).not.toBe(a("400 Elm St")?.matchKey);
  });
  it("standardizes PO boxes, states and ZIP+4", () => {
    const p = normalizeAddress({ line1: "P.O. Box 12", line2: null, city: "Poolesville", state: "Maryland", zip: "20837-1234" })!;
    expect(p.street).toBe("PO BOX 12");
    expect(p.state).toBe("MD");
    expect(p.zip).toBe("20837");
  });
  it("needs a street and a ZIP or a city and state", () => {
    expect(a("", null)).toBeNull();
    expect(a("1 Main St", null, null, null, null)).toBeNull();
    expect(a("1 Main St", null, null, "Rockville", "MD")?.matchKey).toBe("1 MAIN ST||ROCKVILLE|MD");
  });
});
