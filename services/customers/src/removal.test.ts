import { describe, expect, it } from "vitest";
import { pseudonymize } from "../../connectors/src/core/privacy.js";
import { DEMO_CONTACTS } from "./demo.js";
import { keyedHash } from "./keyedHash.js";
import { emailRemovalHash, phoneRemovalHash, RemovalFilter, sourceRemovalHash } from "./removal.js";

const KEY = "k".repeat(64);

describe("keyed hash", () => {
  it("is the warehouse's hash, so links to the marts' hashed ids work", () => {
    for (const v of ["12345", " Jane@Example.com ", "hh-501"]) expect(keyedHash(v, KEY)).toBe(pseudonymize(v, KEY));
  });
  it("refuses a short key", () => {
    expect(() => keyedHash("x", "short")).toThrow();
  });
});

describe("removals", () => {
  it("hash identifiers after normalizing, so any spelling is caught", () => {
    expect(emailRemovalHash("Alex.Brightwater+mhf@EXAMPLE.com", KEY)).toBe(emailRemovalHash("alex.brightwater@example.com", KEY));
    expect(phoneRemovalHash("(202) 555-0102", KEY)).toBe(phoneRemovalHash("+12025550102", KEY));
    expect(emailRemovalHash("not an email", KEY)).toBeNull();
  });
  it("store no contact details", () => {
    const h = emailRemovalHash("alex.brightwater@example.com", KEY)!;
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain("brightwater");
  });
  it("drop every record carrying a removed email, phone or source id", () => {
    const filter = new RemovalFilter(
      [emailRemovalHash("alex.brightwater@example.com", KEY)!, phoneRemovalHash("202-555-0121", KEY)!, sourceRemovalHash("hubspot", "hs-4001", KEY)],
      KEY,
    );
    const { kept, dropped } = filter.apply(DEMO_CONTACTS);
    const gone = DEMO_CONTACTS.filter((r) => !kept.includes(r)).map((r) => r.sourceId);
    // Alex in Campminder and FareHarbor (+tag), both Lindqvists (shared phone), Sam in HubSpot.
    expect(gone.sort()).toEqual(["cm-1001", "cm-1201", "fh-9001", "fh-9101", "hs-4001"]);
    expect(dropped).toBe(5);
  });
});
