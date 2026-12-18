import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BigQuery, type TableField } from "@google-cloud/bigquery";
import type { CatalogRow, HubspotCompany, HubspotLink, HubspotProgram, HubspotStore } from "./sources/hubspot.js";
import { rowHash, type ContactStore, type ContactTable } from "./store.js";
import type { ContactRecord, ContactSource } from "./types.js";

export const CONTACT_SCHEMA: TableField[] = [
  { name: "source_id", type: "STRING", mode: "REQUIRED" },
  { name: "kind", type: "STRING" },
  { name: "first_name", type: "STRING" },
  { name: "last_name", type: "STRING" },
  { name: "emails", type: "STRING", mode: "REPEATED" },
  { name: "phones", type: "STRING", mode: "REPEATED" },
  { name: "address_line1", type: "STRING" },
  { name: "address_line2", type: "STRING" },
  { name: "city", type: "STRING" },
  { name: "state", type: "STRING" },
  { name: "zip", type: "STRING" },
  { name: "source_household_id", type: "STRING" },
  { name: "email_consent", type: "BOOL" },
  { name: "birth_year", type: "INT64" },
  // PR 10 (HubSpot): when the contact was added, and school contacts' job title.
  { name: "added_at", type: "TIMESTAMP" },
  { name: "job_title", type: "STRING" },
  { name: "row_hash", type: "STRING" },
  { name: "seen_at", type: "TIMESTAMP" },
];
const STATE_SCHEMA: TableField[] = [
  { name: "key", type: "STRING", mode: "REQUIRED" },
  { name: "value", type: "STRING" },
  { name: "updated_at", type: "TIMESTAMP" },
];
const COLUMNS = CONTACT_SCHEMA.map((f) => f.name!);

function toRow(r: ContactRecord, seenAt: string) {
  return {
    source_id: r.sourceId,
    kind: r.kind,
    first_name: r.firstName,
    last_name: r.lastName,
    emails: r.emails,
    phones: r.phones,
    address_line1: r.address?.line1 ?? null,
    address_line2: r.address?.line2 ?? null,
    city: r.address?.city ?? null,
    state: r.address?.state ?? null,
    zip: r.address?.zip ?? null,
    source_household_id: r.sourceHouseholdId ?? null,
    email_consent: r.emailConsent ?? null,
    birth_year: r.birthYear ?? null,
    added_at: r.addedAt ?? null,
    job_title: r.jobTitle ?? null,
    row_hash: rowHash(r),
    seen_at: seenAt,
  };
}

