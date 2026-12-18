import { HUBSPOT_PREVIEW_VIEWS, PREVIEW_VIEWS } from "@dash/shared";
import type { Logger } from "../log.js";
import { parseSearch, type ParsedSearch } from "../match/search.js";
import type { AccessListStore } from "./access.js";
import { loadOfficialSchools, MemoryPageSettings, SchoolNames, type PageSettingsStore } from "./pageSettings.js";
import type { SnapshotSource } from "./snapshot.js";
import { checkSnapshot } from "./snapshotCheck.js";
import type { AdminStore, CrmStore, PreviewStore } from "./store.js";

/** Tables every preview, search and page query reads; the build writes them all. */
export const PREVIEW_TABLES = [
  "source_records", "people", "households", "household_members", "match_links", "match_stats", "match_guards",
  "search_keys", "person_activity", "household_activity", "aid_candidates", "household_aid",
  "camper_sessions", "person_bookings", "money_lines", "household_facts", "school_spellings",
  "hubspot_preview", "hubspot_preview_items", "person_hubspot",
];

/** One made-up search of each kind (and both name forms), so every search query runs on the real tables. */
const PROBE_SEARCHES = ["probe@example.com", "probe.selfch", "probe@exa", "202-555-0199", "20837", "1 Example St", "1 Example St Apt 1", "Probe Selfcheck", "Selfcheck"];

/**
 * Deploy self-check of customers-api (the api-selfcheck step, run as the
 * customers-api account): every preview, search, page, notes, removal and
 * aid query against the real tables, the admin tables created (and given
 * new columns), every write (access log, notes and their versions,
 * removals and undos, aid rules) on _selfcheck_ scratch tables (then
 * dropped), and the access list readable. Logs pass/fail per step
 * and counts only; never a row.
 */
