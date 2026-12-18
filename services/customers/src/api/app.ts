import { randomBytes } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import {
  ACCESS_LOG_LIMIT,
  aidRulesSchema,
  crmHubspotSettingsSchema,
  type CrmHubspotSettingsResponse,
  customerAccessListSchema,
  isPreviewView,
  HUBSPOT_PREVIEW_VIEWS,
  type HubspotPreviewView,
  type CrmHubspotPreviewResponse,
  isRemovalReason,
  KEPT_APART_REASON_LABELS,
  NOTE_MAX_LENGTH,
  type AidSettingsResponse,
  type CrmAccessLogResponse,
  type CrmAidResponse,
  type CrmDetail,
  type CrmMoneyResponse,
  type CrmNotesResponse,
  type CrmRemovalsResponse,
  type CrmRemoveResponse,
  type CrmSearchResponse,
  type CustomerAccessResponse,
  type CustomersMeResponse,
  type NoteTargetKind,
} from "@dash/shared";
import type { Logger } from "../log.js";
import { parseSearch } from "../match/search.js";
import { emailRemovalHash, phoneRemovalHash, sourceRemovalHash } from "../removal.js";
import { keyedHash } from "../keyedHash.js";
import type { ContactSource } from "../types.js";
import { cleanAccessList, hasLevel, identify, requireLevel, type AccessListStore, type AuthDeps } from "./access.js";
import { MemoryPageSettings, SchoolNames, type PageSettingsStore } from "./pageSettings.js";
import { warmHandler, type WarmDeps } from "./warm.js";
import { isHouseholdId, isPersonId, moneyLineCount, type AdminStore, type CrmStore, type NoteTarget, type PreviewStore, type RemovalWrite } from "./store.js";

export interface CustomersApiOptions {
  /** null: no sign-in (local development only; refused on Cloud Run). */
  auth: AuthDeps | null;
  allowedDomains: string[];
  access: AccessListStore;
  preview: PreviewStore;
  /** Search and the person and household pages (viewers and up). PR 7e: removalsChanged() refreshes the memory copy's removals. */
  crm: CrmStore & { removalsChanged?(): Promise<void> };
  admin: AdminStore;
  log: Logger;
  /** The pseudonymization key, for removal hashes (PR 8). Read only when someone removes a person. */
  hashKey: () => Promise<string | undefined>;
  /** Settings → Schools and Seasons from Firestore (PR 7b); defaults to none saved. */
  pageSettings?: PageSettingsStore;
  /** The official school directory (PR 7b); empty matches schools among the spellings. */
  officialSchools?: import("@dash/shared").OfficialSchool[];
  /** PR 7e: the scheduler's warm-up call; without it, /internal/warm refuses everything. */
  warm?: WarmDeps;
}

/** Every route lives under /customers-api, the path Firebase Hosting sends here. */
export const BASE = "/customers-api";
const MAX_PAGE = 2000;

export const isNoteId = (id: string) => /^n_[0-9a-f]{16}$/.test(id);
export const isRemovalId = (id: string) => /^r_[0-9a-f]{16}$/.test(id);
const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;

/**
 * An error from a route that handles note text: logged by its type only, so
 * no message (which could quote the text) reaches the logs.
 */
class QuietError extends Error {
  constructor(cause: unknown) {
    super("note or removal request failed");
    this.name = cause instanceof Error && /^[A-Za-z]{1,40}$/.test(cause.name) ? cause.name : "Error";
  }
}
type Handler = (req: Request, res: Response) => Promise<void>;
const quiet = (fn: Handler) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (err) {
    next(new QuietError(err));
  }
};

/** A note's text: trimmed, not empty, at most NOTE_MAX_LENGTH characters. */
export function cleanNote(v: unknown): { ok: true; body: string } | { ok: false; error: string } {
  if (typeof v !== "string") return { ok: false, error: "Send the note as text" };
  const body = v.replace(/\r\n?/g, "\n").trim();
  if (!body) return { ok: false, error: "The note is empty" };
  if (body.length > NOTE_MAX_LENGTH) return { ok: false, error: `Notes are at most ${NOTE_MAX_LENGTH.toLocaleString("en-US")} characters` };
  return { ok: true, body };
}

/**
 * The customers-api service (CUSTOMER_DATABASE.md 3.2 and 10). Every search,
 * page and admin view writes an access-log row (who, when, which view or id,
 * how many rows; for a search what it was read as, never its text) before its
 * data is sent; if the row can't be written, nothing is sent.
 */
