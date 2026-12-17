import { BigQuery, type TableField } from "@google-cloud/bigquery";
import {
  PREVIEW_PAGE_SIZE,
  type PreviewHouseholdDetail,
  type PreviewLinkRow,
  type PreviewListResponse,
  type PreviewPersonDetail,
  type PreviewPersonRow,
  type PreviewSourceRecord,
  type PreviewSummary,
  type PreviewView,
} from "@dash/shared";
import { isRateLimit } from "../bigqueryStore.js";
import type { AccessLogEntry, AdminStore, ListOptions, PreviewStore } from "./store.js";

type Row = Record<string, unknown>;
type Params = Record<string, string | number>;
// Parameter names avoid BigQuery's reserved words (LIMIT, ROWS, AT, HASH…).
const TYPES: Record<string, string> = { id: "STRING", page_limit: "INT64", page_offset: "INT64", reason: "STRING" };

const str = (v: unknown) => (typeof v === "string" ? v : v == null ? null : String(v));
const num = (v: unknown) => (typeof v === "number" ? v : v == null ? 0 : Number(v));
const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
const TS = (col: string) => `FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%SZ', ${col})`;

const personRow = (r: Row): PreviewPersonRow => ({
  personId: String(r.person_id), kind: str(r.kind) ?? "customer", firstName: str(r.first_name), lastName: str(r.last_name),
  emails: arr(r.emails), phones: arr(r.phones), sources: arr(r.sources), recordCount: num(r.record_count), householdCount: num(r.household_count),
});
const address = (r: Row) => (r.address_line1 || r.city || r.zip ? { line1: str(r.address_line1), line2: str(r.address_line2), city: str(r.city), state: str(r.state), zip: str(r.zip) } : null);
const side = (v: unknown) => {
  const s = (v ?? {}) as Row;
  return { record: String(s.record ?? ""), source: str(s.source) ?? String(s.record ?? "").split(":")[0]!, firstName: str(s.first_name), lastName: str(s.last_name), personId: str(s.person_id) };
};
const linkRow = (r: Row): PreviewLinkRow => ({ rule: String(r.rule), blocked: r.blocked === true, reason: str(r.reason), a: side(r.a), b: side(r.b) });
const sourceRecord = (r: Row): PreviewSourceRecord => ({
  record: String(r.record), source: String(r.source), sourceId: String(r.source_id), kind: str(r.kind) ?? "customer", personId: String(r.person_id),
  firstName: str(r.first_name), lastName: str(r.last_name), emails: arr(r.emails), phones: arr(r.phones), addressKey: str(r.address_key), guarded: num(r.guarded),
});
const idChangeRow = (r: Row) => ({ changedAt: str(r.changed_at), kind: String(r.kind), oldId: String(r.old_id), newId: String(r.new_id), reason: String(r.reason) });

/**
 * BigQuery, as the customers-api account: reads the `customers` tables the
 * build writes. Every query takes typed parameters; table names are fixed.
 * A table the build hasn't written yet reads as empty.
 */
export class BigQueryPreviewStore implements PreviewStore {
  readonly bq: BigQuery;
  private readonly known = new Set<string>();
  constructor(
    projectId: string,
    private readonly location = "US",
    private readonly dataset = "customers",
  ) {
    this.bq = new BigQuery({ projectId });
  }

