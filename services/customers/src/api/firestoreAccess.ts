import type { Firestore } from "firebase-admin/firestore";
import type { CustomerAccessList } from "@dash/shared";
import type { AccessListStore } from "./access.js";

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Firestore config/customerAccess ({ viewers, sensitive, admins }). Read at
 * most every 30 seconds per instance, so a change made on the Access page (or
 * in the console) reaches every instance within half a minute.
 */
export class FirestoreAccessList implements AccessListStore {
  private cache: { at: number; value: CustomerAccessList } | null = null;
  constructor(
    private readonly db: Firestore,
    private readonly ttlMs = 30_000,
  ) {}
  private doc() {
    return this.db.collection("config").doc("customerAccess");
  }
  async get(): Promise<CustomerAccessList> {
    if (this.cache && Date.now() - this.cache.at < this.ttlMs) return this.cache.value;
    const d = (await this.doc().get()).data() ?? {};
    const value = { viewers: strings(d.viewers), sensitive: strings(d.sensitive), admins: strings(d.admins) };
    this.cache = { at: Date.now(), value };
    return value;
  }
  async set(list: CustomerAccessList, by: string) {
    await this.doc().set({ ...list, updatedAt: new Date().toISOString(), updatedBy: by });
    this.cache = { at: Date.now(), value: list };
  }
}
