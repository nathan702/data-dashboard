import { createHmac } from "node:crypto";

/**
 * The warehouse's keyed hash: HMAC-SHA256 of the trimmed, lowercased value
 * with the pseudonymization key. Must stay identical to the connectors'
 * `pseudonymize` (services/connectors/src/core/privacy.ts) so the customer
 * database can link to the marts' hashed camper and household ids; a test
 * checks that.
 */
export function keyedHash(value: string, key: string): string {
  if (!key || key.length < 32) throw new Error("the pseudonymization key must be at least 32 characters");
  return createHmac("sha256", key).update(value.trim().toLowerCase()).digest("hex");
}
