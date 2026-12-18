import type { HubspotCatalogRow } from "./api/store.js";
import type { FamilyLink } from "./match/build.js";
import type { HubspotCompany, HubspotLink, HubspotProgram } from "./sources/hubspot.js";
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
  { source: "campminder", sourceId: "person:1003", kind: "camper", firstName: "Juniper", lastName: "Brightwater", emails: [], phones: [], address: addr("12 Heron Lane"), sourceHouseholdId: "hh-501", birthYear: 2016 },
  { source: "fareharbor", sourceId: "fh-9001", kind: "customer", firstName: "Alex", lastName: "Brightwater", emails: ["alex.brightwater+mhf@example.com"], phones: [], address: null, emailConsent: true },
  { source: "shopify", sourceId: "sh-7001", kind: "customer", firstName: "Tom", lastName: "Brightwater", emails: [], phones: ["+1 202 555 0102"], address: addr("12 Heron Lane"), emailConsent: false },

  // Okonkwo-Reyes: a camper with two households (separated parents).
  { source: "campminder", sourceId: "cm-1101", kind: "guardian", firstName: "Ngozi", lastName: "Okonkwo", emails: ["ngozi.okonkwo@example.com"], phones: ["202-555-0111"], address: addr("400 Elm Street", "Apt 3B", "20850", "Rockville"), sourceHouseholdId: "hh-511" },
  { source: "campminder", sourceId: "cm-1102", kind: "guardian", firstName: "Mateo", lastName: "Reyes", emails: ["mateo.reyes@example.org"], phones: ["202-555-0112"], address: addr("77 Quarry Road", null, "20878", "Gaithersburg"), sourceHouseholdId: "hh-512" },
  { source: "campminder", sourceId: "person:1103", kind: "camper", firstName: "Ada", lastName: "Okonkwo-Reyes", emails: [], phones: [], address: addr("400 Elm Street", "Apt 3B", "20850", "Rockville"), sourceHouseholdId: "hh-511" },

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

/**
 * Made-up HubSpot families (PR 10b), kept apart from DEMO_CONTACTS so HubSpot's
 * preview has something to show: Juni is the Brightwaters' camper Juniper
 * (merged through her mother's Campminder household), the Delgados are new to
 * Calleva, and a teacher is labelled parent of a whole class (guarded).
 */
