import { createHash } from "node:crypto";
import { GoogleAuth } from "google-auth-library";
import { HttpError, requestJson } from "../http.js";
import type { Logger } from "../log.js";
import { RemovalFilter } from "../removal.js";
import type { SecretStore } from "../secrets.js";
import type { ContactStore } from "../store.js";
import type { ContactRecord, PostalAddress } from "../types.js";

/**
 * Campminder contacts: the "CRM export" report, which the campminder-sync
 * robot writes each morning to its own sheet (tab "Contacts"), shared with
 * customers-ingest as Viewer. One row per camper; each row also carries the
 * camper's two families (F1 = primary home, F2 = alternate home) and up to two
 * parents in each.
 *
 * Stored in raw_contacts.campminder, latest copy only:
 * - each camper as `person:<PersonID>` (kind camper), with birth year only;
 * - each parent as `household:<Household ID>:F1P1` … `:F2P2` (kind guardian).
 *   The report has no parent ids, so a parent is "parent 1 of family 1 of
 *   this household", the same on every sibling's row.
 * F1 parents and campers belong to the Household ID; F2 parents to
 * `<Household ID>:F2`, the alternate home.
 */
export const CONTACTS_SHEET_SECRET = "campminder-contacts-sheet-id";
export const DEFAULT_TAB = "Contacts";
export const HASH_KEY = "campminder:sheet_hash";
/** A sheet with far fewer people than stored is probably mid-rewrite: skip it. */
const MIN_FRACTION_OF_STORED = 0.5;
const SAFE_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const PARENTS = ["F1P1", "F1P2", "F2P1", "F2P2"] as const;

/** Header names, compared without case, spaces or punctuation. The first spelling is the report's. */
const HEADERS = {
  personId: ["PersonID", "Person ID"],
  householdId: ["Primary Childhood ID", "Household ID"],
  lastName: ["Last Name"],
  firstName: ["First Name"],
  birthDate: ["Birth Date", "Date of Birth", "DOB"],
  addr1: ["Primary Childhood HomeAddr1"],
  addr2: ["Primary Childhood HomeAddr2"],
  city: ["Primary Childhood HomeCity"],
  state: ["Primary Childhood HomeState"],
  zip: ["Primary Childhood HomeZip"],
  homePhone: ["Primary Childhood HomePhone"],
  altAddr1: ["Alternate Childhood HomeAddr1"],
  altAddr2: ["Alternate Childhood HomeAddr2"],
  altCity: ["Alternate Childhood HomeCity"],
  altState: ["Alternate Childhood HomeState"],
  altZip: ["Alternate Childhood HomeZip"],
  ...Object.fromEntries(
    PARENTS.flatMap((p) => [
      [`${p}lastName`, [`${p} Last Name`]],
      [`${p}firstName`, [`${p} First Name`]],
      [`${p}cell`, [`${p} Cell Phone`, `${p} Cell`]],
      [`${p}email`, [`${p} Login/Email`, `${p} Email`]],
    ]),
  ),
} as Record<string, string[]>;
const REQUIRED = ["personId", "householdId", "lastName", "firstName"];

const key = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Column label for logs: "F1P1 Cell Phone" → "f1p1_cell_phone". */
const label = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

export interface ParsedSheet {
  records: ContactRecord[];
  /** Columns this reader looks for that the sheet doesn't have (as log labels). */
  missing: string[];
  rows: number;
}

/** Year of birth from "4/12/2014", "2014-04-12" and the like; null when there isn't a sensible one. */
export function birthYear(value: string | undefined, now = new Date()): number | null {
  const m = (value ?? "").match(/\b(19\d{2}|20\d{2})\b/);
  if (!m) return null;
  const y = Number(m[1]);
  return y >= 1900 && y <= now.getUTCFullYear() ? y : null;
}

function address(line1?: string, line2?: string, city?: string, state?: string, zip?: string): PostalAddress | null {
  const a = { line1: line1 || null, line2: line2 || null, city: city || null, state: state || null, zip: zip || null };
  return a.line1 || a.city || a.zip ? a : null;
}

const emails = (v?: string) => (v ?? "").split(/[;,\s]+/).map((s) => s.trim()).filter((s) => s.includes("@"));
const phones = (...vs: (string | undefined)[]) => vs.map((v) => (v ?? "").trim()).filter((v) => /\d{7,}/.test(v.replace(/\D/g, "")));

