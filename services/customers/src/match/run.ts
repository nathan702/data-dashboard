import { DEMO_CONTACTS } from "../demo.js";
import type { Logger } from "../log.js";
import { buildMatches } from "./build.js";
import type { BuildStore } from "./store.js";

const FINGERPRINT_KEY = "fingerprint";

/**
 * One matching build (the customers-build job, hourly at :25): skipped when no
 * source table and no setting changed since the last build. Logs counts only.
 */
export async function runBuild(store: BuildStore, log: Logger, now = () => new Date()): Promise<boolean> {
  const started = Date.now();
  try {
    const fp = await store.fingerprint();
    if ((await store.getState(FINGERPRINT_KEY)) === fp) {
      log.info("build skipped", { status: "unchanged" });
      return true;
    }
    const records = await store.readRecords();
    if (records.length === 0) {
      log.info("build skipped", { status: "no_records" });
      return true;
    }
    const [previous, settings] = await Promise.all([store.readPrevious(), store.readSettings()]);
    const res = buildMatches(records, previous, settings);
    await store.write(res, now().toISOString());
    await store.setState(FINGERPRINT_KEY, fp);
    const total = (d: string) => res.stats.find((s) => s.metric === "total" && s.dimension === d)?.value ?? 0;
    log.info("build finished", {
      status: "ok",
      records: total("records"),
      people: total("people"),
      households: total("households"),
      inMoreThanOneSource: total("people_in_more_than_one_source"),
      links: res.links.filter((l) => !l.blocked).length,
      blocked: res.links.filter((l) => l.blocked).length,
      idChanges: res.idChanges.length,
      seconds: Math.round((Date.now() - started) / 1000),
    });
    return true;
  } catch (err) {
    log.error("build failed", err);
    return false;
  }
}

/**
 * Deploy self-check of the build: runs every query and load it uses, against
 * scratch tables with made-up people, then drops them. Reads only a few real
 * source rows (to check the query and mapping), and logs pass/fail per step.
 */
export async function buildSelfCheck(real: BuildStore, scratch: BuildStore & { dropScratch(): Promise<void> }, log: Logger): Promise<boolean> {
  let firstIds: string[] = [];
  const checks: Array<[string, () => Promise<boolean>]> = [
    ["fingerprint_query", async () => typeof (await real.fingerprint()) === "string"],
    ["settings_readable", async () => (await real.readSettings()).maxLastNames > 0],
    ["records_readable", async () => Array.isArray(await real.readRecords(3))],
    ["previous_ids_readable", async () => (await real.readPrevious()) instanceof Map],
    ["write_outputs", async () => {
      const res = buildMatches(DEMO_CONTACTS, await scratch.readPrevious());
      await scratch.write(res, new Date().toISOString());
      firstIds = res.sourceRecords.map((r) => r.personId);
      return res.people.length > 0;
    }],
    ["ids_survive_rebuild", async () => {
      const prev = await scratch.readPrevious();
      const res = buildMatches(DEMO_CONTACTS, prev);
      return prev.size === DEMO_CONTACTS.length && JSON.stringify(res.sourceRecords.map((r) => r.personId)) === JSON.stringify(firstIds);
    }],
    ["state_round_trip", async () => {
      const v = new Date().toISOString();
      await scratch.setState("selfcheck", v);
      return (await scratch.getState("selfcheck")) === v;
    }],
  ];
  let ok = true;
  for (const [name, run] of checks) {
    try {
      const passed = await run();
      log.info("build selfcheck", { step: name, ok: passed });
      ok &&= passed;
    } catch (err) {
      log.error("build selfcheck", err, { step: name });
      ok = false;
    }
  }
  try {
    await scratch.dropScratch();
    log.info("build selfcheck", { step: "scratch_dropped", ok: true });
  } catch (err) {
    log.error("build selfcheck", err, { step: "scratch_dropped" });
    ok = false;
  }
  return ok;
}
