import { createHash } from "node:crypto";
import type { ContactRecord, ContactSource } from "./types.js";

/**
 * Where ingestion keeps source contacts: `raw_contacts.<source>`, one row per
 * source record, latest copy only (CUSTOMER_DATABASE.md 3.1). Cursors live in
 * `raw_contacts._state`, because this account has no Firestore access.
 */
/** A source's table, or the deploy self-check's own scratch table. */
export type ContactTable = ContactSource | "selfcheck";

export interface ContactStore {
  ensureTables(source: ContactTable): Promise<void>;
  /** Insert or replace by source id. Returns how many rows were written. */
  upsert(source: ContactTable, records: ContactRecord[]): Promise<number>;
  /** Replace every stored record of a source at once (HubSpot's full read). */
  replaceAll(source: ContactTable, records: ContactRecord[]): Promise<number>;
  /** Every stored record of a source (for purging removed people). */
  all(source: ContactTable): Promise<ContactRecord[]>;
  deleteIds(source: ContactTable, sourceIds: string[]): Promise<number>;
  getCursor(key: string): Promise<string | null>;
  setCursor(key: string, value: string): Promise<void>;
  /** Removal hashes from `customers_admin.removals`; empty until that table exists. */
  removalHashes(): Promise<string[]>;
  /** When a removal was last undone (customers_admin.removal_undos), or null. */
  latestUndo(): Promise<string | null>;
}

/** Stable hash of what's stored, so unchanged rows can be told apart in logs. */
export function rowHash(r: ContactRecord): string {
  return createHash("sha256").update(JSON.stringify(r)).digest("hex").slice(0, 16);
}

export class MemoryContactStore implements ContactStore {
  readonly tables = new Map<ContactTable, Map<string, ContactRecord>>();
  readonly cursors = new Map<string, string>();
  removals: string[] = [];
  undoneAt: string | null = null;
  async ensureTables(source: ContactTable) {
    if (!this.tables.has(source)) this.tables.set(source, new Map());
  }
  async upsert(source: ContactTable, records: ContactRecord[]) {
    await this.ensureTables(source);
    const t = this.tables.get(source)!;
    for (const r of records) t.set(r.sourceId, r);
    return records.length;
  }
  async replaceAll(source: ContactTable, records: ContactRecord[]) {
    this.tables.set(source, new Map(records.map((r) => [r.sourceId, r])));
    return records.length;
  }
  async all(source: ContactTable) {
    return [...(this.tables.get(source)?.values() ?? [])];
  }
  async deleteIds(source: ContactTable, ids: string[]) {
    const t = this.tables.get(source);
    let n = 0;
    for (const id of ids) if (t?.delete(id)) n++;
    return n;
  }
  async getCursor(key: string) {
    return this.cursors.get(key) ?? null;
  }
  async setCursor(key: string, value: string) {
    this.cursors.set(key, value);
  }
  async removalHashes() {
    return this.removals;
  }
  async latestUndo() {
    return this.undoneAt;
  }
}
