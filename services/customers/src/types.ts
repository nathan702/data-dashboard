/** Where a contact record came from. */
export type ContactSource = "campminder" | "fareharbor" | "hubspot" | "shopify" | "square";

/** What the person is to Calleva, as far as the source can tell. */
export type PersonKind = "guardian" | "camper" | "customer" | "participant" | "org_contact";

export interface PostalAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

/**
 * One person as one source knows them, after allow-listing: never notes,
 * card details, medical answers or other free text (CUSTOMER_DATABASE.md 3.4).
 */
export interface ContactRecord {
  source: ContactSource;
  /** The source's own id for this person or contact block (booking id, PersonID…). */
  sourceId: string;
  kind: PersonKind;
  firstName: string | null;
  lastName: string | null;
  emails: string[];
  phones: string[];
  address: PostalAddress | null;
  /** Household id in the source, if it has one (Campminder Household ID). */
  sourceHouseholdId?: string | null;
  /** The source's own marketing flag: true = opted in, false = unsubscribed, null = unknown. */
  emailConsent?: boolean | null;
  /** Campers and HubSpot contacts with a birth date: year of birth (the full birth date isn't stored yet). */
  birthYear?: number | null;
  /** HubSpot (PR 10): when the contact was added to HubSpot (a waiver's date signed). */
  addedAt?: string | null;
  /** HubSpot school program contacts only: job title. */
  jobTitle?: string | null;
}
