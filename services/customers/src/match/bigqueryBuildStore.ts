import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BigQuery, type TableField } from "@google-cloud/bigquery";
import { fromRow, isRateLimit } from "../bigqueryStore.js";
import type { ContactRecord, ContactSource } from "../types.js";
import type { ActivityKey, ActivityResult, BookingActivityRow, CampActivityRow } from "./activity.js";
import { DEFAULT_SETTINGS, type BuildResult, type MatchSettings, type PreviousIds } from "./build.js";
import type { ActivityTotals, BuildStore } from "./store.js";

const SOURCES: ContactSource[] = ["campminder", "fareharbor", "hubspot", "shopify", "square"];
/** Bump when the matching rules change, so the next run rebuilds even if no source did. */
export const BUILD_VERSION = "3";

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
  // PR 7: what search can find each person by, and activity from the marts.
  search_keys: [S("person_id", "STRING", "REQUIRED"), S("kind", "STRING", "REQUIRED"), S("value", "STRING", "REQUIRED"), S("built_at", "TIMESTAMP")],
  person_activity: [S("person_id", "STRING", "REQUIRED"), S("season", "INT64"), S("business_line"), S("camp_sessions", "INT64"), S("bookings", "INT64"), S("guests", "INT64"), S("built_at", "TIMESTAMP")],
  household_activity: [
    S("household_id", "STRING", "REQUIRED"), S("season", "INT64"), S("business_line"), S("camp_sessions", "INT64"), S("campers", "INT64"), S("bookings", "INT64"), S("guests", "INT64"),
    S("first_season", "INT64"), S("latest_season", "INT64"), S("built_at", "TIMESTAMP"),
  ],
};
/** Self-check only (scratch): the records' keys into the marts, to count the marts' totals in SQL. */
const SCRATCH_SCHEMAS: Record<string, TableField[]> = {
  activity_keys: [S("kind", "STRING", "REQUIRED"), S("activity_key", "STRING", "REQUIRED")],
};
/** Tables replaced by each build; the rest are appended to. */
const REPLACED = new Set(["source_records", "people", "households", "household_members", "match_links", "match_guards", "build_state", "search_keys", "person_activity", "household_activity", "activity_keys"]);

const addr = (a: { line1: string | null; line2: string | null; city: string | null; state: string | null; zip: string | null } | null) => ({
  address_line1: a?.line1 ?? null, address_line2: a?.line2 ?? null, city: a?.city ?? null, state: a?.state ?? null, zip: a?.zip ?? null,
});

/**
 * Adds a source table's rows to `out` one at a time: out.push(...rows) passes
 * every row as an argument, which overflows the stack past ~100k rows
 * (FareHarbor has more; it stopped every build after PR 7's deploy).
 */
