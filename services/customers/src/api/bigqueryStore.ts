import { BigQuery, type TableField } from "@google-cloud/bigquery";
import {
  type AidCandidate,
  type AidRule,
  type CrmHubspotCatalog,
  type CrmHubspotSettings,
  type CrmHubspotSwitch,
  HUBSPOT_PREVIEW_PAGE_SIZE,
  type HubspotPreviewView,
  parseCrmHubspotSettings,
  CRM_SEARCH_LIMIT,
  type CrmAidRow,
  type CrmNote,
  type CrmRemovalRow,
  type CrmActivityRow,
  type CrmHouseholdDetail,
  type CrmHouseholdFacts,
  type CrmMoneyResponse,
  type CrmPersonDetail,
  type CrmSearchPerson,
  type NoteTargetKind,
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
import type { ParsedSearch } from "../match/search.js";
import {
  bookingOrder,
  camperSeasons,
  CARD_PATTERN,
  moneyBySeason,
  sessionOrder,
  shapeMember,
  toBooking,
  toSession,
  type StoreDetail,
  SSN_PATTERN,
  type AccessLogEntry,
  type AdminStore,
  hubspotCatalogFrom,
  type CrmStore,
  type ListOptions,
  type NoteTarget,
  type PreviewStore,
  type RemovalInfo,
  type RemovalWrite,
  hubspotPreviewPage,
  type HubspotPreviewPage,
  toHubspotItems,
} from "./store.js";

type Row = Record<string, unknown>;
/**
 * Short queries run without creating a BigQuery job (jobs.query answers
 * directly), which saves a round trip or two on every page.
 */
const QUICK_QUERIES = "JOB_CREATION_OPTIONAL" as const;
type Params = Record<string, string | number | boolean | string[]>;
// Parameter names avoid BigQuery's reserved words (LIMIT, ROWS, AT, HASH…).
const TYPES: Record<string, string | string[]> = {
  id: "STRING", page_limit: "INT64", page_offset: "INT64", reason: "STRING", item_kind: "STRING",
  key_value: "STRING", email_prefix: "STRING", first_names: ["STRING"], first_prefix: "STRING", last_name: "STRING", last_prefix: "BOOL", whole_last: "STRING",
};
/** customers_admin, where removals live (the API reads them to hide removed people at once). */
const ADMIN_DATASET = "customers_admin";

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
    this.bq = new BigQuery({ projectId, defaultJobCreationMode: QUICK_QUERIES });
  }

  protected t(name: string) {
    return `\`${this.dataset}.${name}\``;
  }
  /** Existing tables are remembered; a missing one is asked about again next time. */
  protected async has(...names: string[]) {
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
         WHERE m.household_id = @id ORDER BY m.role, LOWER(p.last_name), LOWER(p.first_name), m.person_id`,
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

  /** PR 10: HubSpot's lists for Settings → HubSpot; empty before the build has copied them. */
  async hubspotCatalog(): Promise<CrmHubspotCatalog> {
    if (!(await this.has("hubspot_catalog"))) return hubspotCatalogFrom([]);
    const rows = await this.query(`SELECT catalog_kind, name, label, field_type, choice_values, choice_labels, n, ${TS("read_at")} AS read_at FROM ${this.t("hubspot_catalog")}`);
    return hubspotCatalogFrom(rows.map((r) => ({
      kind: String(r.catalog_kind), name: str(r.name), label: str(r.label), fieldType: str(r.field_type), choiceValues: arr(r.choice_values), choiceLabels: arr(r.choice_labels),
      n: r.n == null ? null : num(r.n), readAt: str(r.read_at),
    })));
  }

  /** PR 10b: Match preview → HubSpot, from what the build wrote; empty before a build has. */
  async hubspotPreview(view: HubspotPreviewView, page: number): Promise<HubspotPreviewPage> {
    if (!(await this.has("hubspot_preview", "hubspot_preview_items"))) return hubspotPreviewPage(null, null, view, page);
    const items = this.t("hubspot_preview_items");
    const [stats, counted, rows] = await Promise.all([
      this.query(`SELECT metric, dimension, value, ${TS("built_at")} AS built_at FROM ${this.t("hubspot_preview")}`),
      this.query(`SELECT COUNT(*) AS total FROM ${items} WHERE item_kind = @item_kind`, { item_kind: view }),
      this.query(
        `SELECT item_kind, rule, hubspot_ids, hubspot_name, hubspot_kind, person_id, person_name, household_id, household_label, n FROM ${items}
         WHERE item_kind = @item_kind ORDER BY LOWER(IFNULL(hubspot_name, '')), IFNULL(hubspot_ids[SAFE_OFFSET(0)], '') LIMIT @page_limit OFFSET @page_offset`,
        { item_kind: view, page_limit: HUBSPOT_PREVIEW_PAGE_SIZE, page_offset: (page - 1) * HUBSPOT_PREVIEW_PAGE_SIZE },
      ),
    ]);
    const state = stats.find((r) => r.metric === "state");
    return {
      builtAt: stats.length ? str(stats[0]!.built_at) : null,
      builtWith: state ? (state.dimension === "on" ? "on" : "off") : null,
      stats: stats.filter((r) => r.metric !== "state").map((r) => ({ metric: String(r.metric), dimension: String(r.dimension), value: num(r.value) })),
      view,
      page,
      pageSize: HUBSPOT_PREVIEW_PAGE_SIZE,
      total: num(counted[0]?.total),
      items: rows.map((r) => ({
        kind: String(r.item_kind) as HubspotPreviewView, rule: str(r.rule), hubspotIds: arr(r.hubspot_ids), hubspotName: str(r.hubspot_name), hubspotKind: str(r.hubspot_kind),
        personId: str(r.person_id), personName: str(r.person_name), householdId: str(r.household_id), householdLabel: str(r.household_label), n: r.n == null ? null : num(r.n),
      })),
    };
  }
}

const activityRow = (r: Row): CrmActivityRow => ({
  season: num(r.season), businessLine: str(r.business_line) ?? "unassigned", campSessions: num(r.camp_sessions),
  ...(r.campers === undefined ? {} : { campers: num(r.campers) }), bookings: num(r.bookings), guests: num(r.guests),
});
const householdRef = (v: unknown) => {
  const h = (v ?? {}) as Row;
  return { householdId: String(h.household_id), label: str(h.label) ?? "Household", role: str(h.role) ?? "other" };
};

/**
 * The preview's store plus what viewers see (search, person and household
 * pages). Searches look up customers.search_keys with typed parameters; the
 * SQL for each kind of search is fixed, never built from the search text.
 */
export class BigQueryCustomersStore extends BigQueryPreviewStore implements CrmStore {
  private removalsReady = false;
  /**
   * "AND <col> NOT IN (removed people)": people an admin removed, hidden at
   * once (the build leaves them out next hour). Empty until removals has its
   * person_id column (the API's ensureTables adds it).
   */
  async notRemoved(col: string) {
    if (!this.removalsReady) {
      const t = this.bq.dataset(ADMIN_DATASET).table("removals");
      if (!(await t.exists())[0]) return "";
      const [meta] = await t.getMetadata();
      if (!(meta.schema?.fields ?? []).some((f: TableField) => f.name === "person_id")) return "";
      this.removalsReady = true;
    }
    return `AND ${col} NOT IN (SELECT person_id FROM \`${ADMIN_DATASET}.removals\` WHERE kind = 'person' AND person_id IS NOT NULL)`;
  }

  /** The person ids a search hits, as a CTE body, and its parameters. */
  hitsSql(s: ParsedSearch): { sql: string; params: Params } {
    const keys = this.t("search_keys");
    const exact = (kind: string, value: string) => ({ sql: `SELECT DISTINCT person_id FROM ${keys} WHERE kind = '${kind}' AND value = @key_value`, params: { key_value: value } });
    switch (s.kind) {
      case "email":
        // The whole key, or the text so far compared without dots (Gmail keys have none).
        return {
          sql: `SELECT DISTINCT person_id FROM ${keys} WHERE kind = 'email'
                AND ((@key_value != '' AND value = @key_value) OR (@email_prefix != '' AND STARTS_WITH(REPLACE(value, '.', ''), @email_prefix)))`,
          params: { key_value: s.email, email_prefix: s.prefix },
        };
      case "phone":
        return exact("phone", s.phone);
      case "zip":
        return exact("zip", s.zip);
      case "address":
        return s.unit
          ? exact("address", `${s.street}|${s.unit}`)
          : { sql: `SELECT DISTINCT person_id FROM ${keys} WHERE kind = 'street' AND (value = @key_value OR STARTS_WITH(value, CONCAT(@key_value, ' ')))`, params: { key_value: s.street } };
      case "name": {
        const first = `SELECT person_id FROM ${keys} WHERE kind = 'first' AND (value IN UNNEST(@first_names) OR (@first_prefix != '' AND STARTS_WITH(value, @first_prefix)))`;
        const last = `SELECT person_id FROM ${keys} WHERE kind = 'last' AND (value = @last_name OR (@last_prefix AND STARTS_WITH(value, @last_name)))`;
        // All the words as one last name ("de la", "de la cruz"): the whole last-name key, or its start.
        const whole = `SELECT person_id FROM ${keys} WHERE kind = 'last' AND @whole_last != '' AND STARTS_WITH(value, @whole_last)`;
        return {
          sql: `(${first} ${s.either ? "UNION DISTINCT" : "INTERSECT DISTINCT"} ${last}) UNION DISTINCT (${whole})`,
          params: { first_names: s.first, first_prefix: s.firstPrefix, last_name: s.last, last_prefix: s.lastPrefix, whole_last: s.wholeLast },
        };
      }
    }
  }

  async search(s: ParsedSearch, limit = CRM_SEARCH_LIMIT) {
    if (!(await this.has("search_keys", "people", "households", "household_members"))) return { total: 0, people: [] };
    const hits = this.hitsSql(s);
    const hidden = await this.notRemoved("p.person_id");
    const out = await this.query(
      `WITH hits AS (${hits.sql}),
       hh AS (
         SELECT m.person_id, ARRAY_AGG(STRUCT(h.household_id AS household_id, h.label AS label, m.role AS role) ORDER BY LOWER(h.label), h.household_id) AS households
         FROM ${this.t("household_members")} m JOIN ${this.t("households")} h USING (household_id)
         WHERE m.person_id IN (SELECT person_id FROM hits)
         GROUP BY m.person_id
       ),
       f AS (
         SELECT p.person_id, p.kind, p.first_name, p.last_name, p.birth_year, p.city, p.state, p.zip, p.sources, hh.households
         FROM ${this.t("people")} p JOIN hits USING (person_id) LEFT JOIN hh USING (person_id)
         WHERE TRUE ${hidden}
       )
       SELECT (SELECT COUNT(*) FROM f) AS total,
         ARRAY(SELECT AS STRUCT * FROM f ORDER BY LOWER(last_name), LOWER(first_name), person_id LIMIT @page_limit) AS page_rows`,
      { ...hits.params, page_limit: limit },
    );
    const rows = (out[0]?.page_rows as Row[] | undefined) ?? [];
    return {
      total: num(out[0]?.total),
      people: rows.map((r): CrmSearchPerson => ({
        personId: String(r.person_id), kind: str(r.kind) ?? "customer", firstName: str(r.first_name), lastName: str(r.last_name),
        birthYear: r.kind === "camper" && r.birth_year != null ? num(r.birth_year) : null, city: str(r.city), state: str(r.state), zip: str(r.zip),
        sources: arr(r.sources), households: Array.isArray(r.households) ? r.households.map(householdRef) : [],
      })),
    };
  }

  async personPage(id: string): Promise<CrmPersonDetail | null> {
    if (!(await this.has("people", "households", "household_members"))) return null;
    const hidden = await this.notRemoved("person_id");
    const [people, households, activity, detail] = await Promise.all([
      this.query(
        `SELECT person_id, kind, first_name, last_name, emails, phones, address_line1, address_line2, city, state, zip, birth_year, email_consent, sources
         FROM ${this.t("people")} WHERE person_id = @id ${hidden}`,
        { id },
      ),
      this.query(
        `SELECT h.household_id, h.label, m.role, h.member_count FROM ${this.t("household_members")} m JOIN ${this.t("households")} h USING (household_id)
         WHERE m.person_id = @id ORDER BY LOWER(h.label), h.household_id`,
        { id },
      ),
      (await this.has("person_activity"))
        ? this.query(`SELECT season, business_line, camp_sessions, bookings, guests FROM ${this.t("person_activity")} WHERE person_id = @id ORDER BY season DESC, business_line`, { id })
        : Promise.resolve([] as Row[]),
      this.detail("person_id = @id", id),
    ]);
    const hubspot = (await this.has("person_hubspot"))
      ? await this.query(`SELECT item_kind, item_name, CAST(item_date AS STRING) AS item_day FROM ${this.t("person_hubspot")} WHERE person_id = @id`, { id })
      : [];
    const p = people[0];
    if (!p) return null;
    const camper = p.kind === "camper";
    return {
      person: {
        personId: String(p.person_id), kind: str(p.kind) ?? "customer", firstName: str(p.first_name), lastName: str(p.last_name),
        emails: camper ? [] : arr(p.emails), phones: camper ? [] : arr(p.phones), address: camper ? null : address(p),
        birthYear: camper && p.birth_year != null ? num(p.birth_year) : null, emailConsent: !camper && typeof p.email_consent === "boolean" ? p.email_consent : null, sources: arr(p.sources),
      },
      households: households.map((h) => ({ ...householdRef(h), memberCount: num(h.member_count) })),
      activity: activity.map(activityRow),
      detail: { campminderStarts: {}, ...detail },
      hubspot: toHubspotItems(hubspot.map((r) => ({ kind: String(r.item_kind), name: str(r.item_name), date: str(r.item_day) }))),
    };
  }

  /** The visible members of a household, as a condition on person_id (parameter @id). */
  private async membersOf() {
    return `person_id IN (SELECT person_id FROM ${this.t("household_members")} WHERE household_id = @id ${await this.notRemoved("person_id")})`;
  }

  /** PR 7b: camp sessions (any status), what Campminder says per season, and bookings, for the people `where` picks. */
  private async detail(where: string, id: string): Promise<StoreDetail> {
    const [hasSessions, hasBookings] = await Promise.all([this.has("camper_sessions"), this.has("person_bookings")]);
    const [sessions, bookings] = await Promise.all([
      hasSessions
        ? this.query(
            `SELECT person_id, season, session_name, program, business_line, status_code, status, week_start, week_end,
               CAST(session_start AS STRING) AS session_start, CAST(session_end AS STRING) AS session_end, gender, camp_grade, school_grade, school, years_as_camper
             FROM ${this.t("camper_sessions")} WHERE ${where}`,
            { id },
          )
        : Promise.resolve([] as Row[]),
      hasBookings
        ? this.query(
            `SELECT person_id, booking_uuid, season, business_line, company, item_name, status, CAST(service_date AS STRING) AS service_day, CAST(booked_date AS STRING) AS booked_day,
               guests, customer_breakdown, revenue_cents
             FROM ${this.t("person_bookings")} WHERE ${where}`,
            { id },
          )
        : Promise.resolve([] as Row[]),
    ]);
    const n = (v: unknown) => (v == null ? null : num(v));
    const rows = sessions.map((r) => ({
      personId: String(r.person_id), season: num(r.season), sessionName: String(r.session_name ?? ""), program: str(r.program), businessLine: str(r.business_line) ?? "unassigned",
      statusCode: str(r.status_code) ?? "", status: str(r.status), weekStart: n(r.week_start), weekEnd: n(r.week_end), start: str(r.session_start), end: str(r.session_end),
      gender: str(r.gender), campGrade: str(r.camp_grade), schoolGrade: str(r.school_grade), school: str(r.school), yearsAsCamper: n(r.years_as_camper),
    }));
    return {
      sessions: rows.map(toSession).sort(sessionOrder),
      camperSeasons: camperSeasons(rows),
      bookings: bookings
        .map((b) =>
          toBooking({
            personId: String(b.person_id), bookingUuid: String(b.booking_uuid), season: num(b.season), businessLine: str(b.business_line) ?? "unassigned", company: str(b.company) ?? "", item: str(b.item_name) ?? "(no item)",
            status: str(b.status), serviceDate: str(b.service_day), bookedDate: str(b.booked_day), guests: num(b.guests), customerBreakdown: str(b.customer_breakdown), revenueCents: n(b.revenue_cents),
          }),
        )
        .sort(bookingOrder),
    };
  }

  private async facts(id: string): Promise<CrmHouseholdFacts | null> {
    if (!(await this.has("household_facts"))) return null;
    const rows = await this.query(`SELECT lat, lon, distance_miles, parent_occupations, heard_about FROM ${this.t("household_facts")} WHERE household_id = @id LIMIT 1`, { id });
    const f = rows[0];
    if (!f) return null;
    return {
      distanceMiles: f.distance_miles == null ? null : Number(f.distance_miles),
      location: f.lat != null && f.lon != null ? { lat: Number(f.lat), lon: Number(f.lon) } : null,
      parentOccupations: arr(f.parent_occupations),
      heardAbout: str(f.heard_about),
    };
  }

  async money(kind: NoteTargetKind, id: string): Promise<CrmMoneyResponse | null> {
    if (!(await this.has("people", "households", "household_members"))) return null;
    const [hidden, members_of, hasLines, hasBookings] = await Promise.all([this.notRemoved("person_id"), this.membersOf(), this.has("money_lines"), this.has("person_bookings")]);
    const where = kind === "person" ? "person_id = @id" : members_of;
    const [exists, lines, bookings] = await Promise.all([
      kind === "person"
        ? this.query(`SELECT person_id FROM ${this.t("people")} WHERE person_id = @id ${hidden}`, { id })
        : this.query(`SELECT household_id FROM ${this.t("households")} WHERE household_id = @id`, { id }),
      hasLines
        ? this.query(
            `SELECT person_id, season, line_type, category, item, session_name, CAST(post_date AS STRING) AS post_day, amount_cents
             FROM ${this.t("money_lines")} WHERE ${where}`,
            { id },
          )
        : Promise.resolve([] as Row[]),
      hasBookings
        ? this.query(
            `SELECT person_id, booking_uuid, season, business_line, item_name, status, CAST(service_date AS STRING) AS service_day, guests, revenue_cents
             FROM ${this.t("person_bookings")} WHERE ${where} AND revenue_cents IS NOT NULL`,
            { id },
          )
        : Promise.resolve([] as Row[]),
    ]);
    if (!exists.length) return null;
    return moneyBySeason(
      lines.map((l) => ({
        personId: String(l.person_id), season: num(l.season), type: l.line_type === "credit" ? ("credit" as const) : ("debit" as const), category: str(l.category), item: str(l.item),
        sessionName: str(l.session_name), postDate: str(l.post_day), cents: num(l.amount_cents),
      })),
      bookings.map((b) => ({
        personId: String(b.person_id), bookingUuid: String(b.booking_uuid), season: num(b.season), businessLine: str(b.business_line) ?? "unassigned", item: str(b.item_name) ?? "(no item)",
        status: str(b.status), serviceDate: str(b.service_day), guests: num(b.guests), revenueCents: num(b.revenue_cents),
      })),
    );
  }

  async schoolSpellings() {
    if (!(await this.has("school_spellings"))) return [];
    const rows = await this.query(`SELECT entered, campers FROM ${this.t("school_spellings")} ORDER BY campers DESC, entered`);
    return rows.map((r) => ({ entered: String(r.entered), campers: num(r.campers) }));
  }

  async householdPage(id: string): Promise<CrmHouseholdDetail | null> {
    if (!(await this.has("people", "households", "household_members"))) return null;
    const [hidden, members_of] = await Promise.all([this.notRemoved("m.person_id"), this.membersOf()]);
    const [households, members, activity, detail, facts] = await Promise.all([
      this.query(`SELECT household_id, label, address_line1, address_line2, city, state, zip, member_count, camper_count, guardian_count FROM ${this.t("households")} WHERE household_id = @id`, { id }),
      this.query(
        `SELECT m.person_id, m.role, p.kind, p.first_name, p.last_name, p.birth_year, p.emails, p.phones, p.sources
         FROM ${this.t("household_members")} m JOIN ${this.t("people")} p USING (person_id)
         WHERE m.household_id = @id ${hidden}
         ORDER BY CASE m.role WHEN 'guardian' THEN 0 WHEN 'camper' THEN 1 ELSE 2 END, LOWER(p.last_name), LOWER(p.first_name), m.person_id`,
        { id },
      ),
      (await this.has("household_activity"))
        ? this.query(
            `SELECT season, business_line, camp_sessions, campers, bookings, guests, first_season, latest_season FROM ${this.t("household_activity")}
             WHERE household_id = @id ORDER BY season DESC, business_line`,
            { id },
          )
        : Promise.resolve([] as Row[]),
      this.detail(members_of, id),
      this.facts(id),
    ]);
    const h = households[0];
    if (!h) return null;
    return {
      household: {
        householdId: String(h.household_id), label: str(h.label) ?? "Household", address: address(h),
        memberCount: num(h.member_count), camperCount: num(h.camper_count), guardianCount: num(h.guardian_count),
        firstSeason: activity[0]?.first_season == null ? null : num(activity[0].first_season),
        latestSeason: activity[0]?.latest_season == null ? null : num(activity[0].latest_season),
      },
      members: members.map((m) =>
        shapeMember({
          personId: String(m.person_id), role: str(m.role) ?? "other", kind: str(m.kind) ?? "customer", firstName: str(m.first_name), lastName: str(m.last_name),
          birthYear: m.birth_year == null ? null : num(m.birth_year), emails: arr(m.emails), phones: arr(m.phones), sources: arr(m.sources),
        }),
      ),
      activity: activity.map(activityRow),
      detail: { campminderStarts: {}, ...detail },
      facts,
    };
  }

  async noteRecords(kind: NoteTargetKind, id: string): Promise<string[] | null> {
    if (!(await this.has("people", "households", "source_records"))) return null;
    if (kind === "person") {
      const hidden = await this.notRemoved("person_id");
      const [p, r] = await Promise.all([
        this.query(`SELECT person_id FROM ${this.t("people")} WHERE person_id = @id ${hidden}`, { id }),
        this.query(`SELECT CONCAT(source, ':', source_id) AS record FROM ${this.t("source_records")} WHERE person_id = @id ORDER BY record`, { id }),
      ]);
      return p.length ? r.map((x) => String(x.record)) : null;
    }
    const [h, r] = await Promise.all([
      this.query(`SELECT household_id FROM ${this.t("households")} WHERE household_id = @id`, { id }),
      this.query(
        `SELECT CONCAT(source, ':', source_id) AS record FROM ${this.t("source_records")}
         WHERE ARRAY_LENGTH(household_ids) = 1 AND household_ids[OFFSET(0)] = @id ORDER BY record`,
        { id },
      ),
    ]);
    return h.length ? r.map((x) => String(x.record)) : null;
  }

  async removalInfo(id: string): Promise<RemovalInfo | null> {
    if (!(await this.has("people", "source_records", "search_keys"))) return null;
    const hidden = await this.notRemoved("person_id");
    const [p, r, k] = await Promise.all([
      this.query(`SELECT person_id, sources FROM ${this.t("people")} WHERE person_id = @id ${hidden}`, { id }),
      this.query(`SELECT CONCAT(source, ':', source_id) AS record FROM ${this.t("source_records")} WHERE person_id = @id ORDER BY record`, { id }),
      this.query(
        `WITH mine AS (SELECT DISTINCT kind, value FROM ${this.t("search_keys")} WHERE person_id = @id AND kind IN ('email', 'phone'))
         SELECT m.kind, m.value, COUNT(DISTINCT IF(s.person_id != @id, s.person_id, NULL)) AS others
         FROM mine m JOIN ${this.t("search_keys")} s ON s.kind = m.kind AND s.value = m.value
         GROUP BY m.kind, m.value ORDER BY m.kind, m.value`,
        { id },
      ),
    ]);
    if (!p[0]) return null;
    const keys = (kind: string) => k.filter((x) => x.kind === kind).map((x) => ({ value: String(x.value), others: num(x.others) }));
    return { personId: id, sources: arr(p[0].sources), records: r.map((x) => String(x.record)), emails: keys("email"), phones: keys("phone") };
  }

  async householdAid(id: string): Promise<CrmAidRow[]> {
    if (!(await this.has("household_aid"))) return [];
    const rows = await this.query(`SELECT season, aid, amount_cents, lines FROM ${this.t("household_aid")} WHERE household_id = @id ORDER BY season DESC`, { id });
    return rows.map((r) => ({ season: num(r.season), aid: r.aid === true, amount: num(r.amount_cents) / 100, lines: num(r.lines) }));
  }

  async aidCandidates(): Promise<{ builtAt: string | null; candidates: AidCandidate[] }> {
    if (!(await this.has("aid_candidates"))) return { builtAt: null, candidates: [] };
    const rows = await this.query(
      `SELECT kind, value, lines, total_cents, ${TS("built_at")} AS built_at FROM ${this.t("aid_candidates")}
       ORDER BY kind, total_cents DESC, value LIMIT 2000`,
    );
    return {
      builtAt: str(rows[0]?.built_at),
      candidates: rows.map((r) => ({ kind: r.kind === "item" ? "item" : "category", value: String(r.value), lines: num(r.lines), total: num(r.total_cents) / 100 })),
    };
  }
}

