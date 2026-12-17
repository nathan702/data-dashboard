import { PREVIEW_VIEWS } from "@dash/shared";
import type { Logger } from "../log.js";
import type { AccessListStore } from "./access.js";
import type { AdminStore, PreviewStore } from "./store.js";

/** Tables every preview query reads; the build writes them all. */
export const PREVIEW_TABLES = ["source_records", "people", "households", "household_members", "match_links", "match_stats", "match_guards"];

/**
 * Deploy self-check of customers-api (the api-selfcheck step, run as the
 * customers-api account): every preview query against the real tables, the
 * admin tables created, an access-log row written and read back on a scratch
 * table (then dropped), and the access list readable. Logs pass/fail per step
 * and counts only; never a row.
 */
export async function apiSelfCheck(
  deps: {
    preview: PreviewStore & { missingTables?(names: string[]): Promise<string[]> };
    admin: AdminStore;
    scratch: AdminStore & { dropScratch(): Promise<void> };
    access: AccessListStore;
  },
  log: Logger,
): Promise<boolean> {
  const { preview, admin, scratch, access } = deps;
  let personId: string | null = null;
  let householdId: string | null = null;
  const checks: Array<[string, () => Promise<boolean>]> = [
    ["tables_built", async () => {
      const missing = (await preview.missingTables?.(PREVIEW_TABLES)) ?? [];
      log.info("api selfcheck tables", { missing: missing.length });
      return missing.length === 0;
    }],
    ["admin_tables", async () => (await admin.ensureTables(), true)],
    ["removals_query", async () => (await admin.countRemovals()) >= 0],
    ["summary_query", async () => {
      const s = await preview.summary();
      log.info("api selfcheck summary", { stats: s.stats.length, built: s.builtAt !== null });
      return s.builtAt !== null && s.stats.length > 0;
    }],
    ...PREVIEW_VIEWS.map((view): [string, () => Promise<boolean>] => [`list_${view}`, async () => {
      const out = await preview.list(view, { page: 1, pageSize: 3 });
      if (view === "largest_people") personId = (out.rows[0] as { personId?: string } | undefined)?.personId ?? null;
      if (view === "largest_households") householdId = (out.rows[0] as { householdId?: string } | undefined)?.householdId ?? null;
      return out.rows.length <= 3 && out.total >= out.rows.length;
    }]),
    ["list_kept_apart_by_reason", async () => {
      const out = await preview.list("kept_apart", { page: 2, pageSize: 3, reason: "different_first_names" });
      return out.rows.every((r) => "reason" in r && r.reason === "different_first_names");
    }],
    ["person_query", async () => {
      const d = await preview.person(personId ?? "p_0000000000000000");
      return personId ? d !== null && d.records.length > 0 && d.records.every((r) => r.personId === personId) : d === null;
    }],
    ["household_query", async () => {
      const d = await preview.household(householdId ?? "h_0000000000000000");
      return householdId ? d !== null && d.members.length > 0 : d === null;
    }],
    ["access_log_round_trip", async () => {
      await scratch.ensureTables();
      await scratch.logAccess({ at: new Date().toISOString(), email: "selfcheck@example.com", action: "selfcheck", targetId: "p_0000000000000000", rowCount: 3 });
      const rows = await scratch.readAccessLog("selfcheck", 1);
      return rows.length === 1 && rows[0]!.email === "selfcheck@example.com" && rows[0]!.targetId === "p_0000000000000000" && rows[0]!.rowCount === 3;
    }],
    ["access_list_readable", async () => {
      const l = await access.get();
      log.info("api selfcheck access list", { viewers: l.viewers.length, sensitive: l.sensitive.length, admins: l.admins.length });
      return Array.isArray(l.viewers) && Array.isArray(l.sensitive) && Array.isArray(l.admins);
    }],
  ];
  let ok = true;
  for (const [name, run] of checks) {
    try {
      const passed = await run();
      log.info("api selfcheck", { step: name, ok: passed });
      ok &&= passed;
    } catch (err) {
      log.error("api selfcheck", err, { step: name });
      ok = false;
    }
  }
  try {
    await scratch.dropScratch();
    log.info("api selfcheck", { step: "scratch_dropped", ok: true });
  } catch (err) {
    log.error("api selfcheck", err, { step: "scratch_dropped" });
    ok = false;
  }
  return ok;
}
