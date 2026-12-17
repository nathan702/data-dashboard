/** Domains where Google ignores dots in the local part. */
const DOTLESS_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
const SHAPE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/;

export interface NormalEmail {
  /** As stored and shown: trimmed and lowercased. */
  email: string;
  /** For matching only: +tags removed; for Gmail, dots removed and googlemail → gmail. */
  matchKey: string;
}

/** Null for anything that isn't an email address. */
export function normalizeEmail(raw: string | null | undefined): NormalEmail | null {
  if (!raw) return null;
  const email = raw.trim().toLowerCase().replace(/^mailto:/, "");
  if (!SHAPE.test(email)) return null;
  const at = email.lastIndexOf("@");
  let local = email.slice(0, at);
  let domain = email.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (DOTLESS_DOMAINS.has(domain)) {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return { email, matchKey: `${local}@${domain}` };
}

/**
 * Addresses a whole organization or office shares. They never link two people
 * (CUSTOMER_DATABASE.md 4, guards), but stay on the record.
 */
const ROLE_LOCAL_PARTS = new Set([
  "info", "office", "admin", "contact", "hello", "frontdesk", "reception", "noreply", "no-reply",
  "billing", "accounts", "registrar", "principal", "mainoffice", "support", "team", "staff",
]);
export function isRoleAddress(e: NormalEmail): boolean {
  return ROLE_LOCAL_PARTS.has(e.matchKey.slice(0, e.matchKey.indexOf("@")));
}
