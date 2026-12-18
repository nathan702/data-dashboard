import type { AidRule } from "@dash/shared";
import { DEMO_CONTACTS, DEMO_HUBSPOT } from "../demo.js";
import type { Logger } from "../log.js";
import { RemovalFilter } from "../removal.js";
import { activityKeys, buildActivity } from "./activity.js";
import { aidKeys, buildAid } from "./aid.js";
import { buildMatches } from "./build.js";
import { hubspotPersonItems, previewHubspot, type HubspotPreview } from "./hubspot.js";
import { buildDetails } from "./details.js";
import type { BuildStore } from "./store.js";

const FINGERPRINT_KEY = "fingerprint";

/**
 * Activity from the marts (activity.ts), for the people and households of the
 * latest build. Rewritten every run: the marts change every 15 minutes even
 * when no contact did. Logs counts only.
 */
export async function refreshActivity(store: BuildStore, log: Logger, key: string, now = () => new Date()): Promise<boolean> {
  try {
    const previous = await store.readPrevious();
    if (previous.size === 0) {
      log.info("activity skipped", { status: "no_build" });
      return true;
    }
    const [camp, bookings] = await Promise.all([store.readCampActivity(), store.readBookingActivity()]);
    const res = buildActivity(previous, camp, bookings, key);
    await store.writeActivity(res, now().toISOString());
    log.info("activity refreshed", { status: "ok", personRows: res.people.length, householdRows: res.households.length, ...res.totals });
    return true;
  } catch (err) {
    log.error("activity failed", err);
    return false;
  }
}

/**
 * Financial aid (aid.ts): the candidate list and household_aid, from the
 * marts and the rules ticked on Settings. Rewritten every run, like activity.
 */
export async function refreshAid(store: BuildStore, log: Logger, key: string, now = () => new Date()): Promise<boolean> {
  try {
    const [previous, credits, rules] = await Promise.all([store.readPrevious(), store.readAidCredits(), store.readAidRules()]);
    const res = buildAid(previous, credits, rules, key);
    await store.writeAid(res, now().toISOString());
    log.info("aid refreshed", { status: "ok", rules: rules.length, candidates: res.candidates.length, householdRows: res.households.length, ...res.totals });
    return true;
  } catch (err) {
    log.error("aid failed", err);
    return false;
  }
}

/**
 * Full detail (details.ts, PR 7b): camp sessions, bookings, charges and
 * credits and household facts for the people of the latest build, copied from
 * the marts. Rewritten every run, like activity.
 */
export async function refreshDetails(store: BuildStore, log: Logger, key: string, now = () => new Date()): Promise<boolean> {
  try {
    const previous = await store.readPrevious();
    if (previous.size === 0) {
      log.info("details skipped", { status: "no_build" });
      return true;
    }
    const res = buildDetails(previous, await store.readDetailMarts(), key);
    await store.writeDetails(res, now().toISOString());
    log.info("details refreshed", { status: "ok", schoolSpellings: res.schools.length, ...res.totals });
    return true;
  } catch (err) {
    log.error("details failed", err);
    return false;
  }
}

/**
 * One matching build (the customers-build job, hourly at :25): skipped when no
 * source table and no setting changed since the last build; then the activity
 * from the marts, every run. Logs counts only.
 */
export async function runBuild(store: BuildStore, log: Logger, key: string, now = () => new Date()): Promise<boolean> {
  const matched = await runMatching(store, log, key, now);
  const activity = await refreshActivity(store, log, key, now);
  const aid = await refreshAid(store, log, key, now);
  const details = await refreshDetails(store, log, key, now);
  const hubspot = await refreshHubspotCatalog(store, log);
  const hubspotPeople = await refreshHubspotPeople(store, log);
  return activity && aid && details && hubspot && hubspotPeople && matched;
}

/**
 * The person page's HubSpot section (PR 10b): programs, schools, waiver date
 * and job title of the people of the latest build. Rewritten every run, like
 * activity; empty until HubSpot is turned on. Counts only.
 */
export async function refreshHubspotPeople(store: BuildStore, log: Logger, now = () => new Date()): Promise<boolean> {
  try {
    const [previous, input] = await Promise.all([store.readPrevious(), store.readHubspotPersonInput()]);
    const items = hubspotPersonItems(previous, input);
    await store.writeHubspotPeople(items, now().toISOString());
    const count = (k: string) => items.filter((i) => i.itemKind === k).length;
    log.info("hubspot people refreshed", { status: "ok", rows: items.length, programs: count("program"), signerOnly: count("signer_only"), schools: count("company"), waivers: count("waiver"), jobTitles: count("job_title") });
    return true;
  } catch (err) {
    log.error("hubspot people failed", err);
    return false;
  }
}

