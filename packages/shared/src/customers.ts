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
  // PR 10b: HubSpot.
  child_camper: "HubSpot child who is a Campminder camper",
  household_parent: "Household: HubSpot parent and child",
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
  /** PR 7b: camp sessions, what Campminder says per season, FareHarbor bookings. */
  detail: CrmDetail;
  /** PR 10b: programs, schools, waiver date and job title from HubSpot (empty until it's turned on). */
  hubspot: CrmHubspotItem[];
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
  /** PR 7b: the members' camp sessions and bookings, and the household's facts. */
  detail: CrmDetail;
  facts: CrmHouseholdFacts | null;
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

/** One access-log row as admins see it (Access → Access log): never contact details or search text. */
export interface CrmAccessLogRow {
  at: string;
  email: string;
  action: string;
  /** The person, household, note or removal opened; for a search, its kind. */
  targetId: string | null;
  rowCount: number;
}

export interface CrmAccessLogResponse {
  rows: CrmAccessLogRow[];
}

/** Access → Access log shows the latest this many rows (filtered by person or action). */
export const ACCESS_LOG_LIMIT = 500;

/** Plain words for each access-log action; preview lists show their view's name. */
export const ACCESS_LOG_ACTION_LABELS: Record<string, string> = {
  search: "Search",
  person_page: "Opened a person",
  household_page: "Opened a household",
  money_view: "Opened Money",
  notes_open: "Opened notes",
  note_add: "Added a note",
  note_edit: "Edited a note",
  note_delete: "Deleted a note",
  aid_view: "Opened financial aid",
  aid_settings: "Opened Settings → Financial aid",
  aid_rules_update: "Changed financial aid rules",
  hubspot_settings: "Opened Settings → HubSpot",
  hubspot_settings_update: "Changed HubSpot settings",
  hubspot_preview: "Opened Match preview → HubSpot",
  hubspot_switch: "Turned HubSpot on or off",
  remove: "Removed a person",
  remove_undo: "Undid a removal",
  removals_list: "Opened Removals",
  access_list: "Opened Access",
  access_update: "Changed Access",
  access_log_view: "Opened the access log",
  summary: "Opened the match preview",
  person: "Match preview: person",
  household: "Match preview: household",
};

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

// ---- Full person and household detail (PR 7b) ----

/** Camp Poolesville's reference point for distances (the town centre). */
export const POOLESVILLE = { lat: 39.1459, lon: -77.4169 } as const;

/** One Campminder session of a camper, any status (not enrolled ones are shown greyed). */
export interface CrmCampSession {
  /** The camper's person id. */
  personId: string;
  season: number;
  sessionName: string;
  program: string | null;
  businessLine: string;
  statusCode: string;
  status: string | null;
  /** status_code = 'EN'. */
  enrolled: boolean;
  weekStart: number | null;
  weekEnd: number | null;
  /** ISO dates. */
  start: string | null;
  end: string | null;
}

/** What Campminder says about a camper in a season. */
export interface CrmCamperSeason {
  personId: string;
  season: number;
  /** The school after Settings → Schools' cleanup (null: none or not a school). */
  school: string | null;
  schoolGrade: string | null;
  campGrade: string | null;
  gender: string | null;
  yearsAsCamper: number | null;
}

export interface CrmGuestType {
  type: string;
  count: number;
}

/** One FareHarbor booking of a person (cancelled ones are shown greyed). */
export interface CrmBooking {
  /** The person whose booking it is (their FareHarbor contact record). */
  personId: string;
  bookingUuid: string;
  season: number;
  businessLine: string;
  company: string;
  item: string;
  status: string | null;
  serviceDate: string | null;
  bookedDate: string | null;
  guests: number;
  guestTypes: CrmGuestType[];
  cancelled: boolean;
  /** Admins only (dollars, the booking total less refunds); absent for everyone else. */
  amount?: number | null;
}

