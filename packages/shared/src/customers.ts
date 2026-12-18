import { z } from "zod";

/**
 * The customer database's API (customers-api) and its screens: types and
 * plain-language labels shared by both. docs/CUSTOMER_DATABASE.md.
 */

/** Admins have the sensitive level too; sensitive people are viewers too. */
export type CustomerAccessLevel = "viewer" | "sensitive" | "admin";

/** Firestore config/customerAccess. An empty list means nobody (unlike the dashboard's). */
export interface CustomerAccessList {
  viewers: string[];
  sensitive: string[];
  admins: string[];
}

const emailList = z.array(z.string().trim().toLowerCase().max(200)).max(200);
export const customerAccessListSchema = z.object({ viewers: emailList, sensitive: emailList, admins: emailList });

export interface CustomersMeResponse {
  email: string;
  /** null: signed in, but not on the customer access list. */
  level: CustomerAccessLevel | null;
}

export interface CustomerAccessResponse extends CustomerAccessList {
  /** Domains an email must belong to. */
  allowedDomains: string[];
}

export const PREVIEW_VIEWS = ["largest_people", "largest_households", "overlap", "kept_apart", "guarded", "id_changes"] as const;
export type PreviewView = (typeof PREVIEW_VIEWS)[number];
export const isPreviewView = (v: unknown): v is PreviewView => typeof v === "string" && (PREVIEW_VIEWS as readonly string[]).includes(v);

export const PREVIEW_VIEW_INFO: Record<PreviewView, { label: string; description: string }> = {
  largest_people: { label: "Largest people", description: "People made from the most source records. Check these weren't joined by mistake." },
  largest_households: { label: "Largest households", description: "Households with the most members." },
  overlap: { label: "In both sources", description: "People found in more than one source, for example a camp parent who also booked on FareHarbor." },
  kept_apart: { label: "Kept apart", description: "Records that share an email, phone or address but were not joined, and why." },
  guarded: { label: "Left out of matching", description: "Emails, phones and addresses shared by more than 3 last names (schools, offices, shared lines). They don't join anyone." },
  id_changes: { label: "Id changes", description: "People and households whose id changed when records were joined or split." },
};

export const MATCH_RULE_LABELS: Record<string, string> = {
  email: "Same email",
  phone_name: "Same phone and first name",
  address_name: "Same address, last name and first name",
  household_address: "Household: same address and last name",
  household_phone: "Household: shared phone, same last name",
  household_email: "Household: email shared by different first names",
};

export const KEPT_APART_REASON_LABELS: Record<string, string> = {
  different_first_names: "First names don't match",
  different_last_names: "Last names don't match",
  missing_name: "A first name is missing",
  too_many_last_names: "Would give a household more than 3 last names",
};

export const SOURCE_LABELS: Record<string, string> = {
  campminder: "Campminder",
  fareharbor: "FareHarbor",
  hubspot: "HubSpot",
  shopify: "Shopify",
  square: "Square",
};

export const PERSON_KIND_LABELS: Record<string, string> = {
  guardian: "Parent / guardian",
  camper: "Camper",
  customer: "Customer",
  participant: "Participant",
  org_contact: "Organization contact",
};

export interface PreviewStat {
  metric: string;
  dimension: string;
  value: number;
}

export interface PreviewSummary {
  /** When the latest build finished; null before the first build. */
  builtAt: string | null;
  stats: PreviewStat[];
}

export interface PreviewAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

export interface PreviewPersonRow {
  personId: string;
  kind: string;
  firstName: string | null;
  lastName: string | null;
  emails: string[];
  phones: string[];
  sources: string[];
  recordCount: number;
  householdCount: number;
}

export interface PreviewHouseholdRow {
  householdId: string;
  label: string;
  city: string | null;
  state: string | null;
  zip: string | null;
  memberCount: number;
  camperCount: number;
  guardianCount: number;
  campminderHouseholdIds: string[];
}

export interface PreviewLinkSide {
  /** source:source_id */
  record: string;
  source: string;
  firstName: string | null;
  lastName: string | null;
  personId: string | null;
}

export interface PreviewLinkRow {
  rule: string;
  blocked: boolean;
  reason: string | null;
  a: PreviewLinkSide;
  b: PreviewLinkSide;
}