/** Adds `r` to `out`, joining it with a record already there for the same person (siblings repeat their parents). */
function add(out: Map<string, ContactRecord>, r: ContactRecord) {
  const had = out.get(r.sourceId);
  if (!had) return void out.set(r.sourceId, r);
  had.firstName ??= r.firstName;
  had.lastName ??= r.lastName;
  had.address ??= r.address;
  had.birthYear ??= r.birthYear;
  had.emails = [...new Set([...had.emails, ...r.emails])];
  had.phones = [...new Set([...had.phones, ...r.phones])];
}

/** The sheet's rows (header first) as contact records. Reads only the allow-listed columns. */
export function parseContactsSheet(values: string[][], now = new Date()): ParsedSheet {
  const header = (values[0] ?? []).map((h) => key(String(h)));
  const col: Record<string, number> = {};
  const missing: string[] = [];
  for (const [field, names] of Object.entries(HEADERS)) {
    const i = header.findIndex((h) => names.some((n) => key(n) === h));
    if (i >= 0) col[field] = i;
    else missing.push(label(names[0]!));
  }
  const lacking = REQUIRED.filter((f) => col[f] === undefined);
  if (lacking.length) {
    const err = new Error(`the contacts sheet lacks required columns: ${lacking.map((f) => label(HEADERS[f]![0]!)).join(", ")}`);
    err.name = "missing_columns";
    throw err;
  }
  const out = new Map<string, ContactRecord>();
  const rows = values.slice(1);
  for (const row of rows) {
    const get = (f: string) => (col[f] === undefined ? undefined : String(row[col[f]!] ?? "").trim() || undefined);
    const personId = get("personId");
    if (!personId || !SAFE_ID.test(personId)) continue;
    const hh = get("householdId");
    const household = hh && SAFE_ID.test(hh) ? hh : null;
    const home = address(get("addr1"), get("addr2"), get("city"), get("state"), get("zip"));
    const altHome = address(get("altAddr1"), get("altAddr2"), get("altCity"), get("altState"), get("altZip"));
    add(out, {
      source: "campminder",
      sourceId: `person:${personId}`,
      kind: "camper",
      firstName: get("firstName") ?? null,
      lastName: get("lastName") ?? null,
      emails: [],
      phones: [],
      address: home,
      sourceHouseholdId: household,
      emailConsent: null,
      birthYear: birthYear(get("birthDate"), now),
    });
    // Without a Household ID, parents are keyed to this camper so they still don't merge with anyone else's.
    const base = household ? `household:${household}` : `person:${personId}`;
    for (const p of PARENTS) {
      const primary = p.startsWith("F1");
      const r: ContactRecord = {
        source: "campminder",
        sourceId: `${base}:${p}`,
        kind: "guardian",
        firstName: get(`${p}firstName`) ?? null,
        lastName: get(`${p}lastName`) ?? null,
        emails: emails(get(`${p}email`)),
        phones: phones(get(`${p}cell`), primary ? get("homePhone") : undefined),
        address: primary ? home : altHome,
        sourceHouseholdId: household ? (primary ? household : `${household}:F2`) : null,
        emailConsent: null,
        birthYear: null,
      };
      // The home phone alone doesn't make a parent: an empty F1P2 would otherwise appear.
      if (r.firstName || r.lastName || r.emails.length || phones(get(`${p}cell`)).length) add(out, r);
    }
  }
  return { records: [...out.values()], missing, rows: rows.length };
}

export interface SheetReader {
  /** The whole tab, or only its first row (the deploy self-check). */
  read(sheetId: string, tab: string, headerOnly?: boolean): Promise<string[][]>;
}

/** Google Sheets, as this job's own account (shared on the sheet as Viewer). */
export class GoogleSheetReader implements SheetReader {
  private readonly auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"] });
  async read(sheetId: string, tab: string, headerOnly = false): Promise<string[][]> {
    const token = await (await this.auth.getClient()).getAccessToken();
    const range = encodeURIComponent(`'${tab.replace(/'/g, "''")}'${headerOnly ? "!1:1" : ""}`);
    try {
      const res = await requestJson<{ values?: string[][] }>(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${range}?valueRenderOption=FORMATTED_VALUE`,
        { headers: { Authorization: `Bearer ${token.token}` } },
      );
      return res.values ?? [];
    } catch (err) {
      if (err instanceof HttpError && [400, 403, 404].includes(err.status)) {
        const e = new Error(`can't read the contacts sheet (HTTP ${err.status}): share it with customers-ingest as Viewer and check the tab is named ${DEFAULT_TAB}`);
        e.name = "sheet_unreadable";
        throw e;
      }
      throw err;
    }
  }
}