/** A household's facts from Campminder (its primary home): location rounded to about 100 m. */
export interface CrmHouseholdFacts {
  distanceMiles: number | null;
  location: { lat: number; lon: number } | null;
  parentOccupations: string[];
  heardAbout: string | null;
}

/** Shared by the person and household pages. */
export interface CrmDetail {
  /** Campminder season start dates set on Settings → Seasons (the week grid's calendar). */
  campminderStarts: Record<string, string>;
  sessions: CrmCampSession[];
  camperSeasons: CrmCamperSeason[];
  bookings: CrmBooking[];
}

/** A Campminder charge or credit (payments and refunds are left out, so no balance is shown). */
export interface CrmMoneyLine {
  personId: string;
  season: number;
  type: "debit" | "credit";
  category: string | null;
  item: string | null;
  sessionName: string | null;
  postDate: string | null;
  /** Dollars, Campminder's signs: charges positive, credits negative. */
  amount: number;
}

export interface CrmMoneySeason {
  season: number;
  charges: number;
  credits: number;
  /** Charges less credits (not a balance: payments aren't included). */
  net: number;
  /** FareHarbor bookings' totals that season. */
  bookings: number;
  lines: CrmMoneyLine[];
  /** FareHarbor bookings with an amount, by business line (lines in BUSINESS_LINES order). */
  bookingGroups: CrmMoneyBookingGroup[];
}

/** One FareHarbor booking in Money: its total less refunds, in dollars. */
export interface CrmMoneyBookingLine {
  personId: string;
  bookingUuid: string;
  serviceDate: string | null;
  item: string;
  guests: number;
  cancelled: boolean;
  amount: number;
}

export interface CrmMoneyBookingGroup {
  businessLine: string;
  total: number;
  lines: CrmMoneyBookingLine[];
}

/** Admins only; opening it is logged as money_view. */
export interface CrmMoneyResponse {
  seasons: CrmMoneySeason[];
}

/** Rounds a coordinate to 3 decimals (about 100 m). */
export const roundCoord = (v: number) => Math.round(v * 1000) / 1000;

/** Straight-line miles between two points. */
export function milesBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const dLat = r(b.lat - a.lat);
  const dLon = r(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}

/** "2 Adult, 1 Child" → types and counts (FareHarbor's customer breakdown). */
export function parseGuestTypes(breakdown: string | null | undefined): CrmGuestType[] {
  const out: CrmGuestType[] = [];
  for (const part of (breakdown ?? "").split(",")) {
    const m = part.trim().match(/^(\d+)\s+(.+)$/);
    if (m) out.push({ type: m[2]!.trim(), count: Number(m[1]) });
  }
  return out;
}

// ---- HubSpot contacts and waivers (PR 10) ----

/**
 * Settings → HubSpot (customers_admin.hubspot_settings), chosen from HubSpot's
 * own lists. Every HubSpot contact is read; these only decide what kind of
 * person each is, which labelled links make parents and children, and which
 * property fills each allow-listed field. Nothing here can add a property to
 * what's kept: that list is fixed in code (services/customers/src/sources/hubspot.ts).
 * Labels are given as "category:typeId" (HubSpot's association type).
 */
export interface CrmHubspotSettings {
  /** The contact property that says what kind of contact it is (e.g. Contact type). */
  contactTypeProperty: string | null;
  /** Its values for waiver participants (e.g. Waiver Submission). */
  participantTypes: string[];
  /** Its values for school program contacts (school staff). */
  schoolTypes: string[];
  /** A contact linked to a company is a school program contact too (unless a participant or a parent). */
  companyMeansSchool: boolean;
  /** Contact-to-contact labels: the "Child" side and the "Parent/Guardian" side of the pair. */
  childLabels: string[];
  parentLabels: string[];
  /** Whether a label read on contact A's link to contact B describes A ("from") or B ("to"). */
  labelDescribes: "from" | "to";
  /** Contact-to-contact labels whose contacts are left out unless they're in a program or a parent (e.g. emergency contacts). */
  excludedLabels: string[];
  /** Contact-to-program (deal) labels meaning "signed for a child, didn't take part" (Waiver Signer Only). */
  signerOnlyLabels: string[];
  /** The waiver's "Marketing OK?" property and the values meaning yes and no; anything else is unknown. */
  marketingProperty: string | null;
  marketingYes: string[];
  marketingNo: string[];
  /** Contact birth date property, when there is one. */
  birthDateProperty: string | null;
  /** Job title, kept for school program contacts only. */
  jobTitleProperty: string | null;
  /** The program (deal) date property. */
  programDateProperty: string | null;
}