/** A TIMESTAMP as the client library returns it (an object holding `value`) or as text, to ISO seconds. */
const timestampText = (v: unknown): string | null => {
  const raw = v && typeof v === "object" && "value" in v ? (v as { value: unknown }).value : v;
  if (typeof raw !== "string" || !raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

export function fromRow(source: ContactTable, row: Record<string, unknown>): ContactRecord {
  const s = (v: unknown) => (typeof v === "string" ? v : null);
  const hasAddress = row.address_line1 || row.zip || row.city;
  // Only HubSpot rows carry these; other sources' records stay as they were (same row hash).
  const extra: Partial<ContactRecord> = {};
  if (row.added_at != null) extra.addedAt = timestampText(row.added_at);
  if (row.job_title != null) extra.jobTitle = s(row.job_title);
  return {
    source: (source === "selfcheck" ? "fareharbor" : source),
    sourceId: String(row.source_id),
    kind: (s(row.kind) ?? "customer") as ContactRecord["kind"],
    firstName: s(row.first_name),
    lastName: s(row.last_name),
    emails: (row.emails as string[] | null) ?? [],
    phones: (row.phones as string[] | null) ?? [],
    address: hasAddress ? { line1: s(row.address_line1), line2: s(row.address_line2), city: s(row.city), state: s(row.state), zip: s(row.zip) } : null,
    sourceHouseholdId: s(row.source_household_id),
    emailConsent: typeof row.email_consent === "boolean" ? row.email_consent : null,
    birthYear: typeof row.birth_year === "number" ? row.birth_year : row.birth_year == null ? null : Number(row.birth_year),
    ...extra,
  };
}

/**
 * BigQuery, as the customers-ingest account. Writes go through a load job into
 * a staging table and a MERGE (no query parameters to type, no streaming
 * buffer), so a run's rows replace the stored copy by source id.
 */
export class BigQueryContactStore implements ContactStore {
  private readonly bq: BigQuery;
  constructor(
    projectId: string,
    private readonly dataset = "raw_contacts",
    private readonly adminDataset = "customers_admin",
    private readonly location = "US",
  ) {
    this.bq = new BigQuery({ projectId });
  }
  private table(name: string) {
    return this.bq.dataset(this.dataset).table(name);
  }
  private async ensure(name: string, schema: TableField[]) {
    const t = this.table(name);
    const [exists] = await t.exists();
    if (!exists) return void (await t.create({ schema: { fields: schema } }));
    // Tables made before a column was added get it (new columns are always nullable).
    const [meta] = await t.getMetadata();
    const have = new Set<string>((meta.schema?.fields ?? []).map((f: TableField) => f.name));
    const add = schema.filter((f) => !have.has(f.name!));
    if (add.length) await this.retrying(() => t.setMetadata({ schema: { fields: [...(meta.schema?.fields ?? []), ...add] } }));
  }
  async ensureTables(source: ContactTable) {
    await this.ensure(source, CONTACT_SCHEMA);
    await this.ensure("_state", STATE_SCHEMA);
  }
  /** Runs a query, waiting and trying again (up to 5 times) when BigQuery says a rate limit was hit. */
  private async query(sql: string) {
    return this.retrying(async () => {
      const [rows] = await this.bq.query({ query: sql, location: this.location });
      return rows as Record<string, unknown>[];
    });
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

  async upsert(source: ContactTable, records: ContactRecord[]): Promise<number> {
    if (records.length === 0) return 0;
    const seenAt = new Date().toISOString();
    const stagingName = `_staging_${source}`;
    const dir = await mkdtemp(join(tmpdir(), "contacts-"));
    try {
      const file = join(dir, "rows.json");
      await writeFile(file, records.map((r) => JSON.stringify(toRow(r, seenAt))).join("\n"));
      await this.retrying(() =>
        this.table(stagingName).load(file, {
          sourceFormat: "NEWLINE_DELIMITED_JSON",
          writeDisposition: "WRITE_TRUNCATE",
          createDisposition: "CREATE_IF_NEEDED",
          schema: { fields: CONTACT_SCHEMA },
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const t = `\`${this.dataset}.${source}\``;
    const s = `\`${this.dataset}.${stagingName}\``;
    await this.query(`
      MERGE ${t} T
      USING (SELECT * FROM ${s} WHERE TRUE QUALIFY ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY seen_at DESC) = 1) S
      ON T.source_id = S.source_id
      WHEN MATCHED THEN UPDATE SET ${COLUMNS.filter((c) => c !== "source_id").map((c) => `${c} = S.${c}`).join(", ")}
      WHEN NOT MATCHED THEN INSERT (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((c) => `S.${c}`).join(", ")})`);
    // Contact data shouldn't sit in a staging copy between runs.
    await this.query(`TRUNCATE TABLE ${s}`);
    return records.length;
  }

  /**
   * The whole table replaced by these records in one load job (atomic: a
   * build reading meanwhile sees the old copy or the new one, never half).
   */
  async replaceAll(source: ContactTable, records: ContactRecord[]): Promise<number> {
    const seenAt = new Date().toISOString();
    await this.loadRows(source, records.map((r) => toRow(r, seenAt)), CONTACT_SCHEMA);
    return records.length;
  }

  /** Rows loaded into a raw_contacts table, replacing it (WRITE_TRUNCATE). */
  async loadRows(table: string, rows: Record<string, unknown>[], schema: TableField[]) {
    // Nothing to load (no companies yet, say): the table is emptied rather than loaded from an empty file.
    if (rows.length === 0) {
      const t = this.table(table);
      if (!(await t.exists())[0]) await t.create({ schema: { fields: schema } });
      await this.query(`TRUNCATE TABLE \`${this.dataset}.${table.replace(/[^a-z0-9_]/g, "")}\``);
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "contacts-"));
    try {
      const file = join(dir, "rows.json");
      await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n"));
      await this.retrying(() =>
        this.table(table).load(file, {
          sourceFormat: "NEWLINE_DELIMITED_JSON",
          writeDisposition: "WRITE_TRUNCATE",
          createDisposition: "CREATE_IF_NEEDED",
          schema: { fields: schema },
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Self-check: rows in a raw_contacts table. */
  async countRows(table: string): Promise<number> {
    const rows = await this.query(`SELECT COUNT(*) AS n FROM \`${this.dataset}.${table.replace(/[^a-z0-9_]/g, "")}\``);
    return Number(rows[0]?.n ?? 0);
  }
  /** Self-check: drop a scratch table. */
  async dropTable(table: string) {
    if (!table.startsWith("_selfcheck_")) throw new Error("only scratch tables can be dropped");
    const t = this.table(table);
    if ((await t.exists())[0]) await t.delete();
  }

  /** The latest row of customers_admin.hubspot_settings (Settings → HubSpot), or null. */
  async hubspotSettingsJson(): Promise<string | null> {
    const [exists] = await this.bq.dataset(this.adminDataset).table("hubspot_settings").exists();
    if (!exists) return null;
    const rows = await this.query(`SELECT settings_json FROM \`${this.adminDataset}.hubspot_settings\` ORDER BY set_at DESC LIMIT 1`);
    return typeof rows[0]?.settings_json === "string" ? rows[0].settings_json : null;
  }

  async all(source: ContactTable) {
    const rows = await this.query(`SELECT * FROM \`${this.dataset}.${source}\``);
    return rows.map((r) => fromRow(source, r));
  }

  async deleteIds(source: ContactTable, ids: string[]) {
    if (ids.length === 0) return 0;
    let n = 0;
    for (let i = 0; i < ids.length; i += 5000) {
      // Ids are ours (source:uuid); still, only safe characters reach the SQL.
      const chunk = ids.slice(i, i + 5000).filter((id) => /^[A-Za-z0-9:_.-]+$/.test(id));
      if (!chunk.length) continue;
      await this.query(`DELETE FROM \`${this.dataset}.${source}\` WHERE source_id IN (${chunk.map((id) => `'${id}'`).join(", ")})`);
      n += chunk.length;
    }
    return n;
  }

  async getCursor(key: string) {
    const rows = await this.query(`SELECT value FROM \`${this.dataset}._state\` WHERE key = '${key.replace(/[^A-Za-z0-9:_.-]/g, "")}' LIMIT 1`);
    return (rows[0]?.value as string | undefined) ?? null;
  }
  async setCursor(key: string, value: string) {
    const k = key.replace(/[^A-Za-z0-9:_.-]/g, "");
    const v = value.replace(/[^A-Za-z0-9:_.+-]/g, "");
    await this.query(`
      MERGE \`${this.dataset}._state\` T USING (SELECT '${k}' AS key, '${v}' AS value) S ON T.key = S.key
      WHEN MATCHED THEN UPDATE SET value = S.value, updated_at = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN INSERT (key, value, updated_at) VALUES (S.key, S.value, CURRENT_TIMESTAMP())`);
  }

  async removalHashes() {
    const [exists] = await this.bq.dataset(this.adminDataset).table("removals").exists();
    if (!exists) return [];
    // HASH is a reserved word in BigQuery, so the column is quoted.
    const rows = await this.query(`SELECT DISTINCT \`hash\` AS h FROM \`${this.adminDataset}.removals\` WHERE \`hash\` IS NOT NULL`);
    return rows.map((r) => String(r.h));
  }

  async latestUndo() {
    const [exists] = await this.bq.dataset(this.adminDataset).table("removal_undos").exists();
    if (!exists) return null;
    const rows = await this.query(`SELECT FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%SZ', MAX(undone_at)) AS t FROM \`${this.adminDataset}.removal_undos\``);
    return typeof rows[0]?.t === "string" ? rows[0].t : null;
  }
}

/** BigQuery's "Exceeded rate limits" / rateLimitExceeded errors, which pass after a short wait. */
export function isRateLimit(err: unknown): boolean {
  const e = err as { message?: unknown; errors?: { reason?: unknown }[]; code?: unknown } | null;
  const text = typeof e?.message === "string" ? e.message : "";
  const reasons = Array.isArray(e?.errors) ? e.errors.map((x) => x?.reason) : [];
  return /rate limit/i.test(text) || reasons.includes("rateLimitExceeded") || e?.code === 429;
}

const HS = (name: string, type = "STRING", mode?: "REQUIRED" | "REPEATED"): TableField => ({ name, type, ...(mode ? { mode } : {}) });
/** HubSpot's companion tables in raw_contacts (PR 10); each run replaces them whole. */
export const HUBSPOT_SCHEMAS: Record<string, TableField[]> = {
  hubspot_links: [HS("contact_id", "STRING", "REQUIRED"), HS("to_type"), HS("to_id"), HS("relation"), HS("label_ids", "STRING", "REPEATED"), HS("seen_at", "TIMESTAMP")],
  hubspot_companies: [HS("company_id", "STRING", "REQUIRED"), HS("company_name"), HS("seen_at", "TIMESTAMP")],
  hubspot_programs: [HS("deal_id", "STRING", "REQUIRED"), HS("program_name"), HS("program_date", "DATE"), HS("pipeline"), HS("seen_at", "TIMESTAMP")],
  // HubSpot's lists for Settings and the last read's counts: metadata, never a contact's details.
  hubspot_catalog: [
    HS("catalog_kind", "STRING", "REQUIRED"), HS("name"), HS("label"), HS("field_type"), HS("choice_values", "STRING", "REPEATED"), HS("choice_labels", "STRING", "REPEATED"),
    HS("n", "INT64"), HS("read_at", "TIMESTAMP"),
  ],
};

/**
 * HubSpot's companion tables, as customers-ingest. `prefix` names the
 * self-check's scratch tables ("_selfcheck_hubspot_links", …).
 */
export class BigQueryHubspotStore implements HubspotStore {
  constructor(private readonly contacts: BigQueryContactStore, private readonly prefix = "") {}
  private name(n: string) {
    return `${this.prefix}${n}`;
  }
  async ensureTables() {}
  settingsJson() {
    return this.contacts.hubspotSettingsJson();
  }
  private async load(n: string, rows: Record<string, unknown>[]) {
    await this.contacts.loadRows(this.name(n), rows, HUBSPOT_SCHEMAS[n]!);
  }
  async writeLinks(rows: HubspotLink[]) {
    const at = new Date().toISOString();
    await this.load("hubspot_links", rows.map((l) => ({ contact_id: l.contactId, to_type: l.toType, to_id: l.toId, relation: l.relation, label_ids: l.labelIds, seen_at: at })));
  }
  async writeCompanies(rows: HubspotCompany[]) {
    const at = new Date().toISOString();
    await this.load("hubspot_companies", rows.map((c) => ({ company_id: c.companyId, company_name: c.name, seen_at: at })));
  }
  async writePrograms(rows: HubspotProgram[]) {
    const at = new Date().toISOString();
    await this.load("hubspot_programs", rows.map((p) => ({ deal_id: p.dealId, program_name: p.name, program_date: p.date, pipeline: p.pipeline, seen_at: at })));
  }
  async writeCatalog(rows: CatalogRow[]) {
    const at = new Date().toISOString();
    await this.load(
      "hubspot_catalog",
      rows.map((r) => ({ catalog_kind: r.kind, name: r.name, label: r.label, field_type: r.fieldType, choice_values: r.choiceValues, choice_labels: r.choiceLabels, n: r.n, read_at: at })),
    );
  }
  /** Self-check: rows in one of these tables (scratch tables only). */
  async countRows(n: keyof typeof HUBSPOT_SCHEMAS & string): Promise<number> {
    return this.contacts.countRows(this.name(n));
  }
  /** Self-check: drop the scratch tables. */
  async dropScratch() {
    if (!this.prefix) throw new Error("only scratch tables can be dropped");
    for (const n of Object.keys(HUBSPOT_SCHEMAS)) await this.contacts.dropTable(this.name(n));
  }
}
