import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BigQuery, type TableField } from "@google-cloud/bigquery";
import { fromRow, isRateLimit } from "../bigqueryStore.js";
import type { AidRule } from "@dash/shared";
import type { ContactRecord, ContactSource } from "../types.js";
import type { ActivityKey, ActivityResult, BookingActivityRow, CampActivityRow } from "./activity.js";
import type { AidCreditRow, AidResult } from "./aid.js";
import { DEFAULT_SETTINGS, type BuildResult, type FamilyLink, type MatchSettings, type PreviousIds } from "./build.js";
import { familyLinksFrom, type HubspotFact, type HubspotPersonInput, type HubspotPreview, type PersonHubspotItem } from "./hubspot.js";
import type { PersonKind } from "../types.js";
import type { DetailMarts, DetailResult } from "./details.js";
import type { ActivityTotals, AidTotals, BuildStore, DetailCounts } from "./store.js";
import { cleanSchool } from "@dash/shared";

/**
 * Sources read into matching. HubSpot (PR 10b) is read every run: into the
 * live build once an admin turns it on, otherwise only into its preview.
 */
const SOURCES: ContactSource[] = ["campminder", "fareharbor", "hubspot", "shopify", "square"];
/** Bump when the matching rules change, so the next run rebuilds even if no source did. */
export const BUILD_VERSION = "6";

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
  // PR 8: financial aid. Candidates are every credit category and line item
  // in Campminder's Financial report (so the API never reads the marts);
  // household_aid uses the rules an admin ticked. Amounts in cents.
  aid_candidates: [S("kind", "STRING", "REQUIRED"), S("value", "STRING", "REQUIRED"), S("lines", "INT64"), S("total_cents", "INT64"), S("built_at", "TIMESTAMP")],
  household_aid: [S("household_id", "STRING", "REQUIRED"), S("season", "INT64"), S("aid", "BOOL"), S("amount_cents", "INT64"), S("lines", "INT64"), S("built_at", "TIMESTAMP")],
  // PR 7b: full detail, copied from the marts for the people of the latest build only.
  camper_sessions: [
    S("person_id", "STRING", "REQUIRED"), S("season", "INT64"), S("session_name"), S("program"), S("business_line"), S("status_code"), S("status"),
    S("week_start", "INT64"), S("week_end", "INT64"), S("session_start", "DATE"), S("session_end", "DATE"),
    S("gender"), S("camp_grade"), S("school_grade"), S("school"), S("years_as_camper", "INT64"), S("built_at", "TIMESTAMP"),
  ],
  person_bookings: [
    S("person_id", "STRING", "REQUIRED"), S("booking_uuid", "STRING", "REQUIRED"), S("season", "INT64"), S("business_line"), S("company"), S("item_name"), S("status"),
    S("service_date", "DATE"), S("booked_date", "DATE"), S("guests", "INT64"), S("customer_breakdown"), S("revenue_cents", "INT64"), S("built_at", "TIMESTAMP"),
  ],
  money_lines: [
    S("person_id", "STRING", "REQUIRED"), S("season", "INT64"), S("line_type"), S("category"), S("item"), S("session_name"), S("post_date", "DATE"), S("amount_cents", "INT64"), S("built_at", "TIMESTAMP"),
  ],
  household_facts: [
    S("household_id", "STRING", "REQUIRED"), S("season", "INT64"), S("lat", "FLOAT64"), S("lon", "FLOAT64"), S("distance_miles", "FLOAT64"),
    S("parent_occupations", "STRING", "REPEATED"), S("heard_about"), S("built_at", "TIMESTAMP"),
  ],
  school_spellings: [S("entered", "STRING", "REQUIRED"), S("campers", "INT64"), S("built_at", "TIMESTAMP")],
  // PR 10b: what HubSpot would change (counts, and the people, households and links to check), and the person page's HubSpot section.
  hubspot_preview: [S("built_at", "TIMESTAMP"), S("metric"), S("dimension"), S("value", "INT64")],
  hubspot_preview_items: [
    S("item_kind", "STRING", "REQUIRED"), S("rule"), S("hubspot_ids", "STRING", "REPEATED"), S("hubspot_name"), S("hubspot_kind"), S("person_id"), S("person_name"),
    S("household_id"), S("household_label"), S("n", "INT64"), S("built_at", "TIMESTAMP"),
  ],
  person_hubspot: [S("person_id", "STRING", "REQUIRED"), S("item_kind", "STRING", "REQUIRED"), S("item_name"), S("item_date", "DATE"), S("built_at", "TIMESTAMP")],
  // PR 10: HubSpot's lists for Settings → HubSpot, copied from raw_contacts (metadata and counts only).
  hubspot_catalog: [
    S("catalog_kind", "STRING", "REQUIRED"), S("name"), S("label"), S("field_type"), S("choice_values", "STRING", "REPEATED"), S("choice_labels", "STRING", "REPEATED"),
    S("n", "INT64"), S("read_at", "TIMESTAMP"),
  ],
};
/** Self-check only (scratch): the records' keys into the marts, to count the marts' totals in SQL. */
const SCRATCH_SCHEMAS: Record<string, TableField[]> = {
  activity_keys: [S("kind", "STRING", "REQUIRED"), S("activity_key", "STRING", "REQUIRED")],
  aid_keys: [S("camper_hash", "STRING", "REQUIRED"), S("households", "INT64")],
  aid_rules_probe: [S("kind", "STRING", "REQUIRED"), S("value", "STRING", "REQUIRED")],
};
/** Tables replaced by each build; the rest are appended to. */
const REPLACED = new Set([
  "source_records", "people", "households", "household_members", "match_links", "match_guards", "build_state", "search_keys", "person_activity", "household_activity", "activity_keys",
  "aid_candidates", "household_aid", "aid_keys", "aid_rules_probe",
  "camper_sessions", "person_bookings", "money_lines", "household_facts", "school_spellings",
  "hubspot_preview", "hubspot_preview_items", "person_hubspot",
]);