const HS_CLASS = Array.from({ length: 11 }, (_, i) => `hs-63${String(i).padStart(2, "0")}`);
export const DEMO_HUBSPOT: {
  records: ContactRecord[];
  familyLinks: FamilyLink[];
  links: HubspotLink[];
  companies: HubspotCompany[];
  programs: HubspotProgram[];
} = {
  records: [
    { source: "hubspot", sourceId: "hs-6001", kind: "guardian", firstName: "Alexandra", lastName: "Brightwater", emails: ["alex.brightwater@example.com"], phones: [], address: null, emailConsent: true, addedAt: "2026-05-02T14:00:00.000Z" },
    { source: "hubspot", sourceId: "hs-6002", kind: "participant", firstName: "Juni", lastName: "Brightwater", emails: [], phones: [], address: null, birthYear: 2016, addedAt: "2026-05-02T14:00:00.000Z" },
    { source: "hubspot", sourceId: "hs-6101", kind: "guardian", firstName: "Rosa", lastName: "Delgado", emails: ["rosa.delgado@example.net"], phones: ["202-555-0161"], address: null, emailConsent: false, addedAt: "2026-06-10T13:30:00.000Z" },
    { source: "hubspot", sourceId: "hs-6102", kind: "participant", firstName: "Tomas", lastName: "Delgado", emails: [], phones: [], address: null, birthYear: 2014, addedAt: "2026-06-10T13:30:00.000Z" },
    { source: "hubspot", sourceId: "hs-6300", kind: "guardian", firstName: "Pat", lastName: "Kowalski", emails: ["pat.kowalski@example-school.org"], phones: [], address: null },
    ...HS_CLASS.slice(1).map((id, i): ContactRecord => ({ source: "hubspot", sourceId: id, kind: "participant", firstName: `Student${i + 1}`, lastName: `Classmate${i + 1}`, emails: [], phones: [], address: null })),
    { source: "hubspot", sourceId: "hs-6401", kind: "org_contact", firstName: "Lena", lastName: "Fairbanks", emails: ["lena.fairbanks@example-school.org"], phones: [], address: null, jobTitle: "Science teacher" },
  ],
  familyLinks: [
    { parent: "hubspot:hs-6001", child: "hubspot:hs-6002" },
    { parent: "hubspot:hs-6101", child: "hubspot:hs-6102" },
    ...HS_CLASS.slice(1).map((id) => ({ parent: "hubspot:hs-6300", child: `hubspot:${id}` })),
    { parent: "hubspot:hs-6300", child: "hubspot:hs-6001" },
  ],
  links: [
    { contactId: "hs-6001", toType: "contact", toId: "hs-6002", relation: "parent_of", labelIds: ["USER_DEFINED:1"] },
    { contactId: "hs-6002", toType: "contact", toId: "hs-6001", relation: "child_of", labelIds: ["USER_DEFINED:1"] },
    { contactId: "hs-6101", toType: "contact", toId: "hs-6102", relation: "parent_of", labelIds: ["USER_DEFINED:1"] },
    { contactId: "hs-6102", toType: "contact", toId: "hs-6101", relation: "child_of", labelIds: ["USER_DEFINED:1"] },
    { contactId: "hs-6002", toType: "deal", toId: "d-801", relation: "program", labelIds: [] },
    { contactId: "hs-6001", toType: "deal", toId: "d-801", relation: "signer_only", labelIds: ["USER_DEFINED:9"] },
    { contactId: "hs-6102", toType: "deal", toId: "d-802", relation: "program", labelIds: [] },
    { contactId: "hs-6101", toType: "deal", toId: "d-802", relation: "signer_only", labelIds: ["USER_DEFINED:9"] },
    { contactId: "hs-6401", toType: "company", toId: "c-901", relation: "company", labelIds: [] },
    { contactId: "hs-6401", toType: "deal", toId: "d-803", relation: "program", labelIds: [] },
  ],
  companies: [{ companyId: "c-901", name: "Example Elementary School" }],
  programs: [
    { dealId: "d-801", name: "Spring Pond Study", date: "2026-05-16", pipeline: "programs" },
    { dealId: "d-802", name: "Summer Bird Walk", date: "2026-06-20", pipeline: "programs" },
    { dealId: "d-803", name: "Grade 4 Field Trip", date: "2026-10-08", pipeline: "schools" },
  ],
};

/**
 * Made-up mart rows for the demo warehouse, as marts.fct_campminder_enrollments
 * (keyed by the camper's PersonID, hashed when read) and
 * marts.fct_fareharbor_bookings would give them. Some don't count (cancelled,
 * waitlisted) and some belong to nobody in DEMO_CONTACTS.
 */
export const DEMO_CAMP_SESSIONS: Array<{ personId: string; season: number; businessLine: string; statusCode: string }> = [
  // Juniper Brightwater: 3 sessions in 2025 (one more cancelled), 2 in 2026, and a school-year program.
  ...[1, 2, 3].map(() => ({ personId: "1003", season: 2025, businessLine: "camp", statusCode: "EN" })),
  { personId: "1003", season: 2025, businessLine: "camp", statusCode: "CN" },
  ...[1, 2].map(() => ({ personId: "1003", season: 2026, businessLine: "camp", statusCode: "EN" })),
  { personId: "1003", season: 2026, businessLine: "school_year", statusCode: "EN" },
  // Ada Okonkwo-Reyes (two homes): 2 sessions in 2026, one waitlisted.
  ...[1, 2].map(() => ({ personId: "1103", season: 2026, businessLine: "camp", statusCode: "EN" })),
  { personId: "1103", season: 2026, businessLine: "camp", statusCode: "WL" },
  // A camper with no contact record.
  ...[1, 2, 3, 4].map(() => ({ personId: "9999", season: 2026, businessLine: "camp", statusCode: "EN" })),
];
export const DEMO_BOOKINGS: Array<{ bookingUuid: string; serviceYear: number; businessLine: string; guests: number; status: string; item: string; breakdown: string | null; revenue: number | null }> = [
  { bookingUuid: "fh-9001", serviceYear: 2025, businessLine: "haunted_forest", guests: 4, status: "booked", item: "Haunted Forest Friday", breakdown: "2 Adult, 2 Child", revenue: 120 },
  { bookingUuid: "fh-9101", serviceYear: 2026, businessLine: "river_school", guests: 2, status: "booked", item: "Kayak Tour", breakdown: "2 Adult", revenue: 98.5 },
  { bookingUuid: "fh-9201", serviceYear: 2024, businessLine: "events", guests: 0, status: "cancelled", item: "Fall Festival", breakdown: "1 Adult, 3 Child", revenue: 0 },
  { bookingUuid: "fh-0000", serviceYear: 2026, businessLine: "events", guests: 6, status: "booked", item: "Fall Festival", breakdown: "6 Adult", revenue: 150 },
];