export const DEFAULT_CRM_HUBSPOT_SETTINGS: CrmHubspotSettings = {
  contactTypeProperty: null,
  participantTypes: [],
  schoolTypes: [],
  companyMeansSchool: false,
  childLabels: [],
  parentLabels: [],
  labelDescribes: "from",
  excludedLabels: [],
  signerOnlyLabels: [],
  marketingProperty: null,
  marketingYes: [],
  marketingNo: [],
  birthDateProperty: null,
  jobTitleProperty: "jobtitle",
  programDateProperty: "start_datetime",
};

const hsName = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}$/);
const hsValue = z.string().trim().min(1).max(200);
const hsLabelId = z.string().trim().regex(/^[A-Z_]{1,40}:\d{1,9}$/);
export const crmHubspotSettingsSchema = z.object({
  contactTypeProperty: hsName.nullable(),
  participantTypes: z.array(hsValue).max(50),
  schoolTypes: z.array(hsValue).max(50),
  companyMeansSchool: z.boolean(),
  childLabels: z.array(hsLabelId).max(20),
  parentLabels: z.array(hsLabelId).max(20),
  labelDescribes: z.enum(["from", "to"]),
  excludedLabels: z.array(hsLabelId).max(20),
  signerOnlyLabels: z.array(hsLabelId).max(20),
  marketingProperty: hsName.nullable(),
  marketingYes: z.array(hsValue).max(20),
  marketingNo: z.array(hsValue).max(20),
  birthDateProperty: hsName.nullable(),
  jobTitleProperty: hsName.nullable(),
  programDateProperty: hsName.nullable(),
});

/** Saved settings, read forgivingly: anything missing or invalid falls back to the default. */
export function parseCrmHubspotSettings(json: string | null | undefined): CrmHubspotSettings {
  if (!json) return DEFAULT_CRM_HUBSPOT_SETTINGS;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return DEFAULT_CRM_HUBSPOT_SETTINGS;
  }
  const parsed = crmHubspotSettingsSchema.partial().safeParse(raw);
  if (!parsed.success) return DEFAULT_CRM_HUBSPOT_SETTINGS;
  const out = { ...DEFAULT_CRM_HUBSPOT_SETTINGS };
  for (const [k, v] of Object.entries(parsed.data)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}

/** A HubSpot property as Settings lists it (contacts or deals). */
export interface CrmHubspotProperty {
  name: string;
  label: string;
  type: string;
  /** Dropdown and yes/no choices: internal value and label. */
  options: Array<{ value: string; label: string }>;
}

/** A HubSpot association label ("category:typeId"). */
export interface CrmHubspotLabel {
  id: string;
  label: string;
}

/**
 * HubSpot's own lists (read by the ingest, copied by the build), and the last
 * read's counts. Metadata only: never a contact's details.
 */
export interface CrmHubspotCatalog {
  /** When the ingest last read the lists; null before it has. */
  readAt: string | null;
  contactProperties: CrmHubspotProperty[];
  dealProperties: CrmHubspotProperty[];
  contactLabels: CrmHubspotLabel[];
  dealLabels: CrmHubspotLabel[];
  /** The last read's counts (contacts, by kind, programs, links…). */
  counts: Array<{ name: string; n: number }>;
  /** Contacts per value of the contact type property (as last saved). */
  typeCounts: Array<{ value: string; n: number }>;
}

