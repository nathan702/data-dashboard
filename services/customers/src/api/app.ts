import express, { type NextFunction, type Request, type Response } from "express";
import { customerAccessListSchema, isPreviewView, KEPT_APART_REASON_LABELS, type CrmSearchResponse, type CustomerAccessResponse, type CustomersMeResponse } from "@dash/shared";
import type { Logger } from "../log.js";
import { parseSearch } from "../match/search.js";
import { cleanAccessList, identify, requireLevel, type AccessListStore, type AuthDeps } from "./access.js";
import { isHouseholdId, isPersonId, type AdminStore, type CrmStore, type PreviewStore } from "./store.js";

export interface CustomersApiOptions {
  /** null: no sign-in (local development only; refused on Cloud Run). */
  auth: AuthDeps | null;
  allowedDomains: string[];
  access: AccessListStore;
  preview: PreviewStore;
  /** Search and the person and household pages (viewers and up). */
  crm: CrmStore;
  admin: AdminStore;
  log: Logger;
}

/** Every route lives under /customers-api, the path Firebase Hosting sends here. */
export const BASE = "/customers-api";
const MAX_PAGE = 2000;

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

  api.get("/person/:id", viewer, async (req, res) => {
    const id = String(req.params.id);
    const out = isPersonId(id) ? await opts.crm.personPage(id) : null;
    await logged(req, "person_page", isPersonId(id) ? id : null, out ? 1 : 0);
    if (!out) {
      res.status(404).json({ error: "No such person" });
      return;
    }
    res.json(out);
  });

  api.get("/household/:id", viewer, async (req, res) => {
    const id = String(req.params.id);
    const out = isHouseholdId(id) ? await opts.crm.householdPage(id) : null;
    await logged(req, "household_page", isHouseholdId(id) ? id : null, out?.members.length ?? 0);
    if (!out) {
      res.status(404).json({ error: "No such household" });
      return;
    }
    res.json(out);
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
    opts.log.error("request failed", err, { route: req.route?.path ? String(req.route.path).replace(/[^a-z/:_]/g, "").replace(/\//g, ".").replace(/^\./, "") || "unknown" : "unknown" });
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong; try again in a minute" });
  });

  app.use(BASE, api);
  return app;
}