export async function apiSelfCheck(
  deps: {
    preview: PreviewStore & { missingTables?(names: string[]): Promise<string[]> };
    crm: CrmStore;
    admin: AdminStore;
    scratch: AdminStore & { dropScratch(): Promise<void> };
    access: AccessListStore;
    /** Settings → Schools and Seasons (Firestore); none saved when absent. */
    pageSettings?: PageSettingsStore;
    /** PR 7e: the memory copy's tables; the copy is loaded and compared with BigQuery when given. */
    snapshot?: SnapshotSource;
  },
  log: Logger,
): Promise<boolean> {
  const { preview, crm, admin, scratch, access } = deps;
  const pageSettings = deps.pageSettings ?? new MemoryPageSettings();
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
    // Viewers' queries (PR 7).
    ...PROBE_SEARCHES.map((q, i): [string, () => Promise<boolean>] => [`search_${i + 1}`, async () => {
      const p = parseSearch(q);
      if (!p.ok) return false;
      const out = await crm.search(p.search, 3);
      log.info("api selfcheck search", { kind: p.search.kind, total: out.total, listed: out.people.length });
      return out.people.length <= 3 && out.total >= out.people.length && out.people.every((x) => Array.isArray(x.households));
    }]),
    ["search_finds_known_person", async () => {
      // The largest person, found again by their own email and by name. The
      // values stay in memory; only pass/fail is logged.
      if (!personId) return true;
      const d = await preview.person(personId);
      if (!d) return false;
      const tries: ParsedSearch[] = [];
      const email = d.person.emails[0] ? parseSearch(d.person.emails[0]) : null;
      if (email?.ok) tries.push(email.search);
      const name = d.person.firstName && d.person.lastName ? parseSearch(`${d.person.firstName} ${d.person.lastName}`) : null;
      if (name?.ok) tries.push(name.search);
      let found = 0;
      for (const t of tries) if ((await crm.search(t, 50)).people.some((x) => x.personId === personId)) found++;
      log.info("api selfcheck known person", { searches: tries.length, found });
      return found === tries.length;
    }],
    ["person_page_query", async () => {
      const d = await crm.personPage(personId ?? "p_0000000000000000");
      if (!personId) return d === null;
      log.info("api selfcheck person page", { households: d?.households.length ?? -1, activityRows: d?.activity.length ?? -1 });
      return d !== null && d.person.personId === personId && (d.person.kind !== "camper" || (d.person.emails.length === 0 && d.person.phones.length === 0));
    }],
    ["household_page_query", async () => {
      const d = await crm.householdPage(householdId ?? "h_0000000000000000");
      if (!householdId) return d === null;
      log.info("api selfcheck household page", { members: d?.members.length ?? -1, activityRows: d?.activity.length ?? -1, seasons: d?.household.firstSeason != null });
      return d !== null && d.members.length > 0 && d.members.filter((m) => m.role === "camper").every((m) => m.emails.length === 0 && m.phones.length === 0);
    }],
    // PR 8: notes, removals and aid. Reads on the real tables; every write on
    // the _selfcheck_ scratch tables. Counts only.
    ["note_records_query", async () => {
      const p = personId ? await crm.noteRecords("person", personId) : [];
      const h = householdId ? await crm.noteRecords("household", householdId) : [];
      const none = await crm.noteRecords("person", "p_0000000000000000");
      log.info("api selfcheck note records", { personRecords: p?.length ?? -1, householdRecords: h?.length ?? -1 });
      return p !== null && h !== null && none === null;
    }],
    ["notes_query", async () => {
      const records = personId ? ((await crm.noteRecords("person", personId)) ?? []) : [];
      const notes = await admin.listNotes({ kind: "person", id: personId ?? "p_0000000000000000", records });
      log.info("api selfcheck notes", { notes: notes.length });
      return Array.isArray(notes);
    }],
    ["notes_card_or_ssn_count", async () => {
      const n = await admin.countSensitiveNotes();
      log.info("api selfcheck notes that look like a card number or ssn", { notes: n });
      return n >= 0;
    }],
    ["notes_round_trip", async () => {
      const t = { kind: "person" as const, id: "p_00000000000000aa", records: ["fareharbor:selfcheck:probe-1"] };
      await scratch.addNote(t, "n_00000000000000aa", "selfcheck note", "selfcheck@example.com");
      // Followed through its source record after a re-match gave the person a new id.
      const moved = await scratch.listNotes({ ...t, id: "p_00000000000000bb" });
      const edited = await scratch.editNote("n_00000000000000aa", "selfcheck note, edited", "selfcheck@example.com");
      const after = await scratch.listNotes(t);
      const deleted = await scratch.deleteNote("n_00000000000000aa");
      await scratch.addNote(t, "n_00000000000000cc", "selfcheck note 2", "selfcheck@example.com");
      const forPerson = await scratch.deleteNotesFor({ ...t, id: "p_00000000000000bb" });
      const left = await scratch.listNotes(t);
      const sensitive = await scratch.countSensitiveNotes();
      return moved.length === 1 && edited && after[0]?.body === "selfcheck note, edited" && after[0]?.versions.length === 1 && after[0]?.versions[0]?.body === "selfcheck note"
        && deleted && forPerson === 1 && left.length === 0 && sensitive === 0;
    }],
    ["removal_info_query", async () => {
      const r = await crm.removalInfo(personId ?? "p_0000000000000000");
      if (!personId) return r === null;
      log.info("api selfcheck removal info", { records: r?.records.length ?? -1, emails: r?.emails.length ?? -1, phones: r?.phones.length ?? -1, shared: r ? [...r.emails, ...r.phones].filter((x) => x.others > 0).length : -1 });
      return r !== null && r.records.length > 0;
    }],
    ["removals_query", async () => {
      const [list, ids] = await Promise.all([admin.listRemovals(), admin.removedPersonIds()]);
      log.info("api selfcheck removals", { removals: list.length, people: ids.length });
      return Array.isArray(list) && Array.isArray(ids);
    }],
    ["removals_round_trip", async () => {
      await scratch.addRemoval({
        removalId: "r_00000000000000aa", personId: "p_00000000000000aa", by: "selfcheck@example.com", reason: "duplicate_or_test", sources: ["fareharbor"],
        rows: [{ hash: "selfcheck-person", kind: "person" }, { hash: "selfcheck-source", kind: "source" }, { hash: "selfcheck-email", kind: "email" }],
      });
      const list = await scratch.listRemovals();
      const ids = await scratch.removedPersonIds();
      const undone = await scratch.undoRemoval("r_00000000000000aa", "selfcheck@example.com");
      const after = await scratch.listRemovals();
      const r = list[0];
      return list.length === 1 && r?.identifiers === 2 && r.reason === "duplicate_or_test" && r.sources.join() === "fareharbor" && ids.join() === "p_00000000000000aa" && undone && after.length === 0;
    }],
    ["aid_queries", async () => {
      const [cand, rules, rows] = await Promise.all([crm.aidCandidates(), admin.getAidRules(), crm.householdAid(householdId ?? "h_0000000000000000")]);
      log.info("api selfcheck aid", { candidates: cand.candidates.length, built: cand.builtAt !== null, rules: rules.length, householdRows: rows.length });
      return cand.builtAt !== null && Array.isArray(rules) && rows.every((x) => x.amount >= 0);
    }],
    ["aid_rules_round_trip", async () => {
      await scratch.setAidRules([{ kind: "category", value: "Selfcheck" }, { kind: "item", value: "Selfcheck Item" }], "selfcheck@example.com");
      const got = await scratch.getAidRules();
      await scratch.setAidRules([], "selfcheck@example.com");
      return JSON.stringify(got) === JSON.stringify([{ kind: "category", value: "Selfcheck" }, { kind: "item", value: "Selfcheck Item" }]) && (await scratch.getAidRules()).length === 0;
    }],
    // PR 10: Settings → HubSpot. HubSpot's lists on the real table (before the
    // first HubSpot read it's simply empty), the real settings readable, and a
    // save and read back on a scratch table.
    ["hubspot_catalog_query", async () => {
      const c = await preview.hubspotCatalog();
      log.info("api selfcheck hubspot catalog", { read: c.readAt !== null, contactProperties: c.contactProperties.length, dealProperties: c.dealProperties.length, contactLabels: c.contactLabels.length, dealLabels: c.dealLabels.length, counts: c.counts.length });
      return Array.isArray(c.contactProperties) && Array.isArray(c.counts);
    }],
    ["hubspot_settings_round_trip", async () => {
      const real = await admin.getHubspotSettings();
      const probe = { ...real, contactTypeProperty: "selfcheck_type", participantTypes: ["Selfcheck Waiver"], marketingNo: ["No"], childLabels: ["USER_DEFINED:1"], labelDescribes: "to" as const };
      await scratch.setHubspotSettings(real, "selfcheck@example.com");
      await scratch.setHubspotSettings(probe, "selfcheck@example.com");
      const got = await scratch.getHubspotSettings();
      return JSON.stringify(got) === JSON.stringify(probe);
    }],
    // PR 10b: Match preview → HubSpot, every list, on the real tables; the switch read on the
    // real table and written on scratch; a person page with a HubSpot section. Counts only.
    ["hubspot_preview_queries", async () => {
      const counts: Record<string, number> = {};
      let builtWith: string | null = null;
      for (const view of HUBSPOT_PREVIEW_VIEWS) {
        const p = await preview.hubspotPreview(view, 1);
        counts[view] = p.total;
        builtWith = p.builtWith;
        if (p.items.length > p.pageSize || p.total < p.items.length) return false;
      }
      const sw = await admin.getHubspotSwitch();
      log.info("api selfcheck hubspot preview", { builtWith: builtWith ?? "none", switchOn: sw.on, ...counts });
      return true;
    }],
    ["hubspot_switch_round_trip", async () => {
      await scratch.setHubspotSwitch(true, "selfcheck@example.com");
      const on = await scratch.getHubspotSwitch();
      await scratch.setHubspotSwitch(false, "selfcheck@example.com");
      const off = await scratch.getHubspotSwitch();
      return on.on && on.setBy === "selfcheck@example.com" && !!on.setAt && !off.on;
    }],
    // PR 7b: full detail. Reads on the real tables; counts only.
    ["detail_queries", async () => {
      const h = householdId ? await crm.householdPage(householdId) : null;
      const camper = h?.members.find((m) => m.role === "camper");
      const p = camper ? await crm.personPage(camper.personId) : null;
      log.info("api selfcheck detail", {
        householdSessions: h?.detail.sessions.length ?? -1, householdBookings: h?.detail.bookings.length ?? -1, facts: h?.facts !== null && h?.facts !== undefined,
        located: !!h?.facts?.location, camperSessions: p?.detail.sessions.length ?? -1, camperSeasons: p?.detail.camperSeasons.length ?? -1,
      });
      const rounded = !h?.facts?.location || (Math.abs(h.facts.location.lat * 1000 - Math.round(h.facts.location.lat * 1000)) < 1e-6 && Math.abs(h.facts.location.lon * 1000 - Math.round(h.facts.location.lon * 1000)) < 1e-6);
      return (!householdId || h !== null) && (!camper || p !== null) && rounded;
    }],
    ["money_queries", async () => {
      const [p, h, none] = await Promise.all([
        personId ? crm.money("person", personId) : Promise.resolve(null),
        householdId ? crm.money("household", householdId) : Promise.resolve(null),
        crm.money("person", "p_0000000000000000"),
      ]);
      const lines = (m: typeof p) => m?.seasons.reduce((a, s) => a + s.lines.length, 0) ?? -1;
      log.info("api selfcheck money", { personSeasons: p?.seasons.length ?? -1, personLines: lines(p), householdSeasons: h?.seasons.length ?? -1, householdLines: lines(h) });
      return (!personId || p !== null) && (!householdId || h !== null) && none === null;
    }],
    ["school_names", async () => {
      const official = loadOfficialSchools();
      const spellings = await crm.schoolSpellings();
      const name = await new SchoolNames(pageSettings, official, async () => spellings).namer();
      const named = spellings.filter((s) => name(s.entered) !== null).length;
      log.info("api selfcheck schools", { spellings: spellings.length, official: official.length, named });
      return official.length > 0 && (spellings.length === 0 || named > 0);
    }],
    ["season_starts_readable", async () => {
      const starts = await pageSettings.campminderStarts();
      log.info("api selfcheck season starts", { seasons: Object.keys(starts).length });
      return typeof starts === "object";
    }],
    ["access_log_round_trip", async () => {
      await scratch.ensureTables();
      await scratch.logAccess({ at: new Date().toISOString(), email: "selfcheck@example.com", action: "selfcheck", targetId: "p_0000000000000000", rowCount: 3 });
      const rows = await scratch.readAccessLog("selfcheck", 1);
      return rows.length === 1 && rows[0]!.email === "selfcheck@example.com" && rows[0]!.targetId === "p_0000000000000000" && rows[0]!.rowCount === 3;
    }],
    // The real access log takes rows by streaming (a new scratch table can't
    // yet, so the round trip above may use the DML fallback). One row a deploy,
    // action "selfcheck_stream", no person: the log's own pages never list it.
    ["access_log_stream", async () => {
      const marker = `selfcheck-${Date.now()}`;
      await admin.logAccess({ at: new Date().toISOString(), email: "selfcheck@example.com", action: "selfcheck_stream", targetId: marker, rowCount: 1 });
      const rows = await admin.readAccessLog("selfcheck_stream", 1);
      const how = admin.lastLogWrite ?? "stream";
      log.info("api selfcheck access log stream", { write: how, readBack: rows.length });
      return how === "stream" && rows[0]?.targetId === marker;
    }],
    // Access → Access log's query, on the real log (read only).
    ["access_log_list", async () => {
      const [all, filtered] = await Promise.all([admin.listAccessLog({}, 5), admin.listAccessLog({ email: "selfcheck@example.com", action: "search" }, 5)]);
      log.info("api selfcheck access log list", { rows: all.length, filtered: filtered.length });
      return all.length <= 5 && all.every((r) => !r.action.startsWith("selfcheck")) && filtered.length === 0;
    }],
    // PR 7e: the memory copy, loaded from the real tables, answers as BigQuery does.
    ...(deps.snapshot ? [["memory_copy", () => checkSnapshot({ source: deps.snapshot!, crm, admin }, { personId, householdId }, log)] as [string, () => Promise<boolean>]] : []),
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
