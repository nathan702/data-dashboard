import type { ContactRecord } from "./types.js";

/**
 * Made-up people for tests and the in-memory demo. No real data ever goes in
 * the repository: emails use the reserved example.com / example.org domains,
 * phones the fictional 202-555-0100…0199 range, and streets are invented.
 * Each household exercises a matching case from CUSTOMER_DATABASE.md 4.
 */
const addr = (line1: string, line2: string | null = null, zip = "20837", city = "Poolesville", state = "MD") => ({ line1, line2, city, state, zip });

export const DEMO_CONTACTS: ContactRecord[] = [
  // Brightwater: two parents, a camper, the same people in FareHarbor and Shopify.
  { source: "campminder", sourceId: "cm-1001", kind: "guardian", firstName: "Alexandra", lastName: "Brightwater", emails: ["Alex.Brightwater@example.com"], phones: ["(202) 555-0101"], address: addr("12 Heron Lane"), sourceHouseholdId: "hh-501" },
  { source: "campminder", sourceId: "cm-1002", kind: "guardian", firstName: "Thomas", lastName: "Brightwater", emails: ["tom.b@example.org"], phones: ["202-555-0102"], address: addr("12 Heron Ln."), sourceHouseholdId: "hh-501" },
  { source: "campminder", sourceId: "cm-1003", kind: "camper", firstName: "Juniper", lastName: "Brightwater", emails: [], phones: [], address: addr("12 Heron Lane"), sourceHouseholdId: "hh-501" },
  { source: "fareharbor", sourceId: "fh-9001", kind: "customer", firstName: "Alex", lastName: "Brightwater", emails: ["alex.brightwater+mhf@example.com"], phones: [], address: null, emailConsent: true },
  { source: "shopify", sourceId: "sh-7001", kind: "customer", firstName: "Tom", lastName: "Brightwater", emails: [], phones: ["+1 202 555 0102"], address: addr("12 Heron Lane"), emailConsent: false },

  // Okonkwo-Reyes: a camper with two households (separated parents).
  { source: "campminder", sourceId: "cm-1101", kind: "guardian", firstName: "Ngozi", lastName: "Okonkwo", emails: ["ngozi.okonkwo@example.com"], phones: ["202-555-0111"], address: addr("400 Elm Street", "Apt 3B", "20850", "Rockville"), sourceHouseholdId: "hh-511" },
  { source: "campminder", sourceId: "cm-1102", kind: "guardian", firstName: "Mateo", lastName: "Reyes", emails: ["mateo.reyes@example.org"], phones: ["202-555-0112"], address: addr("77 Quarry Road", null, "20878", "Gaithersburg"), sourceHouseholdId: "hh-512" },
  { source: "campminder", sourceId: "cm-1103", kind: "camper", firstName: "Ada", lastName: "Okonkwo-Reyes", emails: [], phones: [], address: addr("400 Elm Street", "Apt 3B", "20850", "Rockville"), sourceHouseholdId: "hh-511" },

  // Same building, different apartments: must NOT become one household.
  { source: "square", sourceId: "sq-3001", kind: "customer", firstName: "Priya", lastName: "Okonkwo", emails: ["priya.o@example.net"], phones: [], address: addr("400 Elm St", "Apartment 5C", "20850", "Rockville") },

  // A shared family phone: links the household, not the person.
  { source: "campminder", sourceId: "cm-1201", kind: "guardian", firstName: "Margaret", lastName: "Lindqvist", emails: ["lindqvist.family@example.com"], phones: ["202-555-0121"], address: addr("9 Orchard Way", null, "20842", "Dickerson"), sourceHouseholdId: "hh-521" },
  { source: "fareharbor", sourceId: "fh-9101", kind: "customer", firstName: "Erik", lastName: "Lindqvist", emails: ["erik.l@example.com"], phones: ["202.555.0121"], address: null, emailConsent: true },

  // Gmail dots and a nickname: the same person.
  { source: "hubspot", sourceId: "hs-4001", kind: "participant", firstName: "Samuel", lastName: "Achterberg", emails: ["sam.achterberg@gmail.com"], phones: [], address: null },
  { source: "fareharbor", sourceId: "fh-9201", kind: "customer", firstName: "Sam", lastName: "Achterberg", emails: ["samachterberg@googlemail.com"], phones: [], address: null, emailConsent: false },

  // A school's office address and phone: shared by unrelated people, must not merge them.
  { source: "hubspot", sourceId: "hs-4101", kind: "org_contact", firstName: "Dana", lastName: "Whitlock", emails: ["office@example-school.org"], phones: ["202-555-0190"], address: addr("1 School House Road", null, "20837") },
  { source: "hubspot", sourceId: "hs-4102", kind: "org_contact", firstName: "Lee", lastName: "Marchetti", emails: ["office@example-school.org"], phones: ["202-555-0190"], address: addr("1 School House Road", null, "20837") },
];

/** Every name, email and phone in the demo data, for checking logs never contain them. */
export function demoSecrets(): string[] {
  const out = new Set<string>();
  for (const r of DEMO_CONTACTS) {
    for (const v of [r.firstName, r.lastName, ...r.emails, ...r.phones, r.address?.line1]) if (v) out.add(v);
    for (const p of r.phones) out.add(p.replace(/\D/g, "").slice(-10));
  }
  return [...out];
}