const addr = (a: { line1: string | null; line2: string | null; city: string | null; state: string | null; zip: string | null } | null) => ({
  address_line1: a?.line1 ?? null, address_line2: a?.line2 ?? null, city: a?.city ?? null, state: a?.state ?? null, zip: a?.zip ?? null,
});

const aidTotals = (r: Record<string, unknown>): AidTotals => ({
  categoryLines: Number(r.category_lines ?? 0), categoryCents: Number(r.category_cents ?? 0), itemLines: Number(r.item_lines ?? 0),
  itemCents: Number(r.item_cents ?? 0), householdLines: Number(r.household_lines ?? 0), householdCents: Number(r.household_cents ?? 0),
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
    // HubSpot's family links and the switch (PR 10b) change the build too.
    const links = (await this.exists(this.rawDataset, "hubspot_links"))
      ? await this.query(
          `SELECT COUNT(*) AS n, BIT_XOR(FARM_FINGERPRINT(CONCAT(contact_id, '|', IFNULL(to_id, '')))) AS x FROM \`${this.rawDataset}.hubspot_links\` WHERE relation = 'parent_of'`,
        )
      : [];
    const hubspotOn = await this.readHubspotOn();
    // A removal (or its undo) rebuilds at once, before ingestion drops the records.
    const removals = (await this.exists(this.adminDataset, "removals"))
      ? await this.query(`SELECT COUNT(*) AS n, BIT_XOR(FARM_FINGERPRINT(\`hash\`)) AS x FROM \`${this.adminDataset}.removals\``)
      : [];
    const text = JSON.stringify({ v: BUILD_VERSION, settings, hubspotOn, links: links.map((r) => [String(r.n), String(r.x)]), removals: removals.map((r) => [String(r.n), String(r.x)]), rows: rows.map((r) => [r.t, String(r.n), String(r.x)]).sort() });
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
    if (rows.length === 0) {
      // Nothing to load (no HubSpot yet, say): an empty file isn't loaded; the table is created or emptied instead.
      if (!REPLACED.has(name)) return;
      const t = this.bq.dataset(this.outDataset).table(this.out(name));
      if (!(await t.exists())[0]) await this.retrying(() => t.create({ schema: { fields: schema } }));
      else await this.query(`TRUNCATE TABLE \`${this.outDataset}.${this.out(name)}\``);
      return;
    }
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

  /** HASH is a reserved word in BigQuery, so the column is quoted. */
  async readRemovalHashes() {
    if (!(await this.exists(this.adminDataset, "removals"))) return [];
    const rows = await this.query(`SELECT DISTINCT \`hash\` AS h FROM \`${this.adminDataset}.removals\` WHERE \`hash\` IS NOT NULL`);
    return rows.map((r) => String(r.h));
  }

  /**
   * The credit lines aid is chosen from: not reversed, not a reversal. Cents,
   * positive for a credit. An empty category or item counts as none, as the
   * build's reader treats it. A rule matches with equality joins (BigQuery
   * refuses EXISTS with OR as a join condition: found by the PR 8 deploy).
   */
  private creditsSql() {
    return `SELECT person_hash, season, NULLIF(category, '') AS category, NULLIF(item_group, '') AS item, CAST(ROUND(-amount * 100) AS INT64) AS cents
      FROM \`marts.fct_campminder_transactions\`
      WHERE type = 'credit' AND NOT is_reversed AND NOT is_reversal AND season IS NOT NULL`;
  }

  async readAidCredits(): Promise<AidCreditRow[]> {
    if (!(await this.exists("marts", "fct_campminder_transactions"))) return [];
    const rows = await this.query(
      `SELECT person_hash, season, category, item, COUNT(*) AS lines, SUM(cents) AS cents FROM (${this.creditsSql()})
       GROUP BY person_hash, season, category, item`,
    );
    const s = (v: unknown) => (typeof v === "string" && v ? v : null);
    return rows.map((r) => ({ personHash: s(r.person_hash), season: Number(r.season), category: s(r.category), item: s(r.item), lines: Number(r.lines), cents: Number(r.cents ?? 0) }));
  }

  async readAidRules(): Promise<AidRule[]> {
    if (!(await this.exists(this.adminDataset, "aid_rules"))) return [];
    const rows = await this.query(`SELECT kind, value FROM \`${this.adminDataset}.aid_rules\` WHERE kind IN ('category', 'item') AND value IS NOT NULL`);
    return rows.map((r) => ({ kind: r.kind as AidRule["kind"], value: String(r.value) }));
  }

  async writeAid(res: AidResult, builtAt: string) {
    await this.load("aid_candidates", res.candidates.map((c) => ({ kind: c.kind, value: c.value, lines: c.lines, total_cents: c.cents, built_at: builtAt })));
    await this.load("household_aid", res.households.map((h) => ({ household_id: h.householdId, season: h.season, aid: h.cents > 0, amount_cents: h.cents, lines: h.lines, built_at: builtAt })));
  }

  async readAidTotals(): Promise<AidTotals> {
    const c = `\`${this.outDataset}.${this.out("aid_candidates")}\``;
    const h = `\`${this.outDataset}.${this.out("household_aid")}\``;
    const rows = await this.query(
      `SELECT
         (SELECT IFNULL(SUM(lines), 0) FROM ${c} WHERE kind = 'category') AS category_lines,
         (SELECT IFNULL(SUM(total_cents), 0) FROM ${c} WHERE kind = 'category') AS category_cents,
         (SELECT IFNULL(SUM(lines), 0) FROM ${c} WHERE kind = 'item') AS item_lines,
         (SELECT IFNULL(SUM(total_cents), 0) FROM ${c} WHERE kind = 'item') AS item_cents,
         (SELECT IFNULL(SUM(lines), 0) FROM ${h}) AS household_lines,
         (SELECT IFNULL(SUM(amount_cents), 0) FROM ${h}) AS household_cents`,
    );
    return aidTotals(rows[0] ?? {});
  }

  /** Scratch only: loads the campers and rules, then counts the marts' own credit lines for them in SQL. */
  async martAidTotalsFor(keys: Array<{ key: string; households: number }>, rules: AidRule[]): Promise<AidTotals> {
    if (!this.prefix) throw new Error("only the self-check's scratch store counts mart totals");
    if (!(await this.exists("marts", "fct_campminder_transactions"))) return aidTotals({});
    const linked = keys.length > 0 && rules.length > 0;
    if (linked) {
      await this.load("aid_keys", keys.map((k) => ({ camper_hash: k.key, households: k.households })));
      await this.load("aid_rules_probe", rules.map((r) => ({ kind: r.kind, value: r.value })));
    }
    const k = `\`${this.outDataset}.${this.out("aid_keys")}\``;
    const r = `\`${this.outDataset}.${this.out("aid_rules_probe")}\``;
    const rows = await this.query(
      `WITH c AS (${this.creditsSql()})${linked ? `,
       k AS (SELECT camper_hash, MAX(households) AS households FROM ${k} GROUP BY camper_hash),
       r AS (SELECT DISTINCT kind, value FROM ${r}),
       m AS (SELECT c.cents, k.households FROM c JOIN k ON k.camper_hash = c.person_hash
             LEFT JOIN (SELECT value FROM r WHERE kind = 'category') rc ON rc.value = c.category
             LEFT JOIN (SELECT value FROM r WHERE kind = 'item') ri ON ri.value = c.item
             WHERE rc.value IS NOT NULL OR ri.value IS NOT NULL)` : ""}
       SELECT
         (SELECT COUNTIF(category IS NOT NULL) FROM c) AS category_lines,
         (SELECT IFNULL(SUM(IF(category IS NOT NULL, cents, 0)), 0) FROM c) AS category_cents,
         (SELECT COUNTIF(item IS NOT NULL) FROM c) AS item_lines,
         (SELECT IFNULL(SUM(IF(item IS NOT NULL, cents, 0)), 0) FROM c) AS item_cents,
         ${linked ? "(SELECT IFNULL(SUM(households), 0) FROM m)" : "0"} AS household_lines,
         ${linked ? "(SELECT IFNULL(SUM(cents * households), 0) FROM m)" : "0"} AS household_cents`,
    );
    return aidTotals(rows[0] ?? {});
  }

  // ---- PR 7b: full detail ----

  private str(v: unknown) {
    return typeof v === "string" && v ? v : null;
  }
  private date(v: unknown) {
    if (v && typeof v === "object" && "value" in v) return String((v as { value: unknown }).value);
    return this.str(v);
  }
  private int(v: unknown) {
    return v === null || v === undefined || v === "" ? null : Number(v);
  }
  private bookingsWhere() {
    return `b.service_date IS NOT NULL
         AND b.booking_uuid IN (SELECT REGEXP_EXTRACT(source_id, r'[^:]+$') FROM \`${this.outDataset}.${this.out("source_records")}\` WHERE source = 'fareharbor')`;
  }
  private moneyWhere() {
    return `type IN ('debit', 'credit') AND NOT is_reversed AND NOT is_reversal AND season IS NOT NULL AND person_hash IS NOT NULL`;
  }

  async readDetailMarts(): Promise<DetailMarts> {
    const out: DetailMarts = { sessions: [], bookings: [], money: [], schools: [] };
    if (await this.exists("marts", "fct_campminder_enrollments")) {
      const rows = await this.query(
        `SELECT camper_hash, season, session_name, program, business_line, status_code, status, week_start, week_end,
           CAST(session_start AS STRING) AS session_start, CAST(session_end AS STRING) AS session_end,
           gender, camp_grade, school_grade, school, parent_occupations, heard_about, years_as_camper, home_lat, home_lon
         FROM \`marts.fct_campminder_enrollments\`
         WHERE camper_hash IS NOT NULL AND season IS NOT NULL AND session_name IS NOT NULL`,
      );
      for (const r of rows) {
        out.sessions.push({
          camperHash: String(r.camper_hash), season: Number(r.season), sessionName: String(r.session_name), program: this.str(r.program),
          businessLine: String(r.business_line ?? "unassigned"), statusCode: String(r.status_code ?? ""), status: this.str(r.status),
          weekStart: this.int(r.week_start), weekEnd: this.int(r.week_end), start: this.str(r.session_start), end: this.str(r.session_end),
          gender: this.str(r.gender), campGrade: this.str(r.camp_grade), schoolGrade: this.str(r.school_grade), school: cleanSchool(this.str(r.school)),
          parentOccupations: ((r.parent_occupations as string[] | null) ?? []).filter(Boolean), heardAbout: this.str(r.heard_about),
          yearsAsCamper: this.int(r.years_as_camper), homeLat: r.home_lat === null || r.home_lat === undefined ? null : Number(r.home_lat), homeLon: r.home_lon === null || r.home_lon === undefined ? null : Number(r.home_lon),
        });
      }
      const schools = await this.query(
        `SELECT school AS entered, COUNT(DISTINCT IF(status_code = 'EN', camper_hash, NULL)) AS campers
         FROM \`marts.fct_campminder_enrollments\` WHERE school IS NOT NULL GROUP BY 1`,
      );
      for (const r of schools) {
        const entered = cleanSchool(this.str(r.entered));
        if (entered) out.schools.push({ entered: String(r.entered), campers: Number(r.campers ?? 0) });
      }
    }
    if ((await this.exists("marts", "fct_fareharbor_bookings")) && (await this.exists(this.outDataset, this.out("source_records")))) {
      // b.* so the bookings read works before and after customer_breakdown joins the mart.
      const rows = await this.query(
        `SELECT b.*, EXTRACT(YEAR FROM b.service_date) AS visit_year, CAST(b.service_date AS STRING) AS service_day, CAST(b.booked_date AS STRING) AS booked_day,
           IF(b.amounts_hidden, NULL, CAST(ROUND(b.revenue * 100) AS INT64)) AS revenue_cents
         FROM \`marts.fct_fareharbor_bookings\` b WHERE ${this.bookingsWhere()}`,
      );
      for (const r of rows) {
        out.bookings.push({
          bookingUuid: String(r.booking_uuid), season: Number(r.visit_year), businessLine: String(r.business_line ?? "unassigned"), company: String(r.company ?? ""),
          item: String(r.item_name ?? "(no item)"), status: this.str(r.status), serviceDate: this.str(r.service_day), bookedDate: this.str(r.booked_day),
          guests: Number(r.guests ?? 0), customerBreakdown: this.str(r.customer_breakdown), revenueCents: this.int(r.revenue_cents),
        });
      }
    }
    if (await this.exists("marts", "fct_campminder_transactions")) {
      const rows = await this.query(
        `SELECT person_hash, season, type AS line_type, category, item, session_name, CAST(post_date AS STRING) AS post_day, CAST(ROUND(amount * 100) AS INT64) AS cents
         FROM \`marts.fct_campminder_transactions\` WHERE ${this.moneyWhere()}`,
      );
      for (const r of rows) {
        out.money.push({
          personHash: String(r.person_hash), season: Number(r.season), type: r.line_type === "credit" ? "credit" : "debit", category: this.str(r.category),
          item: this.str(r.item), sessionName: this.str(r.session_name), postDate: this.str(r.post_day), cents: Number(r.cents ?? 0),
        });
      }
    }
    return out;
  }

  async writeDetails(res: DetailResult, builtAt: string) {
    await this.load("camper_sessions", res.camperSessions.map((x) => ({
      person_id: x.personId, season: x.season, session_name: x.sessionName, program: x.program, business_line: x.businessLine, status_code: x.statusCode, status: x.status,
      week_start: x.weekStart, week_end: x.weekEnd, session_start: x.start, session_end: x.end, gender: x.gender, camp_grade: x.campGrade, school_grade: x.schoolGrade,
      school: x.school, years_as_camper: x.yearsAsCamper, built_at: builtAt,
    })));
    await this.load("person_bookings", res.personBookings.map((b) => ({
      person_id: b.personId, booking_uuid: b.bookingUuid, season: b.season, business_line: b.businessLine, company: b.company, item_name: b.item, status: b.status,
      service_date: b.serviceDate, booked_date: b.bookedDate, guests: b.guests, customer_breakdown: b.customerBreakdown, revenue_cents: b.revenueCents, built_at: builtAt,
    })));
    await this.load("money_lines", res.moneyLines.map((m) => ({
      person_id: m.personId, season: m.season, line_type: m.type, category: m.category, item: m.item, session_name: m.sessionName, post_date: m.postDate, amount_cents: m.cents, built_at: builtAt,
    })));
    await this.load("household_facts", res.householdFacts.map((h) => ({
      household_id: h.householdId, season: h.season, lat: h.lat, lon: h.lon, distance_miles: h.distanceMiles, parent_occupations: h.parentOccupations, heard_about: h.heardAbout, built_at: builtAt,
    })));
    await this.load("school_spellings", res.schools.map((x) => ({ entered: x.entered, campers: x.campers, built_at: builtAt })));
  }

  async readDetailCounts(): Promise<DetailCounts> {
    const t = (n: string) => `\`${this.outDataset}.${this.out(n)}\``;
    const rows = await this.query(
      `SELECT (SELECT COUNT(*) FROM ${t("camper_sessions")}) AS sessions, (SELECT COUNT(*) FROM ${t("person_bookings")}) AS bookings,
         (SELECT COUNT(*) FROM ${t("money_lines")}) AS money_lines, (SELECT IFNULL(SUM(amount_cents), 0) FROM ${t("money_lines")}) AS money_cents`,
    );
    const r = rows[0] ?? {};
    return { sessions: Number(r.sessions ?? 0), bookings: Number(r.bookings ?? 0), moneyLines: Number(r.money_lines ?? 0), moneyCents: Number(r.money_cents ?? 0) };
  }

  /** Scratch only: loads the keys, then counts the marts' own rows for them in SQL. */
  async martDetailCountsFor(keys: ActivityKey[]): Promise<DetailCounts> {
    if (!this.prefix) throw new Error("only the self-check's scratch store counts mart totals");
    await this.load("activity_keys", keys.map((k) => ({ kind: k.kind, activity_key: k.key })));
    const k = `\`${this.outDataset}.${this.out("activity_keys")}\``;
    const has = async (t: string) => this.exists("marts", t);
    const [e, b, m] = [await has("fct_campminder_enrollments"), await has("fct_fareharbor_bookings"), await has("fct_campminder_transactions")];
    const rows = await this.query(
      `WITH k AS (SELECT DISTINCT kind, activity_key FROM ${k})${m ? `,
       m AS (SELECT CAST(ROUND(t.amount * 100) AS INT64) AS cents FROM \`marts.fct_campminder_transactions\` t JOIN k ON k.kind = 'camper' AND k.activity_key = t.person_hash WHERE ${this.moneyWhere()})` : ""}
       SELECT
         ${e ? `(SELECT COUNT(*) FROM \`marts.fct_campminder_enrollments\` x JOIN k ON k.kind = 'camper' AND k.activity_key = x.camper_hash WHERE x.season IS NOT NULL AND x.session_name IS NOT NULL)` : "0"} AS sessions,
         ${b ? `(SELECT COUNT(*) FROM \`marts.fct_fareharbor_bookings\` x JOIN k ON k.kind = 'booking' AND k.activity_key = x.booking_uuid WHERE x.service_date IS NOT NULL)` : "0"} AS bookings,
         ${m ? "(SELECT COUNT(*) FROM m)" : "0"} AS money_lines,
         ${m ? "(SELECT IFNULL(SUM(cents), 0) FROM m)" : "0"} AS money_cents`,
    );
    const r = rows[0] ?? {};
    return { sessions: Number(r.sessions ?? 0), bookings: Number(r.bookings ?? 0), moneyLines: Number(r.money_lines ?? 0), moneyCents: Number(r.money_cents ?? 0) };
  }

  /** Self-check only: drop this store's scratch tables. */
  /**
   * HubSpot's lists (PR 10) for the API, which can't read raw_contacts:
   * customers.hubspot_catalog replaced by a copy of raw_contacts.hubspot_catalog.
   * null before the ingest has read HubSpot.
   */
  async copyHubspotCatalog(): Promise<{ source: number; copied: number } | null> {
    if (!(await this.exists(this.rawDataset, "hubspot_catalog"))) return null;
    const cols = SCHEMAS.hubspot_catalog!.map((f) => f.name).join(", ");
    await this.query(`CREATE OR REPLACE TABLE \`${this.outDataset}.${this.out("hubspot_catalog")}\` AS SELECT ${cols} FROM \`${this.rawDataset}.hubspot_catalog\``);
    const [rows] = await Promise.all([
      this.query(`SELECT (SELECT COUNT(*) FROM \`${this.rawDataset}.hubspot_catalog\`) AS source_rows, (SELECT COUNT(*) FROM \`${this.outDataset}.${this.out("hubspot_catalog")}\`) AS copied_rows`),
    ]);
    return { source: Number(rows[0]?.source_rows ?? 0), copied: Number(rows[0]?.copied_rows ?? 0) };
  }

  // ---- PR 10b: HubSpot ----

  async readFamilyLinks(): Promise<FamilyLink[]> {
    if (!(await this.exists(this.rawDataset, "hubspot_links"))) return [];
    const rows = await this.query(`SELECT contact_id, to_id FROM \`${this.rawDataset}.hubspot_links\` WHERE relation = 'parent_of' AND to_id IS NOT NULL`);
    return familyLinksFrom(rows.map((r) => ({ contactId: String(r.contact_id), toId: String(r.to_id), relation: "parent_of" as const })));
  }

  /** The latest switch row an admin saved (customers-api writes it); off before there is one. */
  async readHubspotOn(): Promise<boolean> {
    if (!(await this.exists(this.adminDataset, "hubspot_join"))) return false;
    const rows = await this.query(`SELECT turned_on FROM \`${this.adminDataset}.hubspot_join\` ORDER BY set_at DESC LIMIT 1`);
    return rows[0]?.turned_on === true;
  }

  async writeHubspotPreview(p: HubspotPreview, builtAt: string) {
    await this.load("hubspot_preview", p.stats.map((x) => ({ built_at: builtAt, metric: x.metric, dimension: x.dimension, value: x.value })));
    await this.load("hubspot_preview_items", p.items.map((i) => ({
      item_kind: i.itemKind, rule: i.rule, hubspot_ids: i.hubspotIds, hubspot_name: i.hubspotName, hubspot_kind: i.hubspotKind, person_id: i.personId, person_name: i.personName,
      household_id: i.householdId, household_label: i.householdLabel, n: i.n, built_at: builtAt,
    })));
  }

  async readHubspotPreviewCounts() {
    const t = (n: string) => `\`${this.outDataset}.${this.out(n)}\``;
    const rows = await this.query(`SELECT (SELECT COUNT(*) FROM ${t("hubspot_preview")}) AS stat_rows, (SELECT COUNT(*) FROM ${t("hubspot_preview_items")}) AS item_rows`);
    return { stats: Number(rows[0]?.stat_rows ?? 0), items: Number(rows[0]?.item_rows ?? 0) };
  }

  async readHubspotPersonInput(): Promise<HubspotPersonInput> {
    const out: HubspotPersonInput = { facts: [], links: [], companies: [], programs: [] };
    if (!(await this.exists(this.rawDataset, "hubspot"))) return out;
    const facts = await this.query(
      `SELECT source_id, kind, CAST(added_at AS STRING) AS added, job_title FROM \`${this.rawDataset}.hubspot\` WHERE kind IN ('participant', 'org_contact')`,
    );
    out.facts = facts.map((r): HubspotFact => ({ contactId: String(r.source_id), kind: String(r.kind) as PersonKind, addedAt: this.str(r.added), jobTitle: this.str(r.job_title) }));
    if (await this.exists(this.rawDataset, "hubspot_links")) {
      const links = await this.query(
        `SELECT contact_id, to_type, to_id, relation FROM \`${this.rawDataset}.hubspot_links\` WHERE relation IN ('company', 'program', 'signer_only') AND to_id IS NOT NULL`,
      );
      out.links = links.map((r) => ({ contactId: String(r.contact_id), toType: String(r.to_type) as "company" | "deal", toId: String(r.to_id), relation: String(r.relation) as "company" | "program" | "signer_only" }));
    }
    if (await this.exists(this.rawDataset, "hubspot_companies")) {
      const rows = await this.query(`SELECT company_id, company_name FROM \`${this.rawDataset}.hubspot_companies\``);
      out.companies = rows.map((r) => ({ companyId: String(r.company_id), name: this.str(r.company_name) }));
    }
    if (await this.exists(this.rawDataset, "hubspot_programs")) {
      const rows = await this.query(`SELECT deal_id, program_name, CAST(program_date AS STRING) AS program_day, pipeline FROM \`${this.rawDataset}.hubspot_programs\``);
      out.programs = rows.map((r) => ({ dealId: String(r.deal_id), name: this.str(r.program_name), date: this.str(r.program_day), pipeline: this.str(r.pipeline) }));
    }
    return out;
  }

  async writeHubspotPeople(items: PersonHubspotItem[], builtAt: string) {
    await this.load("person_hubspot", items.map((i) => ({ person_id: i.personId, item_kind: i.itemKind, item_name: i.itemName, item_date: i.itemDate, built_at: builtAt })));
  }

  async readHubspotPeopleCount() {
    const rows = await this.query(`SELECT COUNT(*) AS item_rows FROM \`${this.outDataset}.${this.out("person_hubspot")}\``);
    return Number(rows[0]?.item_rows ?? 0);
  }

  async dropScratch() {
    if (!this.prefix) throw new Error("only scratch tables can be dropped");
    for (const name of [...Object.keys(SCHEMAS), ...Object.keys(SCRATCH_SCHEMAS)]) {
      const t = this.bq.dataset(this.outDataset).table(this.out(name));
      if ((await t.exists())[0]) await t.delete();
    }
  }
}