/**
 * What Campminder says about each demo camper and home, per season (PR 7b):
 * added to every session of that camper and season.
 */
export const DEMO_CAMPER_FACTS: Record<string, { gender: string; school: Record<number, string>; schoolGrade: Record<number, string>; homeLat: number; homeLon: number; occupations: string[]; heardAbout: string | null }> = {
  "1003": { gender: "F", school: { 2025: "Poolesville Elementary", 2026: "Poolesville Elem" }, schoolGrade: { 2025: "3", 2026: "4" }, homeLat: 39.14713, homeLon: -77.41022, occupations: ["Education", "Legal"], heardAbout: "Web Search" },
  "1103": { gender: "F", school: { 2026: "Ritchie Park ES" }, schoolGrade: { 2026: "5" }, homeLat: 39.08377, homeLon: -77.15291, occupations: ["Healthcare"], heardAbout: "Current Camper Family" },
  "9999": { gender: "M", school: { 2026: "Somewhere Middle" }, schoolGrade: { 2026: "7" }, homeLat: 39.0, homeLon: -77.0, occupations: [], heardAbout: null },
};

/**
 * Made-up charges of Campminder's Financial report (debits), as
 * marts.fct_campminder_transactions would give them; with DEMO_CREDITS, the
 * Money tab's lines. Payments are never shown.
 */
export const DEMO_CHARGES: Array<{ personId: string; season: number; category: string; item: string; sessionName: string | null; amount: number }> = [
  ...[1, 2, 3].map((w) => ({ personId: "1003", season: 2025, category: "Summer Camp", item: `Week ${w} Tuition`, sessionName: `Farm Week ${w}`, amount: 450 })),
  ...[1, 2].map((w) => ({ personId: "1003", season: 2026, category: "Summer Camp", item: `Week ${w} Tuition`, sessionName: `Farm Week ${w}`, amount: 475 })),
  { personId: "1003", season: 2026, category: "School Year", item: "Saturday Explorers", sessionName: "Saturday Explorers", amount: 600 },
  ...[1, 2].map((w) => ({ personId: "1103", season: 2026, category: "Summer Camp", item: `Week ${w} Tuition`, sessionName: `Farm Week ${w}`, amount: 475 })),
  { personId: "1103", season: 2026, category: "Summer Camp", item: "Gear Bag", sessionName: null, amount: 35 },
  { personId: "9999", season: 2026, category: "Summer Camp", item: "Week 1 Tuition", sessionName: "Farm Week 1", amount: 475 },
];

/**
 * Made-up lines of Campminder's Financial report (credits only), as
 * marts.fct_campminder_transactions would give them: keyed by the camper's
 * PersonID (hashed when read). Amounts are Campminder's signs: credits
 * negative. Some are reversed, one is the reversal itself, one belongs to
 * nobody in DEMO_CONTACTS.
 */