export interface PreviewGuardRow {
  kind: string;
  value: string;
  lastNames: number;
  records: number;
}

export interface PreviewIdChangeRow {
  changedAt: string | null;
  kind: string;
  oldId: string;
  newId: string;
  reason: string;
}

interface PageInfo {
  page: number;
  pageSize: number;
  total: number;
}
export type PreviewListResponse = PageInfo &
  (
    | { view: "largest_people" | "overlap"; rows: PreviewPersonRow[] }
    | { view: "largest_households"; rows: PreviewHouseholdRow[] }
    | { view: "kept_apart"; rows: PreviewLinkRow[] }
    | { view: "guarded"; rows: PreviewGuardRow[] }
    | { view: "id_changes"; rows: PreviewIdChangeRow[] }
  );

export interface PreviewSourceRecord {
  record: string;
  source: string;
  sourceId: string;
  kind: string;
  personId: string;
  firstName: string | null;
  lastName: string | null;
  emails: string[];
  phones: string[];
  /** Standardized street|unit|ZIP, as matching saw it. */
  addressKey: string | null;
  /** Identifiers of this record left out of matching. */
  guarded: number;
}

export interface PreviewPersonDetail {
  person: PreviewPersonRow & { address: PreviewAddress | null; birthYear: number | null; emailConsent: boolean | null };
  households: Array<{ householdId: string; label: string; memberCount: number }>;
  records: PreviewSourceRecord[];
  /** Links made and refused between this person's records and any other. */
  links: PreviewLinkRow[];
  idChanges: PreviewIdChangeRow[];
}

export interface PreviewHouseholdDetail {
  household: PreviewHouseholdRow & { address: PreviewAddress | null };
  members: Array<{ personId: string; role: string; kind: string; firstName: string | null; lastName: string | null; sources: string[]; recordCount: number }>;
  records: PreviewSourceRecord[];
  /** Household links made and refused that involve its members' records. */
  links: PreviewLinkRow[];
}

export const PREVIEW_PAGE_SIZE = 50;

// ---- Search, person and household pages (viewers and up; PR 7) ----

/** What one search box was read as. The access log keeps this and the result count, never the text. */
export const CRM_SEARCH_KINDS = ["email", "phone", "zip", "address", "name"] as const;
export type CrmSearchKind = (typeof CRM_SEARCH_KINDS)[number];
export const CRM_SEARCH_KIND_LABELS: Record<CrmSearchKind, string> = {
  email: "email",
  phone: "phone number",
  zip: "ZIP",
  address: "street address",
  name: "name",
};
/** At most this many people per search. */
export const CRM_SEARCH_LIMIT = 50;

export interface CrmHouseholdRef {
  householdId: string;
  label: string;
  /** This person's role in it: camper, guardian or other. */
  role: string;
}

export interface CrmSearchPerson {
  personId: string;
  kind: string;
  firstName: string | null;
  lastName: string | null;
  /** Campers only. */
  birthYear: number | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  sources: string[];
  households: CrmHouseholdRef[];
}

export interface CrmSearchResponse {
  kind: CrmSearchKind;
  /** People found; at most CRM_SEARCH_LIMIT are listed. */
  total: number;
  people: CrmSearchPerson[];
}

/** Activity per season and business line, from the marts (the build joins it in). */
export interface CrmActivityRow {
  season: number;
  businessLine: string;
  /** Enrolled camp sessions (Campminder). */
  campSessions: number;
  /** Households only: campers with an enrolled session. */
  campers?: number;
  /** FareHarbor bookings, not counting cancelled ones. */
  bookings: number;
  /** Guests on those bookings. */
  guests: number;
}

export interface CrmPersonDetail {
  person: {
    personId: string;
    kind: string;
    firstName: string | null;
    lastName: string | null;
    /** Empty for campers: they're shown by name and birth year only. */
    emails: string[];
    phones: string[];
    address: PreviewAddress | null;
    birthYear: number | null;
    emailConsent: boolean | null;
    sources: string[];
  };
  households: Array<CrmHouseholdRef & { memberCount: number }>;
  activity: CrmActivityRow[];
}

export interface CrmMember {
  personId: string;
  role: string;
  kind: string;
  firstName: string | null;
  lastName: string | null;
  /** Campers only. */
  birthYear: number | null;
  /** Empty for campers. */
  emails: string[];
  phones: string[];
  sources: string[];
}