  private t(name: string) {
    return `\`${this.dataset}.${name}\``;
  }
  /** Existing tables are remembered; a missing one is asked about again next time. */
  private async has(...names: string[]) {
    for (const n of names) {
      if (this.known.has(n)) continue;
      const [e] = await this.bq.dataset(this.dataset).table(n).exists();
      if (!e) return false;
      this.known.add(n);
    }
    return true;
  }
  async query(sql: string, params: Params = {}): Promise<Row[]> {
    const types = Object.fromEntries(Object.keys(params).map((k) => [k, TYPES[k]!]));
    for (let attempt = 0; ; attempt++) {
      try {
        const [rows] = await this.bq.query({ query: sql, params, types, location: this.location });
        return rows as Row[];
      } catch (err) {
        if (attempt >= 3 || !isRateLimit(err)) throw err;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  }

  /** Tables the preview reads that the build hasn't written (self-check). */
  async missingTables(names: string[]) {
    const out: string[] = [];
    for (const n of names) if (!(await this.has(n))) out.push(n);
    return out;
  }

  async summary(): Promise<PreviewSummary> {
    if (!(await this.has("match_stats"))) return { builtAt: null, stats: [] };
    const rows = await this.query(
      `SELECT ${TS("built_at")} AS built_at, metric, dimension, value FROM ${this.t("match_stats")}
       WHERE built_at = (SELECT MAX(built_at) FROM ${this.t("match_stats")}) ORDER BY metric, dimension`,
    );
    return { builtAt: str(rows[0]?.built_at), stats: rows.map((r) => ({ metric: String(r.metric), dimension: String(r.dimension), value: num(r.value) })) };
  }

  /** Records keyed as the links name them, with the fields each side shows. */
  private recordsCte() {
    return `r AS (SELECT CONCAT(source, ':', source_id) AS record, source, first_name, last_name, person_id, household_ids FROM ${this.t("source_records")})`;
  }
  private linkSelect() {
    return `l.rule, l.blocked, l.reason,
      STRUCT(l.a_record AS record, ra.source AS source, ra.first_name AS first_name, ra.last_name AS last_name, ra.person_id AS person_id) AS a,
      STRUCT(l.b_record AS record, rb.source AS source, rb.first_name AS first_name, rb.last_name AS last_name, rb.person_id AS person_id) AS b
      FROM ${this.t("match_links")} l LEFT JOIN r ra ON ra.record = l.a_record LEFT JOIN r rb ON rb.record = l.b_record`;
  }

  /** The SQL for one list view: a CTE `f` and its ORDER BY. */
  listSql(view: PreviewView): { tables: string[]; f: string; order: string; params?: (o: ListOptions) => Params } {
    const people = `SELECT person_id, kind, first_name, last_name, emails, phones, sources, record_count, ARRAY_LENGTH(household_ids) AS household_count FROM ${this.t("people")}`;
    switch (view) {
      case "largest_people":
        return { tables: ["people"], f: people, order: "record_count DESC, person_id" };
      case "overlap":
        return { tables: ["people"], f: `${people} WHERE ARRAY_LENGTH(sources) > 1`, order: "record_count DESC, person_id" };
      case "largest_households":
        return {
          tables: ["households"],
          f: `SELECT household_id, label, city, state, zip, member_count, camper_count, guardian_count, campminder_household_ids FROM ${this.t("households")}`,
          order: "member_count DESC, household_id",
        };
      case "kept_apart":
        // A stable shuffle, so a page mixes rules and reasons.
        return {
          tables: ["match_links", "source_records"],
          f: `SELECT FARM_FINGERPRINT(CONCAT(l.a_record, '|', l.b_record)) AS k, ${this.linkSelect()} WHERE l.blocked AND (@reason = '' OR l.reason = @reason)`,
          order: "k",
          params: (o) => ({ reason: o.reason ?? "" }),
        };
      case "guarded":
        return { tables: ["match_guards"], f: `SELECT kind, value, last_names, records FROM ${this.t("match_guards")}`, order: "records DESC, kind, value" };
      case "id_changes":
        return {
          tables: ["person_id_changes"],
          f: `SELECT changed_at AS t, ${TS("changed_at")} AS changed_at, kind, old_id, new_id, reason FROM ${this.t("person_id_changes")}`,
          order: "t DESC, kind, old_id",
        };
    }
  }

  async list(view: PreviewView, opts: ListOptions): Promise<PreviewListResponse> {
    const pageSize = opts.pageSize ?? PREVIEW_PAGE_SIZE;
    const s = this.listSql(view);
    let total = 0;
    let rows: Row[] = [];
    if (await this.has(...s.tables)) {
      const ctes = [view === "kept_apart" ? this.recordsCte() : null, `f AS (${s.f})`].filter(Boolean).join(", ");
      const out = await this.query(
        `WITH ${ctes} SELECT (SELECT COUNT(*) FROM f) AS total, ARRAY(SELECT AS STRUCT * FROM f ORDER BY ${s.order} LIMIT @page_limit OFFSET @page_offset) AS page_rows`,
        { page_limit: pageSize, page_offset: (opts.page - 1) * pageSize, ...(s.params?.(opts) ?? {}) },
      );
      total = num(out[0]?.total);
      rows = (out[0]?.page_rows as Row[] | undefined) ?? [];
    }
    const base = { page: opts.page, pageSize, total };
    switch (view) {
      case "largest_people":
      case "overlap":
        return { view, ...base, rows: rows.map(personRow) };
      case "largest_households":
        return {
          view, ...base,
          rows: rows.map((r) => ({
            householdId: String(r.household_id), label: String(r.label ?? "Household"), city: str(r.city), state: str(r.state), zip: str(r.zip),
            memberCount: num(r.member_count), camperCount: num(r.camper_count), guardianCount: num(r.guardian_count), campminderHouseholdIds: arr(r.campminder_household_ids),
          })),
        };
      case "kept_apart":
        return { view, ...base, rows: rows.map(linkRow) };
      case "guarded":
        return { view, ...base, rows: rows.map((r) => ({ kind: String(r.kind), value: String(r.value), lastNames: num(r.last_names), records: num(r.records) })) };
      case "id_changes":
        return { view, ...base, rows: rows.map(idChangeRow) };
    }
  }

  private sourceRecordSql(where: string) {
    return `SELECT CONCAT(source, ':', source_id) AS record, source, source_id, kind, person_id, first_name, last_name, emails, phones, address_key, guarded
      FROM ${this.t("source_records")} WHERE ${where} ORDER BY source, source_id LIMIT 500`;
  }

  async person(id: string): Promise<PreviewPersonDetail | null> {
    if (!(await this.has("people", "source_records", "match_links", "households", "household_members"))) return null;
    const [people, records, links, households, changes] = await Promise.all([
      this.query(`SELECT *, ARRAY_LENGTH(household_ids) AS household_count FROM ${this.t("people")} WHERE person_id = @id`, { id }),
      this.query(this.sourceRecordSql("person_id = @id"), { id }),
      this.query(
        `WITH ${this.recordsCte()}, mine AS (SELECT record FROM r WHERE person_id = @id)
         SELECT ${this.linkSelect()} WHERE l.a_record IN (SELECT record FROM mine) OR l.b_record IN (SELECT record FROM mine)
         ORDER BY l.blocked, l.rule, l.a_record, l.b_record LIMIT 500`,
        { id },
      ),
      this.query(
        `SELECT h.household_id, h.label, h.member_count FROM ${this.t("household_members")} m JOIN ${this.t("households")} h USING (household_id)
         WHERE m.person_id = @id ORDER BY h.household_id`,
        { id },
      ),
      (await this.has("person_id_changes"))
        ? this.query(`SELECT ${TS("changed_at")} AS changed_at, kind, old_id, new_id, reason FROM ${this.t("person_id_changes")} WHERE old_id = @id OR new_id = @id ORDER BY changed_at DESC LIMIT 50`, { id })
        : Promise.resolve([] as Row[]),
    ]);
    const p = people[0];
    if (!p) return null;
    return {
      person: { ...personRow(p), address: address(p), birthYear: p.birth_year == null ? null : num(p.birth_year), emailConsent: typeof p.email_consent === "boolean" ? p.email_consent : null },
      households: households.map((h) => ({ householdId: String(h.household_id), label: String(h.label ?? "Household"), memberCount: num(h.member_count) })),
      records: records.map(sourceRecord),
      links: links.map(linkRow),
      idChanges: changes.map(idChangeRow),
    };
  }

  async household(id: string): Promise<PreviewHouseholdDetail | null> {
    if (!(await this.has("people", "source_records", "match_links", "households", "household_members"))) return null;
    const [households, members, records, links] = await Promise.all([
      this.query(`SELECT * FROM ${this.t("households")} WHERE household_id = @id`, { id }),
      this.query(
        `SELECT m.person_id, m.role, p.kind, p.first_name, p.last_name, p.sources, p.record_count
         FROM ${this.t("household_members")} m JOIN ${this.t("people")} p USING (person_id)
         WHERE m.household_id = @id ORDER BY m.role, p.last_name, p.first_name, m.person_id`,
        { id },
      ),
      this.query(this.sourceRecordSql("@id IN UNNEST(household_ids)"), { id }),
      this.query(
        `WITH ${this.recordsCte()}, mine AS (SELECT record FROM r WHERE @id IN UNNEST(household_ids))
         SELECT ${this.linkSelect()} WHERE STARTS_WITH(l.rule, 'household_') AND (l.a_record IN (SELECT record FROM mine) OR l.b_record IN (SELECT record FROM mine))
         ORDER BY l.blocked, l.rule, l.a_record, l.b_record LIMIT 500`,
        { id },
      ),
    ]);
    const h = households[0];
    if (!h) return null;
    return {
      household: {
        householdId: String(h.household_id), label: String(h.label ?? "Household"), city: str(h.city), state: str(h.state), zip: str(h.zip),
        memberCount: num(h.member_count), camperCount: num(h.camper_count), guardianCount: num(h.guardian_count), campminderHouseholdIds: arr(h.campminder_household_ids), address: address(h),
      },
      members: members.map((m) => ({ personId: String(m.person_id), role: String(m.role), kind: str(m.kind) ?? "customer", firstName: str(m.first_name), lastName: str(m.last_name), sources: arr(m.sources), recordCount: num(m.record_count) })),
      records: records.map(sourceRecord),
      links: links.map(linkRow),
    };
  }
}

const F = (name: string, type: string, mode?: "REQUIRED"): TableField => ({ name, type, ...(mode ? { mode } : {}) });
export const ADMIN_SCHEMAS: Record<string, TableField[]> = {
  access_log: [F("opened_at", "TIMESTAMP", "REQUIRED"), F("email", "STRING"), F("action", "STRING"), F("target_id", "STRING"), F("row_count", "INT64")],
  // Read by the ingest and the build (column `hash`); written by Remove in PR 8.
  removals: [F("hash", "STRING", "REQUIRED"), F("kind", "STRING"), F("removal_id", "STRING"), F("removed_by", "STRING"), F("removed_at", "TIMESTAMP")],
};
/** The access log is kept a year (CUSTOMER_DATABASE.md 3.5): daily partitions that expire. */
const ACCESS_LOG_DAYS = 366;

/**
 * customers_admin, as the customers-api account. Log rows are written by a
 * DML INSERT (a table created moments ago can't take streamed rows yet).
 * `prefix` names the self-check's scratch table ("_selfcheck_access_log").
 */
export class BigQueryAdminStore implements AdminStore {
  private readonly bq: BigQuery;
  private ensured: Promise<void> | null = null;
  constructor(
    projectId: string,
    private readonly location = "US",
    private readonly prefix = "",
    private readonly dataset = "customers_admin",
  ) {
    this.bq = new BigQuery({ projectId });
  }
  private name(n: string) {
    return `${this.prefix}${n}`;
  }

  ensureTables() {
    this.ensured ??= (async () => {
      for (const [n, fields] of Object.entries(ADMIN_SCHEMAS)) {
        if (this.prefix && n !== "access_log") continue;
        const t = this.bq.dataset(this.dataset).table(this.name(n));
        if ((await t.exists())[0]) continue;
        await t.create({
          schema: { fields },
          ...(n === "access_log" ? { timePartitioning: { type: "DAY", field: "opened_at", expirationMs: String(ACCESS_LOG_DAYS * 86_400_000) } } : {}),
        });
      }
    })().catch((err) => {
      this.ensured = null;
      throw err;
    });
    return this.ensured;
  }

  async logAccess(e: AccessLogEntry) {
    await this.ensureTables();
    await this.bq.query({
      query: `INSERT INTO \`${this.dataset}.${this.name("access_log")}\` (opened_at, email, action, target_id, row_count) VALUES (CURRENT_TIMESTAMP(), @email, @action, @target, @row_count)`,
      params: { email: e.email, action: e.action, target: e.targetId, row_count: e.rowCount },
      types: { email: "STRING", action: "STRING", target: "STRING", row_count: "INT64" },
      location: this.location,
    });
  }

  async readAccessLog(action: string, limit: number) {
    const [rows] = await this.bq.query({
      query: `SELECT ${TS("opened_at")} AS opened_at, email, action, target_id, row_count FROM \`${this.dataset}.${this.name("access_log")}\`
              WHERE action = @action ORDER BY opened_at DESC LIMIT @page_limit`,
      params: { action, page_limit: limit },
      types: { action: "STRING", page_limit: "INT64" },
      location: this.location,
    });
    return (rows as Row[]).map((r) => ({ at: String(r.opened_at), email: String(r.email), action: String(r.action), targetId: str(r.target_id) || null, rowCount: num(r.row_count) }));
  }

  /** The same query ingestion runs on removals (bigqueryStore.ts), here as a probe. */
  async countRemovals() {
    const [rows] = await this.bq.query({
      query: `SELECT COUNT(*) AS n FROM (SELECT DISTINCT \`hash\` AS h FROM \`${this.dataset}.removals\` WHERE \`hash\` IS NOT NULL)`,
      location: this.location,
    });
    return num((rows as Row[])[0]?.n);
  }

  /** Self-check only: drop the scratch table. */
  async dropScratch() {
    if (!this.prefix) throw new Error("only scratch tables can be dropped");
    const t = this.bq.dataset(this.dataset).table(this.name("access_log"));
    if ((await t.exists())[0]) await t.delete();
  }
}