export const DEMO_CREDITS: Array<{ personId: string | null; season: number; type: string; category: string | null; item: string | null; amount: number; isReversed: boolean; isReversal: boolean }> = [
  // Juniper Brightwater: aid in 2025 (one line later reversed, and its reversal), an early-bird discount.
  { personId: "1003", season: 2025, type: "credit", category: "Financial Aid", item: "Camp Scholarship", amount: -400, isReversed: false, isReversal: false },
  { personId: "1003", season: 2025, type: "credit", category: "Financial Aid", item: "Camp Scholarship", amount: -150, isReversed: true, isReversal: false },
  { personId: "1003", season: 2025, type: "credit", category: "Financial Aid", item: "Camp Scholarship", amount: 150, isReversed: false, isReversal: true },
  { personId: "1003", season: 2026, type: "credit", category: "Summer Camp", item: "Early Bird Discount", amount: -50, isReversed: false, isReversal: false },
  // Ada Okonkwo-Reyes (two homes): a campership line item under Summer Camp.
  { personId: "1103", season: 2026, type: "credit", category: "Summer Camp", item: "Campership", amount: -300.5, isReversed: false, isReversal: false },
  // A payment is never aid, whatever its category.
  { personId: "1103", season: 2026, type: "payment", category: "Financial Aid", item: null, amount: -999, isReversed: false, isReversal: false },
  // A camper with no contact record.
  { personId: "9999", season: 2026, type: "credit", category: "Financial Aid", item: "Camp Scholarship", amount: -200, isReversed: false, isReversal: false },
];

/** Every name, email and phone in the demo data, for checking logs never contain them. */
export function demoSecrets(): string[] {
  const out = new Set<string>();
  for (const r of [...DEMO_CONTACTS, ...DEMO_HUBSPOT.records]) {
    for (const v of [r.firstName, r.lastName, ...r.emails, ...r.phones, r.address?.line1, r.jobTitle]) if (v) out.add(v);
    for (const p of r.phones) out.add(p.replace(/\D/g, "").slice(-10));
  }
  for (const v of [...DEMO_HUBSPOT.companies.map((c) => c.name), ...DEMO_HUBSPOT.programs.map((p) => p.name)]) if (v) out.add(v);
  return [...out];
}

/** Made-up HubSpot lists for the local demo's Settings → HubSpot (PR 10): property names and labels, never people. */
const cat = (kind: string, name: string, label: string | null, extra: Partial<HubspotCatalogRow> = {}): HubspotCatalogRow => ({
  kind, name, label, fieldType: null, choiceValues: [], choiceLabels: [], n: null, readAt: "2026-12-18T12:50:00Z", ...extra,
});
export const DEMO_HUBSPOT_CATALOG: HubspotCatalogRow[] = [
  cat("contact_property", "contact_type", "Contact type", { fieldType: "enumeration", choiceValues: ["Waiver Submission", "School Staff", "Vendor"], choiceLabels: ["Waiver Submission", "School Staff", "Vendor"] }),
  cat("contact_property", "marketing_ok", "Marketing OK?", { fieldType: "enumeration", choiceValues: ["Yes", "No"], choiceLabels: ["Yes", "No"] }),
  cat("contact_property", "jobtitle", "Job Title", { fieldType: "string" }),
  cat("contact_property", "date_of_birth", "Date of birth", { fieldType: "date" }),
  cat("deal_property", "start_datetime", "Program start", { fieldType: "datetime" }),
  cat("contact_label", "USER_DEFINED:11", "Child"),
  cat("contact_label", "USER_DEFINED:12", "Parent/Guardian"),
  cat("contact_label", "USER_DEFINED:13", "Emergency contact"),
  cat("deal_label", "USER_DEFINED:21", "Waiver Signer Only"),
  ...Object.entries({ contacts: 1240, kept: 1228, participant: 410, guardian: 380, org_contact: 160, customer: 278, programs: 96, parent_links: 371, marketing_no: 85 }).map(([name, n]) => cat("count", name, null, { n })),
  ...Object.entries({ "Waiver Submission": 790, "School Staff": 160, Vendor: 12, "(blank)": 278 }).map(([name, n]) => cat("type_count", name, null, { n })),
];
