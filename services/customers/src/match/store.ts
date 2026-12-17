import type { ContactRecord } from "../types.js";
import type { BuildResult, MatchSettings, PreviousIds } from "./build.js";
import { DEFAULT_SETTINGS } from "./build.js";

/** Where the matching build reads source contacts and writes the `customers` tables. */
export interface BuildStore {
  /** Changes whenever any source table's rows change (counts and row hashes). */
  fingerprint(): Promise<string>;
  /** Every source record; `limit` (self-check only) reads a few per source. */
  readRecords(limit?: number): Promise<ContactRecord[]>;
  /** Last build's person and household ids, by `source:source_id`. */
  readPrevious(): Promise<Map<string, PreviousIds>>;
  /** Guards and exclusions from Settings (customers_admin.match_exclusions), or the defaults. */
  readSettings(): Promise<MatchSettings>;
  write(result: BuildResult, builtAt: string): Promise<void>;
  getState(key: string): Promise<string | null>;
  setState(key: string, value: string): Promise<void>;
}

export class MemoryBuildStore implements BuildStore {
  records: ContactRecord[] = [];
  settings: MatchSettings = DEFAULT_SETTINGS;
  written: BuildResult | null = null;
  writes = 0;
  readonly state = new Map<string, string>();
  async fingerprint() {
    return JSON.stringify(this.records).length + ":" + this.records.map((r) => `${r.source}:${r.sourceId}`).join(",").length + ":" + JSON.stringify(this.records);
  }
  async readRecords(limit?: number) {
    return limit ? this.records.slice(0, limit) : this.records;
  }
  async readPrevious() {
    return new Map<string, PreviousIds>((this.written?.sourceRecords ?? []).map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }]));
  }
  async readSettings() {
    return this.settings;
  }
  async write(result: BuildResult) {
    this.written = result;
    this.writes++;
  }
  async getState(key: string) {
    return this.state.get(key) ?? null;
  }
  async setState(key: string, value: string) {
    this.state.set(key, value);
  }
}