export interface CrmHubspotSettingsResponse {
  settings: CrmHubspotSettings;
  catalog: CrmHubspotCatalog;
}

/** Plain words for the counts the ingest writes. */
export const CRM_HUBSPOT_COUNT_LABELS: Record<string, string> = {
  contacts: "Contacts read",
  kept: "Contacts kept",
  participant: "Waiver participants",
  guardian: "Parents / guardians",
  org_contact: "School program contacts",
  customer: "Other contacts",
  excluded: "Left out (only linked by an excluded label)",
  removed: "Left out (removed in the CRM)",
  parent_links: "Parent–child links",
  programs: "Programs",
  program_links: "Contact–program links",
  signer_only: "Signed for a child only",
  companies: "Companies",
  marketing_yes: "Marketing OK: yes",
  marketing_no: "Marketing OK: no",
  marketing_unknown: "Marketing OK: blank or other",
  with_birth_date: "With a birth date",
};

// ---- PR 10b: HubSpot preview, switch and person page ----

/** A person page's HubSpot facts: programs (taken part in, or only signed for), schools, waiver date, job title. */
export const CRM_HUBSPOT_ITEM_KINDS = ["program", "signer_only", "waiver", "company", "job_title"] as const;
export type CrmHubspotItemKind = (typeof CRM_HUBSPOT_ITEM_KINDS)[number];
export const CRM_HUBSPOT_ITEM_LABELS: Record<CrmHubspotItemKind, string> = {
  program: "Program",
  signer_only: "Signed the waiver for",
  waiver: "Waiver signed",
  company: "School",
  job_title: "Job title",
};
export interface CrmHubspotItem {
  kind: CrmHubspotItemKind;
  /** Program or school name, or the job title. */
  name: string | null;
  /** Program date, or the date the waiver contact was added to HubSpot (YYYY-MM-DD). */
  date: string | null;
}

/** Lists on Match preview → HubSpot. */
export const HUBSPOT_PREVIEW_VIEWS = [
  "joins_person", "bridges_people", "new_person", "joins_household", "bridges_households", "new_household", "guarded_parent", "refused_link", "backwards_link",
] as const;
export type HubspotPreviewView = (typeof HUBSPOT_PREVIEW_VIEWS)[number];
export const HUBSPOT_PREVIEW_VIEW_LABELS: Record<HubspotPreviewView, string> = {
  joins_person: "Join someone already here",
  bridges_people: "Make two people here one",
  new_person: "New people",
  joins_household: "Join a household here",
  bridges_households: "Make two households here one",
  new_household: "New households",
  guarded_parent: "Parents of more than 10 (not used)",
  refused_link: "Family links not used (too many last names)",
  backwards_link: "Family links that look backwards",
};

export interface CrmHubspotPreviewItem {
  kind: HubspotPreviewView;
  rule: string | null;
  hubspotIds: string[];
  hubspotName: string | null;
  hubspotKind: string | null;
  /** The person or household here today (without HubSpot), when there is one. */
  personId: string | null;
  personName: string | null;
  householdId: string | null;
  householdLabel: string | null;
  n: number | null;
}

export interface CrmHubspotSwitch {
  on: boolean;
  setBy: string | null;
  setAt: string | null;
}

export interface CrmHubspotPreviewResponse {
  /** When the build that made this preview ran; null before there is one. */
  builtAt: string | null;
  /** Whether that build had HubSpot on (the switch takes effect at the next build). */
  builtWith: "on" | "off" | null;
  switch: CrmHubspotSwitch;
  stats: Array<{ metric: string; dimension: string; value: number }>;
  view: HubspotPreviewView;
  page: number;
  pageSize: number;
  total: number;
  items: CrmHubspotPreviewItem[];
}

export const HUBSPOT_PREVIEW_PAGE_SIZE = 50;