export interface CampminderContactsConfig {
  secrets: SecretStore;
  store: ContactStore;
  log: Logger;
  pseudonymizationKey: string;
  reader?: SheetReader;
  tab?: string;
  now?: () => Date;
}

interface Counts {
  rows: number;
  campers: number;
  guardians: number;
  withEmail: number;
  withPhone: number;
  withAddress: number;
  withBirthYear: number;
  removed: number;
  deleted: number;
  missingColumns: number;
}

export class CampminderContacts {
  constructor(private readonly cfg: CampminderContactsConfig) {}

  async run(): Promise<{ status: "ok" | "unchanged" | "not_connected" | "too_few"; counts: Counts }> {
    const counts: Counts = { rows: 0, campers: 0, guardians: 0, withEmail: 0, withPhone: 0, withAddress: 0, withBirthYear: 0, removed: 0, deleted: 0, missingColumns: 0 };
    const { store, log } = this.cfg;
    const sheetId = await this.cfg.secrets.get(CONTACTS_SHEET_SECRET);
    if (!sheetId) return { status: "not_connected", counts };
    await store.ensureTables("campminder");
    const values = await (this.cfg.reader ?? new GoogleSheetReader()).read(sheetId, this.cfg.tab ?? DEFAULT_TAB);
    const removals = await store.removalHashes();
    const filter = new RemovalFilter(removals, this.cfg.pseudonymizationKey);

    // The robot rewrites the sheet daily; most hourly runs find it unchanged.
    const hash = createHash("sha256").update(JSON.stringify(values)).digest("hex");
    if ((await store.getCursor(HASH_KEY)) === hash) {
      if (removals.length) {
        const ids = (await store.all("campminder")).filter((r) => filter.isRemoved(r)).map((r) => r.sourceId);
        counts.removed = await store.deleteIds("campminder", ids);
      }
      return { status: "unchanged", counts };
    }

    const parsed = parseContactsSheet(values, this.cfg.now?.());
    counts.rows = parsed.rows;
    counts.missingColumns = parsed.missing.length;
    for (const column of parsed.missing) log.warn("contacts column missing", { source: "campminder", column });
    const { kept, dropped } = filter.apply(parsed.records);
    counts.removed = dropped;
    counts.campers = kept.filter((r) => r.kind === "camper").length;
    counts.guardians = kept.filter((r) => r.kind === "guardian").length;
    counts.withEmail = kept.filter((r) => r.emails.length).length;
    counts.withPhone = kept.filter((r) => r.phones.length).length;
    counts.withAddress = kept.filter((r) => r.address).length;
    counts.withBirthYear = kept.filter((r) => r.birthYear).length;

    const stored = await store.all("campminder");
    if (kept.length < stored.length * MIN_FRACTION_OF_STORED) return { status: "too_few", counts };
    await store.upsert("campminder", kept);
    // Latest copy only: people no longer in the report (or removed) go.
    const current = new Set(kept.map((r) => r.sourceId));
    counts.deleted = await store.deleteIds("campminder", stored.map((r) => r.sourceId).filter((id) => !current.has(id)));
    await store.setCursor(HASH_KEY, hash);
    return { status: "ok", counts };
  }
}

/**
 * Deploy self-check: when the sheet id is set, this account can read the
 * contacts sheet and it has the required columns. Passes (not connected) when
 * the secret isn't set or readable yet.
 */
export async function checkContactsSheet(secrets: SecretStore, reader: SheetReader = new GoogleSheetReader(), tab = DEFAULT_TAB): Promise<"ok" | "not_connected"> {
  const sheetId = await secrets.get(CONTACTS_SHEET_SECRET);
  if (!sheetId) return "not_connected";
  parseContactsSheet(await reader.read(sheetId, tab, true)); // throws on missing required columns
  return "ok";
}
