import { BigQueryContactStore, BigQueryHubspotStore } from "./bigqueryStore.js";
import { makeLogger, type Logger } from "./log.js";
import { BigQueryBuildStore } from "./match/bigqueryBuildStore.js";
import { buildSelfCheck, runBuild } from "./match/run.js";
import { SecretManagerStore, type SecretStore } from "./secrets.js";
import { CampminderContacts, checkContactsSheet, HASH_KEY as CAMPMINDER_HASH_KEY, type SheetReader } from "./sources/campminder.js";
import { FareharborContacts } from "./sources/fareharbor.js";
import { HubspotContacts, type CatalogRow, type HubspotStore } from "./sources/hubspot.js";
import type { ContactStore } from "./store.js";
import type { ContactRecord } from "./types.js";

/**
 * The customers-ingest Cloud Run job. Steps (the job's argument):
 * - "ingest" (default, hourly): every contact source that's ready
 *   (Campminder's contacts sheet, HubSpot contacts, then FareHarbor bookings).
 * - "build" (the customers-build job, hourly at :25): matching, raw_contacts →
 *   the customers tables (match/build.ts), then activity from the marts
 *   (match/activity.ts). "build-selfcheck" (each deploy).
 * - "api-selfcheck" (each deploy, the customers-api-check job, as the
 *   customers-api account): every query the API runs (api/selfCheck.ts).
 * - "selfcheck" (each deploy): runs every BigQuery query ingestion uses
 *   against a scratch table with one made-up row, and fails if any is
 *   rejected. Prints counts only.
 */
export const PSEUDONYMIZATION_SECRET = "pseudonymization-key";

/** The HubSpot part of the self-check: scratch companion tables, and HubSpot's lists if the key is there. */
export interface HubspotSelfCheck {
  scratch: HubspotStore & { countRows(table: string): Promise<number>; dropScratch(): Promise<void> };
  /** Reads the real settings row (null when none is saved). */
  settingsJson(): Promise<string | null>;
  secrets: SecretStore;
  fetchImpl?: typeof fetch;
}

export async function selfCheck(store: ContactStore, log: Logger, sheet?: { secrets: SecretStore; reader?: SheetReader }, hubspot?: HubspotSelfCheck): Promise<boolean> {
  const probe: ContactRecord = {
    source: "fareharbor",
    sourceId: "selfcheck:probe-1",
    kind: "customer",
    firstName: "Probe",
    lastName: "Selfcheck",
    emails: ["probe@example.com"],
    phones: ["+12025550199"],
    address: { line1: "1 Example St", line2: "Apt 1", city: "Poolesville", state: "MD", zip: "20837" },
    sourceHouseholdId: "hh-probe",
    emailConsent: true,
    birthYear: 2015,
  };
  const checks: Array<[string, () => Promise<boolean>]> = [
    ["tables_exist_or_created", async () => (await store.ensureTables("selfcheck"), true)],
    ["upsert_inserts", async () => (await store.upsert("selfcheck", [probe])) === 1 && (await store.all("selfcheck")).some((r) => r.sourceId === probe.sourceId)],
    ["upsert_replaces", async () => {
      await store.upsert("selfcheck", [{ ...probe, lastName: "Selfcheck-2", emails: [] }]);
      const rows = (await store.all("selfcheck")).filter((r) => r.sourceId === probe.sourceId);
      return rows.length === 1 && rows[0]!.lastName === "Selfcheck-2" && rows[0]!.emails.length === 0 && rows[0]!.address?.line2 === "Apt 1" && rows[0]!.birthYear === 2015;
    }],
    ["delete_by_id", async () => (await store.deleteIds("selfcheck", [probe.sourceId]), (await store.all("selfcheck")).length === 0)],
    ["cursor_round_trip", async () => {
      const value = new Date().toISOString();
      await store.setCursor("selfcheck:cursor", value);
      return (await store.getCursor("selfcheck:cursor")) === value;
    }],
    ["removals_readable", async () => Array.isArray(await store.removalHashes())],
    ["removal_undos_readable", async () => {
      const t = await store.latestUndo();
      return t === null || !Number.isNaN(Date.parse(t));
    }],
  ];
  if (hubspot) {
    const probeRow: CatalogRow = { kind: "count", name: "contacts", label: null, fieldType: null, choiceValues: ["a"], choiceLabels: ["A"], n: 1 };
    checks.push(
      ["hubspot_replace_all", async () => {
        // The contacts table is replaced whole, with HubSpot's extra columns.
        await store.replaceAll("selfcheck", [{ ...probe, sourceId: "selfcheck:hs-1", addedAt: "2026-01-02T03:04:05.000Z", jobTitle: "Probe" }]);
        const rows = await store.all("selfcheck");
        await store.replaceAll("selfcheck", []);
        return rows.length === 1 && rows[0]!.addedAt === "2026-01-02T03:04:05.000Z" && rows[0]!.jobTitle === "Probe" && (await store.all("selfcheck")).length === 0;
      }],
      ["hubspot_tables_load", async () => {
        const s = hubspot.scratch;
        await s.writeLinks([{ contactId: "1", toType: "deal", toId: "2", relation: "signer_only", labelIds: ["USER_DEFINED:9"] }]);
        await s.writeCompanies([{ companyId: "3", name: "Probe School" }]);
        await s.writePrograms([{ dealId: "2", name: "Probe Program", date: "2026-05-01", pipeline: "default" }]);
        await s.writeCatalog([probeRow]);
        const n = [await s.countRows("hubspot_links"), await s.countRows("hubspot_companies"), await s.countRows("hubspot_programs"), await s.countRows("hubspot_catalog")];
        await s.dropScratch();
        return n.every((x) => x === 1);
      }],
      ["hubspot_settings_readable", async () => {
        const json = await hubspot.settingsJson();
        return json === null || typeof json === "string";
      }],
      ["hubspot_lists_readable", async () => {
        const lists = await new HubspotContacts({ secrets: hubspot.secrets, store, hubspot: hubspot.scratch, log, pseudonymizationKey: "x".repeat(32), fetchImpl: hubspot.fetchImpl }).checkLists();
        if (!lists) log.warn("hubspot contacts not connected", { source: "hubspot" });
        else log.info("hubspot lists", { source: "hubspot", ...lists });
        return true;
      }],
    );
  }
  if (sheet) {
    checks.push(["campminder_sheet_readable", async () => {
      const status = await checkContactsSheet(sheet.secrets, sheet.reader);
      if (status === "not_connected") log.warn("campminder contacts not connected", { source: "campminder" });
      return true;
    }]);
  }
  let ok = true;
  for (const [name, run] of checks) {
    try {
      const passed = await run();
      log.info("selfcheck", { step: name, ok: passed });
      ok &&= passed;
    } catch (err) {
      log.error("selfcheck", err, { step: name });
      ok = false;
    }
  }
  return ok;
}

