import type { CrmSearchKind } from "@dash/shared";
import { normalizeAddress, normalizeStreetLine, canonicalUnit } from "../normalize/address.js";
import { normalizeEmail } from "../normalize/email.js";
import { nameKey, nicknamesOf } from "../normalize/name.js";
import { normalizePhone } from "../normalize/phone.js";
import type { ContactRecord } from "../types.js";

/**
 * CRM search (CUSTOMER_DATABASE.md, PR 7). The build writes, per person, the
 * keys a search can hit (customers.search_keys), normalized exactly as
 * matching normalizes them; a search box's text is read the same way, so
 * "Alex.Brightwater+mhf@Example.com", "(202) 555-0101" and "12 Heron Lane"
 * find what matching joined. Searches are equality or word-prefix lookups on
 * these keys, never a scan of contact details.
 */

/** One row of customers.search_keys. */
export interface SearchKey {
  personId: string;
  /** email (match key), phone (E.164), zip, street, address (street|unit), first, last (name keys). */
  kind: "email" | "phone" | "zip" | "street" | "address" | "first" | "last";
  value: string;
}

/** Last-name keys: the whole name and each word, with hyphens read both ways ("Okonkwo-Reyes"). */
function lastKeys(raw: string | null | undefined): string[] {
  const out = new Set<string>();
  const whole = nameKey(raw);
  if (whole) out.add(whole);
  for (const w of nameKey((raw ?? "").replace(/-/g, " ")).split(" ")) if (w) out.add(w);
  for (const w of whole.split(" ")) if (w) out.add(w);
  return [...out];
}