export function appendRecords(out: ContactRecord[], source: ContactSource, rows: Record<string, unknown>[]) {
  for (const r of rows) out.push(fromRow(source, r));
  return out;
}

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
      appendRecords(out, s, rows);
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
    const schema = SCHEMAS[name] ?? SCRATCH_SCHEMAS[name];
    const dir = await mkdtemp(join(tmpdir(), "build-"));
    try {
      const file = join(dir, "rows.json");
      await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n"));
      await this.retrying(() =>
        this.bq.dataset(this.outDataset).table(this.out(name)).load(file, {
          sourceFormat: "NEWLINE_DELIMITED_JSON",
          writeDisposition: REPLACED.has(name) ? "WRITE_TRUNCATE" : "WRITE_APPEND",
          createDisposition: "CREATE_IF_NEEDED",
          schema: { fields: schema },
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
    await this.load("search_keys", res.searchKeys.map((k) => ({ person_id: k.personId, kind: k.kind, value: k.value, built_at: builtAt })));
    if (res.idChanges.length) await this.load("person_id_changes", res.idChanges.map((c) => ({ changed_at: builtAt, kind: c.kind, old_id: c.oldId, new_id: c.newId, reason: c.reason })));
  }

  /** Enrolled sessions per camper hash, season and line. A marts table not built yet reads as empty. */
  async readCampActivity(): Promise<CampActivityRow[]> {
    if (!(await this.exists("marts", "fct_campminder_enrollments"))) return [];
    const rows = await this.query(
      `SELECT camper_hash, season, business_line, COUNT(*) AS sessions FROM \`marts.fct_campminder_enrollments\`
       WHERE status_code = 'EN' AND camper_hash IS NOT NULL AND season IS NOT NULL
       GROUP BY camper_hash, season, business_line`,
    );
    return rows.map((r) => ({ camperHash: String(r.camper_hash), season: Number(r.season), businessLine: String(r.business_line ?? "unassigned"), sessions: Number(r.sessions) }));
  }

  /**
   * Bookings that weren't cancelled and belong to a record of the latest
   * build (FareHarbor source_id is company:uuid), by the calendar year of the
   * service date.
   */
  async readBookingActivity(): Promise<BookingActivityRow[]> {
    if (!(await this.exists("marts", "fct_fareharbor_bookings")) || !(await this.exists(this.outDataset, this.out("source_records")))) return [];
    const rows = await this.query(
      `SELECT b.booking_uuid, EXTRACT(YEAR FROM b.service_date) AS season, b.business_line, b.guests
       FROM \`marts.fct_fareharbor_bookings\` b
       WHERE b.status IS DISTINCT FROM 'cancelled' AND b.service_date IS NOT NULL
         AND b.booking_uuid IN (SELECT REGEXP_EXTRACT(source_id, r'[^:]+$') FROM \`${this.outDataset}.${this.out("source_records")}\` WHERE source = 'fareharbor')`,
    );
    return rows.map((r) => ({ bookingUuid: String(r.booking_uuid), season: Number(r.season), businessLine: String(r.business_line ?? "unassigned"), guests: Number(r.guests ?? 0) }));
  }

  async writeActivity(res: ActivityResult, builtAt: string) {
    await this.load("person_activity", res.people.map((a) => ({
      person_id: a.personId, season: a.season, business_line: a.businessLine, camp_sessions: a.campSessions, bookings: a.bookings, guests: a.guests, built_at: builtAt,
    })));
    await this.load("household_activity", res.households.map((a) => ({
      household_id: a.householdId, season: a.season, business_line: a.businessLine, camp_sessions: a.campSessions, campers: a.campers, bookings: a.bookings, guests: a.guests,
      first_season: a.firstSeason, latest_season: a.latestSeason, built_at: builtAt,
    })));
  }

  async readActivityTotals(): Promise<ActivityTotals> {
    const rows = await this.query(
      `SELECT IFNULL(SUM(camp_sessions), 0) AS camp_sessions, IFNULL(SUM(bookings), 0) AS bookings, IFNULL(SUM(guests), 0) AS guests
       FROM \`${this.outDataset}.${this.out("person_activity")}\``,
    );
    const r = rows[0] ?? {};
    return { campSessions: Number(r.camp_sessions ?? 0), bookings: Number(r.bookings ?? 0), guests: Number(r.guests ?? 0) };
  }

  /** Scratch only: loads the keys, then counts the marts' own rows for them in SQL. */
  async martTotalsFor(keys: ActivityKey[]): Promise<ActivityTotals> {
    if (!this.prefix) throw new Error("only the self-check's scratch store counts mart totals");
    await this.load("activity_keys", keys.map((k) => ({ kind: k.kind, activity_key: k.key })));
    const t = `\`${this.outDataset}.${this.out("activity_keys")}\``;
    const rows = await this.query(
      `WITH k AS (SELECT DISTINCT kind, activity_key FROM ${t}),
       b AS (SELECT f.guests FROM \`marts.fct_fareharbor_bookings\` f JOIN k ON k.kind = 'booking' AND k.activity_key = f.booking_uuid
             WHERE f.status IS DISTINCT FROM 'cancelled' AND f.service_date IS NOT NULL)
       SELECT
         (SELECT COUNT(*) FROM \`marts.fct_campminder_enrollments\` e JOIN k ON k.kind = 'camper' AND k.activity_key = e.camper_hash
          WHERE e.status_code = 'EN' AND e.season IS NOT NULL) AS camp_sessions,
         (SELECT COUNT(*) FROM b) AS bookings,
         (SELECT IFNULL(SUM(guests), 0) FROM b) AS guests`,
    );
    const r = rows[0] ?? {};
    return { campSessions: Number(r.camp_sessions ?? 0), bookings: Number(r.bookings ?? 0), guests: Number(r.guests ?? 0) };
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
    for (const name of [...Object.keys(SCHEMAS), ...Object.keys(SCRATCH_SCHEMAS)]) {
      const t = this.bq.dataset(this.outDataset).table(this.out(name));
      if ((await t.exists())[0]) await t.delete();
    }
  }
}