export function createCustomersApi(opts: CustomersApiOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  // The scheduler's call, before sign-in: it carries a Google ID token for a service account, not a user's.
  app.post(`${BASE}/internal/warm`, async (req, res) => {
    try {
      await warmHandler(opts.warm, opts.log)(req, res);
    } catch (err) {
      opts.log.error("request failed", err, { route: "internal.warm" });
      if (!res.headersSent) res.status(500).json({ error: "Something went wrong" });
    }
  });

  const api = express.Router();
  api.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  api.use(express.json({ limit: "64kb" }));
  api.use(identify(opts.auth, opts.access));

  const logged = async (req: Request, action: string, targetId: string | null, rowCount: number) => {
    await opts.admin.logAccess({ at: new Date().toISOString(), email: req.customerViewer!.email, action, targetId, rowCount });
  };

  api.get("/me", (req, res) => {
    const v = req.customerViewer!;
    const body: CustomersMeResponse = { email: v.email, level: v.level };
    res.json(body);
  });

  const viewer = requireLevel("viewer");
  const admin = requireLevel("admin");

  // Search sends its text in the body (POST), so it's never in a URL that
  // Cloud Run or Firebase Hosting would write to their request logs.
  api.post("/search", viewer, async (req, res) => {
    const parsed = parseSearch((req.body as { q?: unknown } | undefined)?.q);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const out = await opts.crm.search(parsed.search);
    await logged(req, "search", parsed.search.kind, out.people.length);
    const body: CrmSearchResponse = { kind: parsed.search.kind, total: out.total, people: out.people };
    res.json(body);
  });

  // ---- Full detail (PR 7b) ----
  const pageSettings = opts.pageSettings ?? new MemoryPageSettings();
  const schoolNames = new SchoolNames(pageSettings, opts.officialSchools ?? [], () => opts.crm.schoolSpellings());
  /**
   * The detail as each level may see it: schools named through Settings →
   * Schools, and booking amounts for admins only (money is admins only; balances
   * are never sent to anyone).
   */
  const pageExtras = () => Promise.all([schoolNames.namer(), pageSettings.campminderStarts()]);
  const shapeDetail = (req: Request, d: CrmDetail, [name, campminderStarts]: Awaited<ReturnType<typeof pageExtras>>): CrmDetail => {
    const admin = hasLevel(req.customerViewer?.level ?? null, "admin");
    return {
      campminderStarts,
      sessions: d.sessions,
      camperSeasons: d.camperSeasons.map((c) => ({ ...c, school: name(c.school) })),
      bookings: d.bookings.map(({ amount, ...b }) => (admin ? { ...b, amount: amount ?? null } : b)),
    };
  };

  api.get("/person/:id", viewer, async (req, res) => {
    const id = String(req.params.id);
    // The page and the school names and season starts are fetched together.
    const [out, extras] = await Promise.all([isPersonId(id) ? opts.crm.personPage(id) : Promise.resolve(null), pageExtras()]);
    await logged(req, "person_page", isPersonId(id) ? id : null, out ? 1 : 0);
    if (!out) {
      res.status(404).json({ error: "No such person" });
      return;
    }
    res.json({ ...out, detail: shapeDetail(req, out.detail, extras) });
  });

  api.get("/household/:id", viewer, async (req, res) => {
    const id = String(req.params.id);
    // The page and the school names and season starts are fetched together.
    const [out, extras] = await Promise.all([isHouseholdId(id) ? opts.crm.householdPage(id) : Promise.resolve(null), pageExtras()]);
    await logged(req, "household_page", isHouseholdId(id) ? id : null, out?.members.length ?? 0);
    if (!out) {
      res.status(404).json({ error: "No such household" });
      return;
    }
    res.json({ ...out, detail: shapeDetail(req, out.detail, extras) });
  });

  // Money (PR 7b): admins only, logged before it's sent. Charges and credits, never payments or balances.
  for (const kind of ["person", "household"] as const) {
    api.get(`/${kind}/:id/money`, requireLevel("admin"), async (req, res) => {
      const id = String(req.params.id);
      const valid = kind === "person" ? isPersonId(id) : isHouseholdId(id);
      const out = valid ? await opts.crm.money(kind, id) : null;
      await logged(req, "money_view", valid ? id : null, out ? moneyLineCount(out) : 0);
      if (!out) {
        res.status(404).json({ error: kind === "person" ? "No such person" : "No such household" });
        return;
      }
      const body: CrmMoneyResponse = out;
      res.json(body);
    });
  }

  const sensitive = requireLevel("sensitive");

  // ---- Notes (PR 8): sensitive level only, never in the page replies. ----
  const target = async (req: Request): Promise<NoteTarget | null> => {
    const kind = String(req.params.kind) as NoteTargetKind;
    const id = String(req.params.id);
    if (!((kind === "person" && isPersonId(id)) || (kind === "household" && isHouseholdId(id)))) return null;
    const records = await opts.crm.noteRecords(kind, id);
    return records ? { kind, id, records } : null;
  };

  api.get("/notes/:kind/:id", sensitive, quiet(async (req, res) => {
    const t = await target(req);
    if (!t) {
      res.status(404).json({ error: "No such person or household" });
      return;
    }
    const notes = await opts.admin.listNotes(t);
    await logged(req, "notes_open", t.id, notes.length);
    const body: CrmNotesResponse = { notes };
    res.json(body);
  }));

  api.post("/notes/:kind/:id", sensitive, quiet(async (req, res) => {
    const note = cleanNote((req.body as { body?: unknown } | undefined)?.body);
    if (!note.ok) {
      res.status(400).json({ error: note.error });
      return;
    }
    const t = await target(req);
    if (!t) {
      res.status(404).json({ error: "No such person or household" });
      return;
    }
    const noteId = newId("n");
    await logged(req, "note_add", noteId, 1);
    await opts.admin.addNote(t, noteId, note.body, req.customerViewer!.email);
    res.status(201).json({ noteId });
  }));

  api.put("/notes/:noteId", sensitive, quiet(async (req, res) => {
    const noteId = String(req.params.noteId);
    const note = cleanNote((req.body as { body?: unknown } | undefined)?.body);
    if (!isNoteId(noteId) || !note.ok) {
      res.status(400).json({ error: note.ok ? "No such note" : note.error });
      return;
    }
    await logged(req, "note_edit", noteId, 1);
    if (!(await opts.admin.editNote(noteId, note.body, req.customerViewer!.email))) {
      res.status(404).json({ error: "No such note" });
      return;
    }
    res.json({ noteId });
  }));

  api.delete("/notes/:noteId", sensitive, quiet(async (req, res) => {
    const noteId = String(req.params.noteId);
    if (!isNoteId(noteId)) {
      res.status(404).json({ error: "No such note" });
      return;
    }
    await logged(req, "note_delete", noteId, 1);
    if (!(await opts.admin.deleteNote(noteId))) {
      res.status(404).json({ error: "No such note" });
      return;
    }
    res.json({ noteId });
  }));

  // ---- Financial aid (PR 8): sensitive level; never a filter, never exported. ----
  api.get("/household/:id/aid", sensitive, async (req, res) => {
    const id = String(req.params.id);
    if (!isHouseholdId(id)) {
      res.status(404).json({ error: "No such household" });
      return;
    }
    const rows = await opts.crm.householdAid(id);
    await logged(req, "aid_view", id, rows.length);
    const body: CrmAidResponse = { rows };
    res.json(body);
  });

  api.get("/settings/aid", admin, async (req, res) => {
    const [cand, rules] = await Promise.all([opts.crm.aidCandidates(), opts.admin.getAidRules()]);
    await logged(req, "aid_settings", null, cand.candidates.length);
    const body: AidSettingsResponse = { builtAt: cand.builtAt, candidates: cand.candidates, rules };
    res.json(body);
  });

  api.put("/settings/aid", admin, async (req, res) => {
    const parsed = aidRulesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Send rules as a list of { kind: category or item, value }" });
      return;
    }
    const seen = new Set<string>();
    const rules = parsed.data.rules.filter((r) => !seen.has(`${r.kind}|${r.value}`) && seen.add(`${r.kind}|${r.value}`));
    await logged(req, "aid_rules_update", null, rules.length);
    await opts.admin.setAidRules(rules, req.customerViewer!.email);
    res.json({ rules });
  });

  // ---- Settings → HubSpot (PR 10): admins. HubSpot's lists (metadata) and the choices made from them. ----
  api.get("/settings/hubspot", admin, async (req, res) => {
    const [settings, catalog] = await Promise.all([opts.admin.getHubspotSettings(), opts.preview.hubspotCatalog()]);
    await logged(req, "hubspot_settings", null, catalog.contactProperties.length);
    const body: CrmHubspotSettingsResponse = { settings, catalog };
    res.json(body);
  });

  api.put("/settings/hubspot", admin, async (req, res) => {
    const parsed = crmHubspotSettingsSchema.safeParse((req.body as { settings?: unknown } | undefined)?.settings);
    if (!parsed.success) {
      res.status(400).json({ error: "Those settings can't be saved: choose properties and labels from the lists" });
      return;
    }
    const uniq = (xs: string[]) => [...new Set(xs)];
    const d = parsed.data;
    const settings = {
      ...d,
      participantTypes: uniq(d.participantTypes), schoolTypes: uniq(d.schoolTypes), childLabels: uniq(d.childLabels), parentLabels: uniq(d.parentLabels),
      excludedLabels: uniq(d.excludedLabels), signerOnlyLabels: uniq(d.signerOnlyLabels), marketingYes: uniq(d.marketingYes), marketingNo: uniq(d.marketingNo),
    };
    const overlap = settings.marketingYes.some((v) => settings.marketingNo.some((n) => n.toLowerCase() === v.toLowerCase()))
      || settings.childLabels.some((l) => settings.parentLabels.includes(l));
    if (overlap) {
      res.status(400).json({ error: "A value can't be both yes and no, and a label can't be both Child and Parent" });
      return;
    }
    await logged(req, "hubspot_settings_update", null, 1);
    await opts.admin.setHubspotSettings(settings, req.customerViewer!.email);
    res.json({ settings });
  });

  // ---- Remove and undo (PR 8): admins. Keyed hashes only, never contact details. ----
  api.post("/person/:id/remove", admin, quiet(async (req, res) => {
    const id = String(req.params.id);
    const reason = (req.body as { reason?: unknown } | undefined)?.reason;
    if (!isRemovalReason(reason)) {
      res.status(400).json({ error: "Choose a reason from the list" });
      return;
    }
    const info = isPersonId(id) ? await opts.crm.removalInfo(id) : null;
    if (!info) {
      res.status(404).json({ error: "No such person" });
      return;
    }
    const key = await opts.hashKey();
    if (!key) throw new Error("the pseudonymization key isn't readable");
    // Emails and phones another person also has are left out (decided in
    // PR 8): hashing a shared family email or home phone would remove the
    // other parent too, and a duplicate record would take the real person.
    const rows: RemovalWrite["rows"] = [{ hash: keyedHash(`person|${id}`, key), kind: "person" }];
    for (const r of info.records) {
      const at = r.indexOf(":");
      rows.push({ hash: sourceRemovalHash(r.slice(0, at) as ContactSource, r.slice(at + 1), key), kind: "source" });
    }
    let skippedShared = 0;
    for (const [list, kind, hash] of [[info.emails, "email", emailRemovalHash], [info.phones, "phone", phoneRemovalHash]] as const) {
      for (const x of list) {
        const h = x.others === 0 ? hash(x.value, key) : null;
        if (h) rows.push({ hash: h, kind });
        else skippedShared++;
      }
    }
    const removalId = newId("r");
    await logged(req, "remove", removalId, rows.length - 1);
    await opts.admin.addRemoval({ removalId, personId: id, by: req.customerViewer!.email, reason, sources: info.sources, rows });
    await opts.crm.removalsChanged?.();
    const notesDeleted = await opts.admin.deleteNotesFor({ kind: "person", id, records: info.records });
    const body: CrmRemoveResponse = { removalId, sources: info.sources, identifiers: rows.length - 1, skippedShared, notesDeleted };
    res.json(body);
  }));

  api.get("/removals", admin, async (req, res) => {
    const removals = await opts.admin.listRemovals();
    await logged(req, "removals_list", null, removals.length);
    const body: CrmRemovalsResponse = { removals };
    res.json(body);
  });

  api.post("/removals/:id/undo", admin, async (req, res) => {
    const id = String(req.params.id);
    if (!isRemovalId(id)) {
      res.status(404).json({ error: "No such removal" });
      return;
    }
    await logged(req, "remove_undo", id, 1);
    if (!(await opts.admin.undoRemoval(id, req.customerViewer!.email))) {
      res.status(404).json({ error: "No such removal" });
      return;
    }
    await opts.crm.removalsChanged?.();
    res.json({ removalId: id });
  });

  api.get("/preview/summary", admin, async (req, res) => {
    const summary = await opts.preview.summary();
    await logged(req, "summary", null, summary.stats.length);
    res.json(summary);
  });

  api.get("/preview/list", admin, async (req, res) => {
    const view = req.query.view;
    const page = Number(req.query.page ?? 1);
    const reason = typeof req.query.reason === "string" && req.query.reason ? req.query.reason : undefined;
    if (!isPreviewView(view) || !Number.isInteger(page) || page < 1 || page > MAX_PAGE || (reason && !(reason in KEPT_APART_REASON_LABELS))) {
      res.status(400).json({ error: "Unknown view or page" });
      return;
    }
    const out = await opts.preview.list(view, { page, reason: view === "kept_apart" ? reason : undefined });
    await logged(req, view, reason ?? null, out.rows.length);
    res.json(out);
  });

  api.get("/preview/person/:id", admin, async (req, res) => {
    const id = String(req.params.id);
    const out = isPersonId(id) ? await opts.preview.person(id) : null;
    await logged(req, "person", isPersonId(id) ? id : null, out?.records.length ?? 0);
    if (!out) {
      res.status(404).json({ error: "No such person in the latest build" });
      return;
    }
    res.json(out);
  });

  api.get("/preview/household/:id", admin, async (req, res) => {
    const id = String(req.params.id);
    const out = isHouseholdId(id) ? await opts.preview.household(id) : null;
    await logged(req, "household", isHouseholdId(id) ? id : null, out?.members.length ?? 0);
    if (!out) {
      res.status(404).json({ error: "No such household in the latest build" });
      return;
    }
    res.json(out);
  });

  // Match preview → HubSpot (PR 10b, admins): what HubSpot changes, and the switch.
  api.get("/preview/hubspot", admin, async (req, res) => {
    const view = typeof req.query.view === "string" && req.query.view ? req.query.view : "joins_person";
    const page = Number(req.query.page ?? 1);
    if (!(HUBSPOT_PREVIEW_VIEWS as readonly string[]).includes(view) || !Number.isInteger(page) || page < 1 || page > MAX_PAGE) {
      res.status(400).json({ error: "Unknown view or page" });
      return;
    }
    const [out, sw] = await Promise.all([opts.preview.hubspotPreview(view as HubspotPreviewView, page), opts.admin.getHubspotSwitch()]);
    await logged(req, "hubspot_preview", view, out.items.length);
    const body: CrmHubspotPreviewResponse = { ...out, switch: sw };
    res.json(body);
  });

  api.put("/preview/hubspot/switch", admin, async (req, res) => {
    const on = (req.body as { on?: unknown } | undefined)?.on;
    if (typeof on !== "boolean") {
      res.status(400).json({ error: "Send on: true or false" });
      return;
    }
    await logged(req, "hubspot_switch", on ? "on" : "off", 1);
    await opts.admin.setHubspotSwitch(on, req.customerViewer!.email);
    res.json(await opts.admin.getHubspotSwitch());
  });

  // Access → Access log (admins): who opened what, never contact details or search text.
  api.get("/access-log", admin, async (req, res) => {
    const email = typeof req.query.email === "string" ? req.query.email.trim().toLowerCase().slice(0, 200) : "";
    const action = typeof req.query.action === "string" && /^[a-z_]{1,40}$/.test(req.query.action) ? req.query.action : "";
    const rows = await opts.admin.listAccessLog({ email, action }, ACCESS_LOG_LIMIT);
    await logged(req, "access_log_view", null, rows.length);
    const body: CrmAccessLogResponse = { rows: rows.map((r) => ({ at: r.at, email: r.email, action: r.action, targetId: r.targetId, rowCount: r.rowCount })) };
    res.json(body);
  });

  api.get("/access", admin, async (req, res) => {
    const list = await opts.access.get();
    const body: CustomerAccessResponse = { viewers: list.viewers ?? [], sensitive: list.sensitive ?? [], admins: list.admins ?? [], allowedDomains: opts.allowedDomains };
    await logged(req, "access_list", null, body.viewers.length + body.sensitive.length + body.admins.length);
    res.json(body);
  });

  api.put("/access", admin, async (req, res) => {
    const parsed = customerAccessListSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Send viewers, sensitive and admins as lists of emails" });
      return;
    }
    const cleaned = cleanAccessList(parsed.data, opts.allowedDomains, req.customerViewer!.email);
    if (!cleaned.ok) {
      res.status(400).json({ error: cleaned.error });
      return;
    }
    const l = cleaned.list;
    await logged(req, "access_update", null, l.viewers.length + l.sensitive.length + l.admins.length);
    await opts.access.set(l, req.customerViewer!.email);
    const body: CustomerAccessResponse = { ...l, allowedDomains: opts.allowedDomains };
    res.json(body);
  });

  api.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  // Errors are logged scrubbed (log.ts) and never echoed to the browser.
  api.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    // A body that isn't JSON: its parser's message can quote the body (a note's text).
    if ((err as { type?: unknown } | null)?.type === "entity.parse.failed") {
      if (!res.headersSent) res.status(400).json({ error: "Send JSON" });
      return;
    }
    opts.log.error("request failed", err, { route: req.route?.path ? String(req.route.path).replace(/[^a-z/:_]/g, "").replace(/\//g, ".").replace(/^\./, "") || "unknown" : "unknown" });
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong; try again in a minute" });
  });

  app.use(BASE, api);
  return app;
}