/**
 * One-off, run by hand: which fields FareHarbor bookings carry (names and
 * counts only; see FareharborContacts.survey). Stores nothing.
 */
export async function fareharborSurvey(secrets: SecretStore, store: ContactStore, log: Logger, fetchImpl?: typeof fetch): Promise<boolean> {
  try {
    const fh = new FareharborContacts({ secrets, store, log, pseudonymizationKey: "x".repeat(32), fetchImpl });
    const { bookings, fields } = await fh.survey();
    log.info("fareharbor survey", { source: "fareharbor", bookings, fields: fields.size });
    const sorted = [...fields.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 300);
    for (const [column, c] of sorted) log.info("fareharbor field", { source: "fareharbor", column, ...c });
    return true;
  } catch (err) {
    log.error("fareharbor survey failed", err, { source: "fareharbor" });
    return false;
  }
}

const LOCK_KEY = "lock:ingest";
const UNDO_SEEN_KEY = "removals:undo_seen";
/** Longer than a run can last (Cloud Run stops it at 30 minutes). */
const LOCK_MS = 35 * 60_000;

export interface IngestOptions {
  /** Tests only: stand-ins for the Sheets API and FareHarbor. */
  sheetReader?: SheetReader;
  fetchImpl?: typeof fetch;
  /** HubSpot's companion tables (PR 10); HubSpot is skipped without them. */
  hubspot?: HubspotStore;
  /** Tests only: a stand-in for HubSpot's API. */
  hubspotFetch?: typeof fetch;
}
/**
 * HubSpot's share of the run. FareHarbor had 20 minutes after Campminder; it
 * now gets 20 minutes less HubSpot's time (at least 5), so a run ends no later
 * than before (the job stops at 30 minutes).
 */
const HUBSPOT_BUDGET_MS = 6 * 60_000;
const FAREHARBOR_SHARE_MS = 20 * 60_000;

