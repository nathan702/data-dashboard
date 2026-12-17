import { keyedHash } from "./keyedHash.js";
import { normalizeEmail } from "./normalize/email.js";
import { normalizePhone } from "./normalize/phone.js";
import type { ContactRecord, ContactSource } from "./types.js";

/**
 * Removed people (CUSTOMER_DATABASE.md 3.6) are kept only as keyed hashes of
 * their identifiers, so the removal list holds no contact details. Ingestion
 * drops any record carrying one of them before it's written, and the build
 * leaves them out.
 */
export function emailRemovalHash(email: string, key: string): string | null {
  const e = normalizeEmail(email);
  return e ? keyedHash(`email|${e.matchKey}`, key) : null;
}
export function phoneRemovalHash(phone: string, key: string): string | null {
  const p = normalizePhone(phone);
  return p ? keyedHash(`phone|${p}`, key) : null;
}
export function sourceRemovalHash(source: ContactSource, sourceId: string, key: string): string {
  return keyedHash(`source|${source}|${sourceId}`, key);
}

/** Every removal hash a record could match. */
export function removalHashes(r: ContactRecord, key: string): string[] {
  const out = [sourceRemovalHash(r.source, r.sourceId, key)];
  for (const e of r.emails) {
    const h = emailRemovalHash(e, key);
    if (h) out.push(h);
  }
  for (const p of r.phones) {
    const h = phoneRemovalHash(p, key);
    if (h) out.push(h);
  }
  return out;
}

export class RemovalFilter {
  private readonly hashes: Set<string>;
  constructor(hashes: Iterable<string>, private readonly key: string) {
    this.hashes = new Set(hashes);
  }
  isRemoved(r: ContactRecord): boolean {
    return removalHashes(r, this.key).some((h) => this.hashes.has(h));
  }
  /** Keep only records of people not removed; reports how many were dropped. */
  apply(records: ContactRecord[]): { kept: ContactRecord[]; dropped: number } {
    const kept = records.filter((r) => !this.isRemoved(r));
    return { kept, dropped: records.length - kept.length };
  }
}