/** The preview's counts the log carries. */
const previewLog = (p: HubspotPreview) => {
  const v = (metric: string, dimension: string) => p.stats.find((s) => s.metric === metric && s.dimension === dimension)?.value ?? 0;
  return {
    hubspotRecords: v("hubspot_records", "total"), joinExisting: v("people", "join_existing"), newPeople: v("people", "new"), bridgePeople: v("people", "bridge_existing"),
    householdsGaining: v("households", "gain_people"), newHouseholds: v("households", "new"), familyJoined: v("family_links", "joined"), familyGuarded: v("family_links", "guarded"),
    familyRefused: v("family_links", "refused"), looksBackwards: v("family_links", "looks_backwards"), personIdsChanging: v("existing_records_changing", "person_id"),
  };
};

/**
 * HubSpot's lists for Settings → HubSpot (PR 10): copied every run from what
 * the ingest read, since customers-api can't read raw_contacts. Counts only.
 */
export async function refreshHubspotCatalog(store: BuildStore, log: Logger): Promise<boolean> {
  try {
    const res = await store.copyHubspotCatalog();
    log.info("hubspot catalog copied", res ? { status: "ok", rows: res.copied } : { status: "not_read_yet" });
    return true;
  } catch (err) {
    log.error("hubspot catalog failed", err);
    return false;
  }
}