const F = (name: string, type: string, mode?: "REQUIRED" | "REPEATED"): TableField => ({ name, type, ...(mode ? { mode } : {}) });
export const ADMIN_SCHEMAS: Record<string, TableField[]> = {
  access_log: [F("opened_at", "TIMESTAMP", "REQUIRED"), F("email", "STRING"), F("action", "STRING"), F("target_id", "STRING"), F("row_count", "INT64")],
  // Read by the ingest and the build (column `hash`); written by Remove (PR 8).
  // reason, sources and person_id are set on the removal's "person" row only.
  removals: [
    F("hash", "STRING", "REQUIRED"), F("kind", "STRING"), F("removal_id", "STRING"), F("removed_by", "STRING"), F("removed_at", "TIMESTAMP"),
    F("reason", "STRING"), F("sources", "STRING", "REPEATED"), F("person_id", "STRING"),
  ],
  // An undo: ingestion reads the latest, and reads the sources again in full.
  removal_undos: [F("removal_id", "STRING"), F("undone_by", "STRING"), F("undone_at", "TIMESTAMP")],
  // Notes (PR 8). source_ids: the records the note follows (people's ids can change).
  notes: [
    F("note_id", "STRING", "REQUIRED"), F("target_kind", "STRING"), F("target_id", "STRING"), F("source_ids", "STRING", "REPEATED"), F("body", "STRING"),
    F("created_by", "STRING"), F("created_at", "TIMESTAMP"), F("edited_by", "STRING"), F("edited_at", "TIMESTAMP"),
  ],
  // Earlier text of edited notes: daily partitions that BigQuery deletes after 30 days.
  note_versions: [F("note_id", "STRING", "REQUIRED"), F("body", "STRING"), F("written_by", "STRING"), F("written_at", "TIMESTAMP"), F("replaced_at", "TIMESTAMP", "REQUIRED"), F("replaced_by", "STRING")],
  // Which credit categories and line items count as aid (Settings → Financial aid).
  aid_rules: [F("kind", "STRING", "REQUIRED"), F("value", "STRING", "REQUIRED"), F("set_by", "STRING"), F("set_at", "TIMESTAMP")],
  // Settings → HubSpot (PR 10): one row per save, the latest counts; the ingest reads it.
  hubspot_settings: [F("settings_json", "STRING", "REQUIRED"), F("set_by", "STRING"), F("set_at", "TIMESTAMP", "REQUIRED")],
  // PR 10b: HubSpot in the customer database on or off, one row per change (read by the build).
  hubspot_join: [F("turned_on", "BOOL", "REQUIRED"), F("set_by", "STRING"), F("set_at", "TIMESTAMP", "REQUIRED")],
};
/** The access log is kept a year (CUSTOMER_DATABASE.md 3.5): daily partitions that expire. */
const ACCESS_LOG_DAYS = 366;
/** Earlier note text is kept 30 days (3.3). */
const NOTE_VERSION_DAYS = 30;
const PARTITIONS: Record<string, { field: string; days: number }> = {
  access_log: { field: "opened_at", days: ACCESS_LOG_DAYS },
  note_versions: { field: "replaced_at", days: NOTE_VERSION_DAYS },
};

