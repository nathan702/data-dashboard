import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BigQuery, type TableField } from "@google-cloud/bigquery";
import { fromRow, isRateLimit } from "../bigqueryStore.js";
import type { ContactRecord, ContactSource } from "../types.js";
import { DEFAULT_SETTINGS, type BuildResult, type MatchSettings, type PreviousIds } from "./build.js";
import type { BuildStore } from "./store.js";

const SOURCES: ContactSource[] = ["campminder", "fareharbor", "hubspot", "shopify", "square"];
/** Bump when the matching rules change, so the next run rebuilds even if no source did. */
export const BUILD_VERSION = "2";

const S = (name: string, type = "STRING", mode?: "REQUIRED" | "REPEATED"): TableField => ({ name, type, ...(mode ? { mode } : {}) });
const ADDRESS = [S("address_line1"), S("address_line2"), S("city"), S("state"), S("zip")];
export const SCHEMAS: Record<string, TableField[]> = {
  source_records: [S("source", "STRING", "REQUIRED"), S("source_id", "STRING", "REQUIRED"), S("kind"), S("person_id"), S("household_ids", "STRING", "REPEATED"), S("first_name"), S("last_name"), S("emails", "STRING", "REPEATED"), S("phones", "STRING", "REPEATED"), S("address_key"), S("guarded", "INT64"), S("built_at", "TIMESTAMP")],
  people: [S("person_id", "STRING", "REQUIRED"), S("kind"), S("first_name"), S("last_name"), S("emails", "STRING", "REPEATED"), S("phones", "STRING", "REPEATED"), ...ADDRESS, S("birth_year", "INT64"), S("email_consent", "BOOL"), S("sources", "STRING", "REPEATED"), S("record_count", "INT64"), S("household_ids", "STRING", "REPEATED"), S("built_at", "TIMESTAMP")],
  households: [S("household_id", "STRING", "REQUIRED"), S("label"), ...ADDRESS, S("campminder_household_ids", "STRING", "REPEATED"), S("member_count", "INT64"), S("camper_count", "INT64"), S("guardian_count", "INT64"), S("built_at", "TIMESTAMP")],
  household_members: [S("household_id", "STRING", "REQUIRED"), S("person_id", "STRING", "REQUIRED"), S("role"), S("built_at", "TIMESTAMP")],
  match_links: [S("a_record"), S("b_record"), S("rule"), S("blocked", "BOOL"), S("reason"), S("built_at", "TIMESTAMP")],
  match_stats: [S("built_at", "TIMESTAMP"), S("metric"), S("dimension"), S("value", "INT64")],
  match_guards: [S("kind"), S("value"), S("last_names", "INT64"), S("records", "INT64"), S("built_at", "TIMESTAMP")],
  person_id_changes: [S("changed_at", "TIMESTAMP"), S("kind"), S("old_id"), S("new_id"), S("reason")],
  build_state: [S("key", "STRING", "REQUIRED"), S("value"), S("updated_at", "TIMESTAMP")],
};
/** Tables replaced by each build; the rest are appended to. */
const REPLACED = new Set(["source_records", "people", "households", "household_members", "match_links", "match_guards", "build_state"]);

const addr = (a: { line1: string | null; line2: string | null; city: string | null; state: string | null; zip: string | null } | null) => ({
  address_line1: a?.line1 ?? null, address_line2: a?.line2 ?? null, city: a?.city ?? null, state: a?.state ?? null, zip: a?.zip ?? null,
});

/**
 * BigQuery, as the customers-build account: reads raw_contacts and
 * customers_admin, writes the customers dataset. Every table is written by a
 * load job (no query parameters, no streaming). `prefix` names scratch tables
 * for the deploy self-check ("_selfcheck_people", …).
 */
export class BigQueryBuildStore implements BuildStore {
  private readonly bq: BigQuery;
  constructor(
    projectId: string,
    private readonly location = "US",
    private readonly prefix = "",
    private readonly rawDataset = "raw_contacts",
    private readonly outDataset = "customers",
    private readonly adminDataset = "customers_admin",
  ) {
    this.bq = new BigQuery({ projectId });
  }