/** Every key of every record, under the person it was matched into. */
export function searchKeys(records: ContactRecord[], personOf: (r: ContactRecord) => string | undefined): SearchKey[] {
  const seen = new Set<string>();
  const out: SearchKey[] = [];
  const add = (personId: string, kind: SearchKey["kind"], value: string | null | undefined) => {
    if (!value) return;
    const k = `${personId}|${kind}|${value}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ personId, kind, value });
  };
  for (const r of records) {
    const personId = personOf(r);
    if (!personId) continue;
    for (const e of r.emails) add(personId, "email", normalizeEmail(e)?.matchKey);
    for (const p of r.phones) add(personId, "phone", normalizePhone(p));
    const a = normalizeAddress(r.address);
    if (a) {
      add(personId, "zip", a.zip);
      add(personId, "street", a.street);
      add(personId, "address", `${a.street}|${canonicalUnit(a.unit)}`);
    }
    add(personId, "first", nameKey(r.firstName).split(" ")[0]);
    for (const l of lastKeys(r.lastName)) add(personId, "last", l);
  }
  return out;
}

/** What a search box's text asks for; every value is already normalized. */
export type ParsedSearch =
  /**
   * email: the whole address's match key ("" while it's still being typed);
   * prefix: the text so far without dots or a +tag, matched against keys
   * without dots ("" when too short). Either finds the person, so the list
   * narrows as the address is typed and doesn't empty at "…@gmail.co".
   */
  | { kind: "email"; email: string; prefix: string }
  | { kind: "phone"; phone: string }
  | { kind: "zip"; zip: string }
  | { kind: "address"; street: string; unit: string }
  /** first: compatible first-name keys; firstPrefix: "" or a prefix; one word searches first OR last. */
  /** wholeLast: two or more words read as one last name ("de la", "de la cruz"), matched as the start of a whole last-name key; "" for one word. */
  | { kind: "name"; first: string[]; firstPrefix: string; last: string; lastPrefix: boolean; either: boolean; wholeLast: string };

export const SEARCH_MAX_LENGTH = 200;
/** One word with a dot or underscore inside ("jane.sm", "j_smith"): the start of an email, not a name. Initials ("J.R.") stay names. */
const EMAIL_START = /^(?=[^@]*[a-z])[a-z0-9]{2,}[._][a-z0-9._%-]*$/i;
/** An email prefix needs this many letters or digits. */
const EMAIL_PREFIX_MIN = 3;

/** The start of an email as typed, compared without dots or a +tag, the way Gmail match keys are kept. */
export function emailPrefix(raw: string): string | null {
  const t = raw.trim().toLowerCase().replace(/^mailto:/, "");
  if (/\s/.test(t) || t.startsWith("@")) return null;
  // After a +tag nothing more of the key is known, so the prefix stops there.
  const plus = t.indexOf("+");
  const out = (plus >= 0 ? t.slice(0, plus) : t).replace(/\./g, "");
  return out.replace(/[^a-z0-9]/g, "").length >= EMAIL_PREFIX_MIN ? out : null;
}
/** A unit typed after a comma: "Apt 5C", "#5C", "Suite 200"… */
const UNIT_START = /^(#|(apt|apartment|unit|suite|ste|fl|floor|bldg|building|rm|room|lot|spc|space|trlr|trailer|dept|ph|penthouse|bsmt|basement)\b)/i;

/**
 * Reads one search box: an email (has @), a phone (10 digits, or + and a
 * country code), a ZIP (5 digits, or ZIP+4), a street address (starts with a
 * house number), or a name ("Jane Smith", "Smith, Jane", "Smith"). Returns an
 * error in plain words for anything else.
 */
export function parseSearch(raw: unknown): { ok: true; search: ParsedSearch } | { ok: false; error: string } {
  const q = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (q.length < 2 || q.length > SEARCH_MAX_LENGTH) return { ok: false, error: "Type at least 2 characters" };
  if (q.includes("@") || EMAIL_START.test(q)) {
    // Part of an address as it's typed ("jane.sm", "jane.smith@exa"), or all of it.
    const email = normalizeEmail(q)?.matchKey ?? "";
    const prefix = emailPrefix(q) ?? "";
    return email || prefix ? { ok: true, search: { kind: "email", email, prefix } } : { ok: false, error: "Keep typing the email address" };
  }
  const bare = q.replace(/[\s().\-+]/g, "");
  if (/^\d+$/.test(bare)) {
    // A ZIP is typed as one: "301-55" is the start of a phone number, not ZIP 30155.
    if (/^\d{5}(-?\d{4})?$/.test(q.replace(/\s/g, ""))) return { ok: true, search: { kind: "zip", zip: bare.slice(0, 5) } };
    const phone = normalizePhone(q);
    return phone ? { ok: true, search: { kind: "phone", phone } } : { ok: false, error: "Keep typing: a whole phone number (10 digits) or ZIP (5 digits)" };
  }
  if (/^\d/.test(q)) {
    // A street address: the part before the first comma ("12 Heron Ln, Poolesville"),
    // and a unit after it ("400 Elm St, Apt 5C").
    const [street, next] = q.split(",").map((x) => x.trim());
    const line = normalizeStreetLine(street, next && UNIT_START.test(next) ? next : null);
    if (!line || !/[A-Z]/.test(line.street)) return { ok: false, error: "Keep typing: a house number and street" };
    return { ok: true, search: { kind: "address", street: line.street, unit: line.unit ? canonicalUnit(line.unit) : "" } };
  }
  // A name: "Last, First" is turned around.
  const comma = q.indexOf(",");
  const text = comma > 0 ? `${q.slice(comma + 1)} ${q.slice(0, comma)}` : q;
  const words = nameKey(text).split(" ").filter(Boolean);
  if (words.length === 0 || words.join("").length < 2) return { ok: false, error: "Type a name, email, phone, ZIP or street address" };
  const firstWord = words[0]!;
  const lastWord = words[words.length - 1]!;
  const first = nicknamesOf(firstWord);
  // Initials and names of 3+ letters also match longer names ("Alex" → Alexandra), as in matching.
  const firstPrefix = firstWord.length === 1 || firstWord.length >= 3 ? firstWord : "";
  if (words.length === 1) return { ok: true, search: { kind: "name", first, firstPrefix, last: firstWord, lastPrefix: firstWord.length >= 3, either: true, wholeLast: "" } };
  // Typed as "Last, First", the words after the comma aren't a last name.
  const wholeLast = comma > 0 ? "" : words.join(" ");
  return { ok: true, search: { kind: "name", first, firstPrefix, last: lastWord, lastPrefix: lastWord.length >= 3, either: false, wholeLast } };
}

/** Does this person's keys answer the search? (The demo warehouse's version of the SQL.) */
export function keysMatch(s: ParsedSearch, keys: SearchKey[]): boolean {
  const has = (kind: SearchKey["kind"], test: (v: string) => boolean) => keys.some((k) => k.kind === kind && test(k.value));
  const wordPrefix = (v: string, p: string) => v === p || v.startsWith(`${p} `);
  switch (s.kind) {
    case "email":
      return has("email", (v) => (!!s.email && v === s.email) || (!!s.prefix && v.replace(/\./g, "").startsWith(s.prefix)));
    case "phone":
      return has("phone", (v) => v === s.phone);
    case "zip":
      return has("zip", (v) => v === s.zip);
    case "address":
      return s.unit ? has("address", (v) => v === `${s.street}|${s.unit}`) : has("street", (v) => wordPrefix(v, s.street));
    case "name": {
      const firstOk = has("first", (v) => s.first.includes(v) || (!!s.firstPrefix && v.startsWith(s.firstPrefix)));
      const lastOk = has("last", (v) => v === s.last || (s.lastPrefix && v.startsWith(s.last)));
      const wholeOk = !!s.wholeLast && has("last", (v) => v.startsWith(s.wholeLast));
      return (s.either ? firstOk || lastOk : firstOk && lastOk) || wholeOk;
    }
  }
}

export const searchKind = (s: ParsedSearch): CrmSearchKind => s.kind;