export interface CrmHouseholdDetail {
  household: {
    householdId: string;
    label: string;
    address: PreviewAddress | null;
    memberCount: number;
    camperCount: number;
    guardianCount: number;
    /** First and latest season with any activity; null when none. */
    firstSeason: number | null;
    latestSeason: number | null;
  };
  members: CrmMember[];
  activity: CrmActivityRow[];
}

// ---- Notes, financial aid, removal (PR 8) ----

/** Notes and financial aid need the sensitive level (admins have it); viewers never receive them. */
export const NOTE_MAX_LENGTH = 2000;
export const NOTE_TARGET_KINDS = ["person", "household"] as const;
export type NoteTargetKind = (typeof NOTE_TARGET_KINDS)[number];

export interface CrmNoteVersion {
  /** The text before an edit; kept 30 days, then BigQuery deletes it. */
  body: string;
  writtenBy: string | null;
  writtenAt: string | null;
  replacedAt: string;
}

export interface CrmNote {
  noteId: string;
  targetKind: NoteTargetKind;
  /** The person or household id when the note was written (ids can change when the build re-matches). */
  targetId: string;
  body: string;
  createdBy: string | null;
  createdAt: string | null;
  editedBy: string | null;
  editedAt: string | null;
  /** Earlier text, newest first. */
  versions: CrmNoteVersion[];
}

export interface CrmNotesResponse {
  notes: CrmNote[];
}

/** Remove's reasons: a fixed list, never free text. */
export const REMOVAL_REASONS = ["requested", "duplicate_or_test", "other"] as const;
export type RemovalReason = (typeof REMOVAL_REASONS)[number];
export const REMOVAL_REASON_LABELS: Record<RemovalReason, string> = {
  requested: "Requested by the person",
  duplicate_or_test: "Duplicate or test record",
  other: "Other",
};
export const isRemovalReason = (v: unknown): v is RemovalReason => typeof v === "string" && (REMOVAL_REASONS as readonly string[]).includes(v);

export interface CrmRemoveResponse {
  removalId: string;
  /** Source systems that still hold the person: the database can't delete there. */
  sources: string[];
  /** Identifiers (source records, emails, phones) stored as keyed hashes. */
  identifiers: number;
  /** Emails and phones left out because another person has them too. */
  skippedShared: number;
  notesDeleted: number;
}

export interface CrmRemovalRow {
  removalId: string;
  removedAt: string | null;
  removedBy: string | null;
  reason: string | null;
  sources: string[];
  identifiers: number;
}

export interface CrmRemovalsResponse {
  removals: CrmRemovalRow[];
}

/** Financial aid per household and season (sensitive level). */
export interface CrmAidRow {
  season: number;
  aid: boolean;
  /** Dollars: the matching credits, reversed ones left out. */
  amount: number;
  lines: number;
}

export interface CrmAidResponse {
  rows: CrmAidRow[];
}

export const AID_RULE_KINDS = ["category", "item"] as const;
export type AidRuleKind = (typeof AID_RULE_KINDS)[number];
export const AID_RULE_KIND_LABELS: Record<AidRuleKind, string> = { category: "Financial category", item: "Line item" };

export interface AidRule {
  kind: AidRuleKind;
  value: string;
}

export const aidRulesSchema = z.object({
  rules: z
    .array(z.object({ kind: z.enum(AID_RULE_KINDS), value: z.string().trim().min(1).max(200) }))
    .max(500),
});

/** A credit category or line item in Campminder's Financial report (the build counts them). */
export interface AidCandidate {
  kind: AidRuleKind;
  value: string;
  lines: number;
  /** Dollars, reversed credits left out. */
  total: number;
}

export interface AidSettingsResponse {
  /** When the build last counted the candidates; null before it has. */
  builtAt: string | null;
  candidates: AidCandidate[];
  rules: AidRule[];
}

/**
 * Never an audience filter and never sent to the email tool
 * (CUSTOMER_DATABASE.md 3.4). The field catalog (Phase 4) must refuse these;
 * a test keeps it so.
 */
export const NEVER_FILTER_OR_EXPORT = ["financial_aid", "aid", "notes"] as const;
