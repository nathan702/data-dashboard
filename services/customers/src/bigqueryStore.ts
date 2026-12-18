import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BigQuery, type TableField } from "@google-cloud/bigquery";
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
    row_hash: rowHash(r),
    seen_at: seenAt,
  };
}

export function fromRow(source: ContactTable, row: Record<string, unknown>): ContactRecord {
  const s = (v: unknown) => (typeof v === "string" ? v : null);
  const hasAddress = row.address_line1 || row.zip || row.city;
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