async function runMatching(store: BuildStore, log: Logger, key: string, now: () => Date): Promise<boolean> {
  const started = Date.now();
  try {
    const fp = await store.fingerprint();
    if ((await store.getState(FINGERPRINT_KEY)) === fp) {
      log.info("build skipped", { status: "unchanged" });
      return true;
    }
    // Removed people (PR 8) are left out even before ingestion drops their records.
    const read = await store.readRecords();
    const { kept: records, dropped: removed } = new RemovalFilter(await store.readRemovalHashes(), key).apply(read);
    if (removed) log.info("build removals", { removed });
    if (records.length === 0) {
      log.info("build skipped", { status: "no_records" });
      return true;
    }
    const [previous, settings, hubspotOn, family] = await Promise.all([store.readPrevious(), store.readSettings(), store.readHubspotOn(), store.readFamilyLinks()]);
    // HubSpot (PR 10b): a build without it and, when there is HubSpot, one with it. The live
    // build is the second once an admin turned HubSpot on; the two together are its preview.
    const others = records.filter((r) => r.source !== "hubspot");
    const base = buildMatches(others, previous, settings);
    const trial = others.length < records.length ? buildMatches(records, previous, settings, family) : null;
    const res = hubspotOn && trial ? trial : base;
    const builtAt = now().toISOString();
    await store.write(res, builtAt);
    const preview: HubspotPreview = trial ? previewHubspot(base, trial) : { stats: [], items: [] };
    preview.stats.push({ metric: "state", dimension: hubspotOn ? "on" : "off", value: 1 });
    await store.writeHubspotPreview(preview, builtAt);
    log.info("hubspot preview", { status: hubspotOn ? "on" : "off", ...previewLog(preview) });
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
      heapMb: Math.round(process.memoryUsage().heapUsed / 1e6),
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
export async function buildSelfCheck(real: BuildStore, scratch: BuildStore & { dropScratch(): Promise<void> }, log: Logger, key: string): Promise<boolean> {
  let firstIds: string[] = [];
  let realPrevious: Awaited<ReturnType<BuildStore["readPrevious"]>> = new Map();
  let marts: { camp: Awaited<ReturnType<BuildStore["readCampActivity"]>>; bookings: Awaited<ReturnType<BuildStore["readBookingActivity"]>> } = { camp: [], bookings: [] };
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
    // Activity (PR 7): the marts read as the run reads them, joined to the
    // latest real build, written to scratch tables, and its totals checked
    // against the marts' own counts for the same records, counted in SQL.
    ["activity_marts_readable", async () => {
      realPrevious = await real.readPrevious();
      const [camp, bookings] = await Promise.all([real.readCampActivity(), real.readBookingActivity()]);
      marts = { camp, bookings };
      return Array.isArray(camp) && Array.isArray(bookings);
    }],
    ["camper_hashes_found", async () => {
      // The keyed hash must be the marts' camper_hash: if no camper of the
      // latest build has a session in the marts, it isn't.
      const keys = activityKeys(realPrevious.keys(), key);
      const hashes = new Set(marts.camp.map((r) => r.camperHash));
      const campers = keys.filter((k) => k.kind === "camper");
      const found = campers.filter((k) => hashes.has(k.key)).length;
      log.info("build selfcheck activity keys", { camperRecords: campers.length, campersWithSessions: found, martCampers: hashes.size, bookingRecords: keys.length - campers.length, bookingsFound: marts.bookings.length });
      return campers.length === 0 || hashes.size === 0 || found > 0;
    }],
    ["activity_write_and_totals", async () => {
      const res = buildActivity(realPrevious, marts.camp, marts.bookings, key);
      await scratch.writeActivity(res, new Date().toISOString());
      const [written, expected] = await Promise.all([scratch.readActivityTotals(), scratch.martTotalsFor(activityKeys(realPrevious.keys(), key))]);
      log.info("build selfcheck activity totals", { written: written.campSessions, expected: expected.campSessions, bookingsWritten: written.bookings, bookingsExpected: expected.bookings, guestsWritten: written.guests, guestsExpected: expected.guests });
      return written.campSessions === expected.campSessions && written.bookings === expected.bookings && written.guests === expected.guests;
    }],
    // Financial aid (PR 8): candidates and household_aid written to scratch,
    // their totals equal to the marts' own credit lines counted in SQL. With
    // no rules ticked yet, every credit category stands in, so the household
    // totals are still checked.
    ["aid_write_and_totals", async () => {
      const [credits, realRules] = await Promise.all([real.readAidCredits(), real.readAidRules()]);
      const rules: AidRule[] = realRules.length ? realRules : [...new Set(credits.map((c) => c.category).filter((c): c is string => !!c))].map((value) => ({ kind: "category", value }));
      const res = buildAid(realPrevious, credits, rules, key);
      await scratch.writeAid(res, new Date().toISOString());
      const [written, expected] = await Promise.all([scratch.readAidTotals(), scratch.martAidTotalsFor(aidKeys(realPrevious, key), rules)]);
      log.info("build selfcheck aid totals", {
        realRules: realRules.length, rules: rules.length, candidates: res.candidates.length, creditLines: res.totals.creditLines, unlinkedLines: res.totals.unlinkedLines,
        categoryLines: written.categoryLines, categoryLinesExpected: expected.categoryLines, itemLines: written.itemLines, itemLinesExpected: expected.itemLines,
        householdLines: written.householdLines, householdLinesExpected: expected.householdLines,
        totalsMatch: written.categoryCents === expected.categoryCents && written.itemCents === expected.itemCents && written.householdCents === expected.householdCents,
      });
      return JSON.stringify(written) === JSON.stringify(expected);
    }],
    ["removals_readable", async () => Array.isArray(await real.readRemovalHashes())],
    // Full detail (PR 7b): copied for the latest real build to scratch tables;
    // their row counts (and the money total) must equal the marts' own for
    // the same people, counted in SQL.
    ["details_write_and_counts", async () => {
      const res = buildDetails(realPrevious, await real.readDetailMarts(), key);
      await scratch.writeDetails(res, new Date().toISOString());
      const [written, expected] = await Promise.all([scratch.readDetailCounts(), scratch.martDetailCountsFor(activityKeys(realPrevious.keys(), key))]);
      log.info("build selfcheck detail counts", {
        sessions: written.sessions, sessionsExpected: expected.sessions, bookings: written.bookings, bookingsExpected: expected.bookings,
        moneyLines: written.moneyLines, moneyLinesExpected: expected.moneyLines, moneyMatch: written.moneyCents === expected.moneyCents,
        households: res.totals.households, householdsWithLocation: res.totals.householdsWithLocation, schoolSpellings: res.schools.length,
      });
      return JSON.stringify(written) === JSON.stringify(expected);
    }],
    // PR 10: HubSpot's lists copied to a scratch table, every row.
    ["hubspot_catalog_copy", async () => {
      const res = await scratch.copyHubspotCatalog();
      log.info("build selfcheck hubspot catalog", res ? { rows: res.copied, expected: res.source } : { status: "not_read_yet" });
      return res === null || res.copied === res.source;
    }],
    // PR 10b: HubSpot's family links and switch read; the preview and the person page's
    // HubSpot rows written to scratch tables and counted.
    ["hubspot_family_links_readable", async () => {
      const links = await real.readFamilyLinks();
      log.info("build selfcheck hubspot family links", { links: links.length });
      return Array.isArray(links);
    }],
    ["hubspot_switch_readable", async () => typeof (await real.readHubspotOn()) === "boolean"],
    ["hubspot_preview_write", async () => {
      const others = DEMO_CONTACTS.filter((r) => r.source !== "hubspot");
      const all = [...DEMO_CONTACTS, ...DEMO_HUBSPOT.records];
      const preview = previewHubspot(buildMatches(others, new Map()), buildMatches(all, new Map(), undefined, DEMO_HUBSPOT.familyLinks));
      await scratch.writeHubspotPreview(preview, new Date().toISOString());
      const written = await scratch.readHubspotPreviewCounts();
      log.info("build selfcheck hubspot preview", { stats: written.stats, statsExpected: preview.stats.length, items: written.items, itemsExpected: preview.items.length });
      return preview.items.length > 0 && written.stats === preview.stats.length && written.items === preview.items.length;
    }],
    ["hubspot_people_write", async () => {
      const input = await real.readHubspotPersonInput();
      const items = hubspotPersonItems(realPrevious, input);
      await scratch.writeHubspotPeople(items, new Date().toISOString());
      const written = await scratch.readHubspotPeopleCount();
      log.info("build selfcheck hubspot people", { facts: input.facts.length, links: input.links.length, companies: input.companies.length, programs: input.programs.length, rows: written, expected: items.length });
      return written === items.length;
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