type ParamType = string | string[];

/**
 * customers_admin, as the customers-api account. Log rows are streamed in
 * (tens of milliseconds, where a DML INSERT takes a second or two); a table
 * created moments ago can't take streamed rows yet, so a refused stream falls
 * back to a DML INSERT. `prefix` names the self-check's scratch table
 * ("_selfcheck_access_log").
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
    this.bq = new BigQuery({ projectId, defaultJobCreationMode: QUICK_QUERIES });
  }
  /** How the last access-log row was written (the self-check reports it). */
  lastLogWrite: "stream" | "dml" | null = null;
  private name(n: string) {
    return `${this.prefix}${n}`;
  }

  ensureTables() {
    this.ensured ??= (async () => {
      for (const [n, fields] of Object.entries(ADMIN_SCHEMAS)) {
        const t = this.bq.dataset(this.dataset).table(this.name(n));
        const part = PARTITIONS[n];
        if (!(await t.exists())[0]) {
          await t.create({
            schema: { fields },
            ...(part ? { timePartitioning: { type: "DAY", field: part.field, expirationMs: String(part.days * 86_400_000) } } : {}),
          });
          continue;
        }
        // Tables made before a column was added get it (new columns are nullable or repeated).
        const [meta] = await t.getMetadata();
        const have = new Set<string>((meta.schema?.fields ?? []).map((f: TableField) => f.name));
        const add = fields.filter((f) => !have.has(f.name!));
        if (add.length) await t.setMetadata({ schema: { fields: [...(meta.schema?.fields ?? []), ...add] } });
      }
    })().catch((err) => {
      this.ensured = null;
      throw err;
    });
    return this.ensured;
  }

  private t(n: string) {
    return `\`${this.dataset}.${this.name(n)}\``;
  }
  private async q(sql: string, params: Record<string, unknown> = {}, types: Record<string, ParamType> = {}) {
    await this.ensureTables();
    const [rows] = await this.bq.query({ query: sql, params, types, location: this.location });
    return rows as Row[];
  }
  /** A DML statement; returns how many rows it changed. */
  private async dml(sql: string, params: Record<string, unknown> = {}, types: Record<string, ParamType> = {}) {
    await this.ensureTables();
    const [job] = await this.bq.createQueryJob({ query: sql, params, types, location: this.location });
    await job.getQueryResults();
    const [meta] = await job.getMetadata();
    return num(meta.statistics?.query?.numDmlAffectedRows);
  }

  async logAccess(e: AccessLogEntry) {
    await this.ensureTables();
    try {
      await this.bq
        .dataset(this.dataset)
        .table(this.name("access_log"))
        .insert([{ opened_at: e.at, email: e.email, action: e.action, target_id: e.targetId, row_count: e.rowCount }], { raw: false, skipInvalidRows: false, ignoreUnknownValues: false });
      this.lastLogWrite = "stream";
      return;
    } catch {
      // A new table (or a refused row): write it the slow, sure way instead.
    }
    await this.bq.query({
      query: `INSERT INTO \`${this.dataset}.${this.name("access_log")}\` (opened_at, email, action, target_id, row_count) VALUES (CURRENT_TIMESTAMP(), @email, @action, @target, @row_count)`,
      params: { email: e.email, action: e.action, target: e.targetId, row_count: e.rowCount },
      types: { email: "STRING", action: "STRING", target: "STRING", row_count: "INT64" },
      location: this.location,
    });
    this.lastLogWrite = "dml";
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

  async listAccessLog(filter: { email?: string; action?: string }, limit: number) {
    const [rows] = await this.bq.query({
      query: `SELECT ${TS("opened_at")} AS opened_at, email, action, target_id, row_count FROM \`${this.dataset}.${this.name("access_log")}\`
              WHERE NOT STARTS_WITH(action, 'selfcheck') AND (@who = '' OR email = @who) AND (@action = '' OR action = @action)
              ORDER BY opened_at DESC LIMIT @page_limit`,
      params: { who: filter.email ?? "", action: filter.action ?? "", page_limit: limit },
      types: { who: "STRING", action: "STRING", page_limit: "INT64" },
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

  // ---- Notes ----
  private noteMatch() {
    return `target_kind = @note_kind AND (target_id = @id OR EXISTS (SELECT 1 FROM UNNEST(source_ids) s WHERE s IN UNNEST(@records)))`;
  }
  private static readonly TARGET_TYPES = { note_kind: "STRING", id: "STRING", records: ["STRING"] };

  async listNotes(t: NoteTarget): Promise<CrmNote[]> {
    return (await this.readNotes(this.noteMatch(), { note_kind: t.kind, id: t.id, records: t.records }, BigQueryAdminStore.TARGET_TYPES)).map(({ records: _r, ...n }) => n);
  }

  /** Every note with the records it follows (PR 7e: customers-api keeps them in memory). */
  async allNotes() {
    return this.readNotes("TRUE", {}, {}, 100_000);
  }

  private async readNotes(where: string, params: Record<string, unknown>, types: Record<string, ParamType>, limit = 500) {
    const rows = await this.q(
      `WITH n AS (SELECT * FROM ${this.t("notes")} WHERE ${where}),
       v AS (
         SELECT note_id, ARRAY_AGG(STRUCT(body, written_by, ${TS("written_at")} AS written_at, ${TS("replaced_at")} AS replaced_at) ORDER BY replaced_at DESC) AS versions
         FROM ${this.t("note_versions")} WHERE note_id IN (SELECT note_id FROM n) GROUP BY note_id
       )
       SELECT n.note_id, n.target_kind, n.target_id, n.source_ids, n.body, n.created_by, ${TS("n.created_at")} AS created_at, n.edited_by, ${TS("n.edited_at")} AS edited_at, v.versions
       FROM n LEFT JOIN v USING (note_id) ORDER BY n.created_at DESC LIMIT ${limit}`,
      params,
      types,
    );
    return rows.map((r) => ({
      noteId: String(r.note_id), targetKind: (r.target_kind === "household" ? "household" : "person") as NoteTargetKind, targetId: String(r.target_id ?? ""), body: String(r.body ?? ""),
      createdBy: str(r.created_by), createdAt: str(r.created_at), editedBy: str(r.edited_by), editedAt: str(r.edited_at), records: arr(r.source_ids),
      versions: (Array.isArray(r.versions) ? (r.versions as Row[]) : []).map((v) => ({ body: String(v.body ?? ""), writtenBy: str(v.written_by), writtenAt: str(v.written_at), replacedAt: String(v.replaced_at ?? "") })),
    }));
  }

  async addNote(t: NoteTarget, noteId: string, body: string, by: string) {
    await this.dml(
      `INSERT INTO ${this.t("notes")} (note_id, target_kind, target_id, source_ids, body, created_by, created_at)
       VALUES (@note_id, @note_kind, @id, @records, @body, @by, CURRENT_TIMESTAMP())`,
      { note_id: noteId, note_kind: t.kind, id: t.id, records: t.records, body, by },
      { ...BigQueryAdminStore.TARGET_TYPES, note_id: "STRING", body: "STRING", by: "STRING" },
    );
  }

  async editNote(noteId: string, body: string, by: string) {
    const types = { note_id: "STRING", body: "STRING", by: "STRING" };
    const moved = await this.dml(
      `INSERT INTO ${this.t("note_versions")} (note_id, body, written_by, written_at, replaced_at, replaced_by)
       SELECT note_id, body, COALESCE(edited_by, created_by), COALESCE(edited_at, created_at), CURRENT_TIMESTAMP(), @by FROM ${this.t("notes")} WHERE note_id = @note_id`,
      { note_id: noteId, by },
      { note_id: "STRING", by: "STRING" },
    );
    if (moved === 0) return false;
    return (await this.dml(`UPDATE ${this.t("notes")} SET body = @body, edited_by = @by, edited_at = CURRENT_TIMESTAMP() WHERE note_id = @note_id`, { note_id: noteId, body, by }, types)) > 0;
  }

  async deleteNote(noteId: string) {
    await this.dml(`DELETE FROM ${this.t("note_versions")} WHERE note_id = @note_id`, { note_id: noteId }, { note_id: "STRING" });
    return (await this.dml(`DELETE FROM ${this.t("notes")} WHERE note_id = @note_id`, { note_id: noteId }, { note_id: "STRING" })) > 0;
  }

  async deleteNotesFor(t: NoteTarget) {
    const ids = (await this.q(`SELECT note_id FROM ${this.t("notes")} WHERE ${this.noteMatch()}`, { note_kind: t.kind, id: t.id, records: t.records }, BigQueryAdminStore.TARGET_TYPES)).map((r) => String(r.note_id));
    if (!ids.length) return 0;
    await this.dml(`DELETE FROM ${this.t("note_versions")} WHERE note_id IN UNNEST(@note_ids)`, { note_ids: ids }, { note_ids: ["STRING"] });
    return this.dml(`DELETE FROM ${this.t("notes")} WHERE note_id IN UNNEST(@note_ids)`, { note_ids: ids }, { note_ids: ["STRING"] });
  }

  async countSensitiveNotes() {
    const looks = (col: string) => `COUNTIF(REGEXP_CONTAINS(${col}, r'${CARD_PATTERN}') OR REGEXP_CONTAINS(${col}, r'${SSN_PATTERN}'))`;
    const rows = await this.q(`SELECT (SELECT ${looks("body")} FROM ${this.t("notes")}) + (SELECT ${looks("body")} FROM ${this.t("note_versions")}) AS n`);
    return num(rows[0]?.n);
  }

  // ---- Removals ----
  async addRemoval(r: RemovalWrite) {
    await this.dml(
      `INSERT INTO ${this.t("removals")} (\`hash\`, kind, removal_id, removed_by, removed_at, reason, sources, person_id)
       SELECT h, k, @removal_id, @by, CURRENT_TIMESTAMP(), IF(k = 'person', @reason, NULL), IF(k = 'person', @sources, ARRAY<STRING>[]), IF(k = 'person', @person_id, NULL)
       FROM UNNEST(@hashes) h WITH OFFSET o JOIN UNNEST(@kinds) k WITH OFFSET o2 ON o = o2`,
      { removal_id: r.removalId, by: r.by, reason: r.reason, sources: r.sources, person_id: r.personId, hashes: r.rows.map((x) => x.hash), kinds: r.rows.map((x) => x.kind) },
      { removal_id: "STRING", by: "STRING", reason: "STRING", sources: ["STRING"], person_id: "STRING", hashes: ["STRING"], kinds: ["STRING"] },
    );
  }

  async listRemovals(): Promise<CrmRemovalRow[]> {
    const rows = await this.q(
      // Ordered by a differently named column: "ORDER BY MIN(removed_at)" would read the
      // output column removed_at (already an aggregate) and BigQuery refuses it.
      `SELECT removal_id, ${TS("first_at")} AS removed_at, removed_by, reason, sources, identifiers FROM (
         SELECT removal_id, MIN(removed_at) AS first_at, ANY_VALUE(removed_by) AS removed_by, MAX(reason) AS reason,
           ARRAY_CONCAT_AGG(sources) AS sources, COUNTIF(kind != 'person') AS identifiers
         FROM ${this.t("removals")} WHERE removal_id IS NOT NULL
         GROUP BY removal_id
       ) ORDER BY first_at DESC LIMIT 500`,
    );
    return rows.map((r) => ({ removalId: String(r.removal_id), removedAt: str(r.removed_at), removedBy: str(r.removed_by), reason: str(r.reason), sources: arr(r.sources), identifiers: num(r.identifiers) }));
  }

  async undoRemoval(removalId: string, by: string) {
    const n = await this.dml(`DELETE FROM ${this.t("removals")} WHERE removal_id = @removal_id`, { removal_id: removalId }, { removal_id: "STRING" });
    if (n === 0) return false;
    await this.dml(
      `INSERT INTO ${this.t("removal_undos")} (removal_id, undone_by, undone_at) VALUES (@removal_id, @by, CURRENT_TIMESTAMP())`,
      { removal_id: removalId, by },
      { removal_id: "STRING", by: "STRING" },
    );
    return true;
  }

  async removedPersonIds() {
    const rows = await this.q(`SELECT DISTINCT person_id FROM ${this.t("removals")} WHERE kind = 'person' AND person_id IS NOT NULL`);
    return rows.map((r) => String(r.person_id));
  }

  // ---- Aid rules ----
  async getAidRules(): Promise<AidRule[]> {
    const rows = await this.q(`SELECT kind, value FROM ${this.t("aid_rules")} WHERE kind IN ('category', 'item') ORDER BY kind, value`);
    return rows.map((r) => ({ kind: r.kind === "item" ? "item" : "category", value: String(r.value) }));
  }

  async setAidRules(rules: AidRule[], by: string) {
    await this.dml(`DELETE FROM ${this.t("aid_rules")} WHERE TRUE`);
    if (!rules.length) return;
    await this.dml(
      `INSERT INTO ${this.t("aid_rules")} (kind, value, set_by, set_at)
       SELECT k, v, @by, CURRENT_TIMESTAMP() FROM UNNEST(@kinds) k WITH OFFSET o JOIN UNNEST(@vals) v WITH OFFSET o2 ON o = o2`,
      { by, kinds: rules.map((r) => r.kind), vals: rules.map((r) => r.value) },
      { by: "STRING", kinds: ["STRING"], vals: ["STRING"] },
    );
  }

  // ---- Settings → HubSpot (PR 10) ----
  async getHubspotSettings(): Promise<CrmHubspotSettings> {
    const rows = await this.q(`SELECT settings_json FROM ${this.t("hubspot_settings")} ORDER BY set_at DESC LIMIT 1`);
    return parseCrmHubspotSettings(typeof rows[0]?.settings_json === "string" ? rows[0].settings_json : null);
  }

  async setHubspotSettings(settings: CrmHubspotSettings, by: string) {
    await this.dml(
      `INSERT INTO ${this.t("hubspot_settings")} (settings_json, set_by, set_at) VALUES (@settings_json, @by, CURRENT_TIMESTAMP())`,
      { settings_json: JSON.stringify(settings), by },
      { settings_json: "STRING", by: "STRING" },
    );
  }

  // ---- PR 10b: HubSpot on or off ----
  async getHubspotSwitch(): Promise<CrmHubspotSwitch> {
    const rows = await this.q(`SELECT turned_on, set_by, ${TS("set_at")} AS set_at FROM ${this.t("hubspot_join")} ORDER BY set_at DESC LIMIT 1`);
    const r = rows[0];
    return r ? { on: r.turned_on === true, setBy: str(r.set_by), setAt: str(r.set_at) } : { on: false, setBy: null, setAt: null };
  }

  async setHubspotSwitch(on: boolean, by: string) {
    await this.dml(
      `INSERT INTO ${this.t("hubspot_join")} (turned_on, set_by, set_at) VALUES (@turned_on, @by, CURRENT_TIMESTAMP())`,
      { turned_on: on, by },
      { turned_on: "BOOL", by: "STRING" },
    );
  }

  /** Self-check only: drop the scratch tables. */
  async dropScratch() {
    if (!this.prefix) throw new Error("only scratch tables can be dropped");
    for (const n of Object.keys(ADMIN_SCHEMAS)) {
      const t = this.bq.dataset(this.dataset).table(this.name(n));
      if ((await t.exists())[0]) await t.delete();
    }
  }
}