  private async retrying<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= 5 || !isRateLimit(err)) throw err;
        await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
      }
    }
  }
  private async query(sql: string) {
    return this.retrying(async () => {
      const [rows] = await this.bq.query({ query: sql, location: this.location });
      return rows as Record<string, unknown>[];
    });
  }
  private async exists(dataset: string, table: string) {
    const [e] = await this.bq.dataset(dataset).table(table).exists();
    return e;
  }
  private out(name: string) {
    return `${this.prefix}${name}`;
  }
  private async sources() {
    const out: ContactSource[] = [];
    for (const s of SOURCES) if (await this.exists(this.rawDataset, s)) out.push(s);
    return out;
  }

  async fingerprint() {
    const parts = (await this.sources()).map(
      (s) => `SELECT '${s}' AS t, COUNT(*) AS n, BIT_XOR(FARM_FINGERPRINT(CONCAT(source_id, '|', IFNULL(row_hash, '')))) AS x FROM \`${this.rawDataset}.${s}\``,
    );
    const rows = parts.length ? await this.query(parts.join(" UNION ALL ")) : [];
    const settings = await this.readSettings();
    const text = JSON.stringify({ v: BUILD_VERSION, settings, rows: rows.map((r) => [r.t, String(r.n), String(r.x)]).sort() });
    return createHash("sha256").update(text).digest("hex");
  }

  async readRecords(limit?: number) {
    const out: ContactRecord[] = [];
    for (const s of await this.sources()) {
      const rows = await this.query(`SELECT * FROM \`${this.rawDataset}.${s}\`${limit ? ` LIMIT ${Math.floor(limit)}` : ""}`);
      out.push(...rows.map((r) => fromRow(s, r)));
    }
    return out;
  }

  async readPrevious() {
    const prev = new Map<string, PreviousIds>();
    if (!(await this.exists(this.outDataset, this.out("source_records")))) return prev;
    const rows = await this.query(`SELECT source, source_id, person_id, household_ids FROM \`${this.outDataset}.${this.out("source_records")}\``);
    for (const r of rows) prev.set(`${r.source}:${r.source_id}`, { personId: String(r.person_id), householdIds: (r.household_ids as string[] | null) ?? [] });
    return prev;
  }

  /** Settings' list replaces the defaults once it exists (kind: email_domain, email, phone, address, max_last_names). */
  async readSettings(): Promise<MatchSettings> {
    if (!(await this.exists(this.adminDataset, "match_exclusions"))) return DEFAULT_SETTINGS;
    const rows = await this.query(`SELECT kind, value FROM \`${this.adminDataset}.match_exclusions\``);
    const of = (k: string) => rows.filter((r) => r.kind === k).map((r) => String(r.value ?? "")).filter(Boolean);
    const max = Number(of("max_last_names")[0]);
    return {
      maxLastNames: Number.isInteger(max) && max > 0 ? max : DEFAULT_SETTINGS.maxLastNames,
      excludedEmailDomains: of("email_domain"),
      excludedEmails: of("email"),
      excludedPhones: of("phone"),
      excludedAddresses: of("address"),
    };
  }

  private async load(name: string, rows: Record<string, unknown>[]) {
    const dir = await mkdtemp(join(tmpdir(), "build-"));
    try {
      const file = join(dir, "rows.json");
      await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n"));
      await this.retrying(() =>
        this.bq.dataset(this.outDataset).table(this.out(name)).load(file, {
          sourceFormat: "NEWLINE_DELIMITED_JSON",
          writeDisposition: REPLACED.has(name) ? "WRITE_TRUNCATE" : "WRITE_APPEND",
          createDisposition: "CREATE_IF_NEEDED",
          schema: { fields: SCHEMAS[name] },
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async write(res: BuildResult, builtAt: string) {
    await this.load("source_records", res.sourceRecords.map((r) => ({
      source: r.source, source_id: r.sourceId, kind: r.kind, person_id: r.personId, household_ids: r.householdIds, first_name: r.firstName, last_name: r.lastName,
      emails: r.emails, phones: r.phones, address_key: r.addressKey, guarded: r.guarded, built_at: builtAt,
    })));
    await this.load("people", res.people.map((p) => ({
      person_id: p.personId, kind: p.kind, first_name: p.firstName, last_name: p.lastName, emails: p.emails, phones: p.phones, ...addr(p.address),
      birth_year: p.birthYear, email_consent: p.emailConsent, sources: p.sources, record_count: p.recordCount, household_ids: p.householdIds, built_at: builtAt,
    })));
    await this.load("households", res.households.map((h) => ({
      household_id: h.householdId, label: h.label, ...addr(h.address), campminder_household_ids: h.campminderHouseholdIds,
      member_count: h.memberCount, camper_count: h.camperCount, guardian_count: h.guardianCount, built_at: builtAt,
    })));
    await this.load("household_members", res.members.map((m) => ({ household_id: m.householdId, person_id: m.personId, role: m.role, built_at: builtAt })));
    await this.load("match_links", res.links.map((l) => ({ a_record: l.a, b_record: l.b, rule: l.rule, blocked: l.blocked, reason: l.reason, built_at: builtAt })));
    await this.load("match_guards", res.guards.map((g) => ({ kind: g.kind, value: g.value, last_names: g.lastNames, records: g.records, built_at: builtAt })));
    await this.load("match_stats", res.stats.map((s) => ({ built_at: builtAt, metric: s.metric, dimension: s.dimension, value: s.value })));
    if (res.idChanges.length) await this.load("person_id_changes", res.idChanges.map((c) => ({ changed_at: builtAt, kind: c.kind, old_id: c.oldId, new_id: c.newId, reason: c.reason })));
  }

  async getState(key: string) {
    if (!(await this.exists(this.outDataset, this.out("build_state")))) return null;
    const safe = key.replace(/[^A-Za-z0-9:_.-]/g, "");
    const rows = await this.query(`SELECT value FROM \`${this.outDataset}.${this.out("build_state")}\` WHERE key = '${safe}' LIMIT 1`);
    return rows.length ? String(rows[0]!.value ?? "") : null;
  }

  /** The build keeps one value (the fingerprint), so the table is simply replaced. */
  async setState(key: string, value: string) {
    await this.load("build_state", [{ key, value, updated_at: new Date().toISOString() }]);
  }

  /** Self-check only: drop this store's scratch tables. */
  async dropScratch() {
    if (!this.prefix) throw new Error("only scratch tables can be dropped");
    for (const name of Object.keys(SCHEMAS)) {
      const t = this.bq.dataset(this.outDataset).table(this.out(name));
      if ((await t.exists())[0]) await t.delete();
    }
  }
}