export async function ingest(secrets: SecretStore, store: ContactStore, log: Logger, opts: IngestOptions = {}): Promise<boolean> {
  const key = await secrets.get(PSEUDONYMIZATION_SECRET);
  if (!key) {
    log.error("ingest", new Error("the pseudonymization key isn't readable"));
    return false;
  }
  // One run at a time: two runs writing the same tables go over BigQuery's
  // per-table limit. A lock older than LOCK_MS is from a run that died.
  const held = await store.getCursor(LOCK_KEY);
  if (held && Date.now() - Date.parse(held) < LOCK_MS) {
    log.info("ingest skipped", { status: "already_running" });
    return true;
  }
  await store.setCursor(LOCK_KEY, new Date().toISOString());
  let ok = true;
  try {
    // An undone removal (PR 8): the person's records were deleted here, so
    // the sources are read again in full (Campminder now, FareHarbor's full read).
    const undoneAt = await store.latestUndo();
    const undoSeen = await store.getCursor(UNDO_SEEN_KEY);
    const newUndo = !!undoneAt && (!undoSeen || Date.parse(undoSeen) < Date.parse(undoneAt));
    if (newUndo) {
      await store.setCursor(CAMPMINDER_HASH_KEY, "");
      log.info("removal undone", { status: "rereading" });
    }
    // Campminder first: one sheet read, quick; FareHarbor can use the rest of the run.
    try {
      const cm = await new CampminderContacts({ secrets, store, log, pseudonymizationKey: key, reader: opts.sheetReader }).run();
      log.info("contacts ingested", { source: "campminder", status: cm.status, ...cm.counts });
      if (cm.status === "not_connected") log.warn("campminder contacts not connected", { source: "campminder" });
      if (newUndo && cm.status !== "too_few") await store.setCursor(UNDO_SEEN_KEY, undoneAt);
    } catch (err) {
      log.error("contacts ingest failed", err, { source: "campminder" });
      ok = false;
    }
    // HubSpot (PR 10): every contact again each run, so it needs no undo handling.
    const hubspotStarted = Date.now();
    if (opts.hubspot) {
      try {
        const hs = await new HubspotContacts({ secrets, store, hubspot: opts.hubspot, log, pseudonymizationKey: key, budgetMs: HUBSPOT_BUDGET_MS, fetchImpl: opts.hubspotFetch }).run();
        log.info("contacts ingested", { source: "hubspot", status: hs.status, ...hs.counts });
        if (hs.status === "not_connected") log.warn("hubspot contacts not connected", { source: "hubspot" });
      } catch (err) {
        log.error("contacts ingest failed", err, { source: "hubspot" });
        ok = false;
      }
    }
    try {
      const budgetMs = Math.max(5 * 60_000, FAREHARBOR_SHARE_MS - (Date.now() - hubspotStarted));
      const fh = await new FareharborContacts({ secrets, store, log, pseudonymizationKey: key, fetchImpl: opts.fetchImpl, fullReadAfter: undoneAt, budgetMs }).run();
      log.info("contacts ingested", { source: "fareharbor", status: fh.status, ...fh.counts });
    } catch (err) {
      log.error("contacts ingest failed", err, { source: "fareharbor" });
      ok = false;
    }
  } finally {
    await store.setCursor(LOCK_KEY, "");
  }
  return ok;
}

async function runApiSelfCheck(projectId: string, location: string, log: Logger) {
  // Loaded only for this step: the other jobs don't use Firebase.
  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const { FirestoreAccessList } = await import("./api/firestoreAccess.js");
  const { BigQueryAdminStore, BigQueryCustomersStore } = await import("./api/bigqueryStore.js");
  const { apiSelfCheck } = await import("./api/selfCheck.js");
  const { FirestorePageSettings } = await import("./api/pageSettings.js");
  const { BigQuerySnapshotSource } = await import("./api/snapshot.js");
  const store = new BigQueryCustomersStore(projectId, location);
  const db = getFirestore(initializeApp({ projectId }));
  return apiSelfCheck(
    {
      preview: store,
      crm: store,
      admin: new BigQueryAdminStore(projectId, location),
      scratch: new BigQueryAdminStore(projectId, location, "_selfcheck_"),
      access: new FirestoreAccessList(db),
      pageSettings: new FirestorePageSettings(db),
      snapshot: new BigQuerySnapshotSource(store.bq, location),
    },
    log,
  );
}

async function main() {
  const log = makeLogger();
  const projectId = process.env.GCP_PROJECT_ID;
  if (!projectId) throw new Error("GCP_PROJECT_ID is not set");
  const location = process.env.BQ_LOCATION ?? "US";
  const step = process.argv[2] ?? "ingest";
  let ok: boolean;
  if (step === "build" || step === "build-selfcheck") {
    // The keyed hash links Campminder campers to the marts' camper_hash.
    const key = await new SecretManagerStore(projectId).get(PSEUDONYMIZATION_SECRET);
    if (!key) {
      log.error("build", new Error("the pseudonymization key isn't readable"));
      ok = false;
    } else if (step === "build") ok = await runBuild(new BigQueryBuildStore(projectId, location), log, key);
    else ok = await buildSelfCheck(new BigQueryBuildStore(projectId, location), new BigQueryBuildStore(projectId, location, "_selfcheck_"), log, key);
  } else if (step === "api-selfcheck") ok = await runApiSelfCheck(projectId, location, log);
  else {
    const store = new BigQueryContactStore(projectId, "raw_contacts", "customers_admin", location);
    const secrets = new SecretManagerStore(projectId);
    if (step === "selfcheck") ok = await selfCheck(store, log, { secrets }, { scratch: new BigQueryHubspotStore(store, "_selfcheck_"), settingsJson: () => store.hubspotSettingsJson(), secrets });
    else if (step === "ingest") ok = await ingest(secrets, store, log, { hubspot: new BigQueryHubspotStore(store) });
    else if (step === "fareharbor-survey") ok = await fareharborSurvey(secrets, store, log);
    else throw new Error("unknown step");
  }
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1]?.endsWith("job.js")) {
  main().catch((err) => {
    makeLogger().error("job crashed", err);
    process.exitCode = 1;
  });
}
