import type { NextFunction, Request, Response } from "express";
import type { CustomerAccessLevel, CustomerAccessList } from "@dash/shared";

/**
 * Who may use the customer database (CUSTOMER_DATABASE.md 3.2). Sign-in is
 * checked as on the dashboard (a verified Google account in an allowed
 * domain); then the account must be on Firestore config/customerAccess.
 * Unlike the dashboard's list, an empty list means nobody.
 */
export interface VerifiedToken {
  email?: string;
  email_verified?: boolean;
  firebase?: { sign_in_provider?: string };
}

export interface AccessListStore {
  get(): Promise<CustomerAccessList>;
  set(list: CustomerAccessList, by: string): Promise<void>;
}

export interface AuthDeps {
  verifyIdToken(token: string): Promise<VerifiedToken>;
  allowedDomains: string[];
}

export type CustomerViewer = { email: string; level: CustomerAccessLevel | null };
export type SignInDecision = { ok: true; email: string } | { ok: false; reason: string };

/** The dashboard's sign-in rule: a verified Google account in an allowed domain. */
export function decideSignIn(token: VerifiedToken, allowedDomains: string[]): SignInDecision {
  const email = token.email?.toLowerCase();
  if (!email || token.email_verified !== true) return { ok: false, reason: "A verified Google account is required" };
  if (token.firebase?.sign_in_provider !== "google.com") return { ok: false, reason: "Sign in with Google" };
  if (!allowedDomains.includes(email.split("@")[1] ?? "")) return { ok: false, reason: "Sign in with your organization Google account" };
  return { ok: true, email };
}

const RANK: Record<CustomerAccessLevel, number> = { viewer: 1, sensitive: 2, admin: 3 };

/** The highest level the list gives this email; null when it's on no list. */
export function accessLevel(email: string, list: CustomerAccessList): CustomerAccessLevel | null {
  const e = email.toLowerCase();
  const on = (xs: string[]) => xs.some((x) => x.trim().toLowerCase() === e);
  if (on(list.admins)) return "admin";
  if (on(list.sensitive)) return "sensitive";
  if (on(list.viewers)) return "viewer";
  return null;
}

export const hasLevel = (have: CustomerAccessLevel | null, need: CustomerAccessLevel) => have !== null && RANK[have] >= RANK[need];

const EMAIL = /^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

/**
 * A list as saved from the Access page: trimmed, lowercased, de-duplicated,
 * each email in an allowed domain. Refuses a list that would leave no admin
 * or that drops the person saving it from the admins.
 */
export function cleanAccessList(list: CustomerAccessList, allowedDomains: string[], savedBy: string): { ok: true; list: CustomerAccessList } | { ok: false; error: string } {
  const clean = (xs: string[]) => [...new Set(xs.map((x) => x.trim().toLowerCase()).filter(Boolean))].sort();
  const out = { viewers: clean(list.viewers), sensitive: clean(list.sensitive), admins: clean(list.admins) };
  for (const e of [...out.viewers, ...out.sensitive, ...out.admins]) {
    if (!EMAIL.test(e)) return { ok: false, error: "One of the entries isn't an email address" };
    if (!allowedDomains.includes(e.split("@")[1]!)) return { ok: false, error: `Only ${allowedDomains.map((d) => `@${d}`).join(", ")} accounts can be given access` };
  }
  if (out.admins.length === 0) return { ok: false, error: "Keep at least one admin" };
  if (!out.admins.includes(savedBy.toLowerCase())) return { ok: false, error: "You can't remove yourself from the admins; ask another admin" };
  return { ok: true, list: out };
}

declare module "express-serve-static-core" {
  interface Request {
    customerViewer?: CustomerViewer;
  }
}

/**
 * Sets req.customerViewer for any signed-in account in an allowed domain
 * (level null when it's on no list); 401/403 otherwise. `auth` null is local
 * development only (refused on Cloud Run by the server's config).
 */
export function identify(auth: AuthDeps | null, access: AccessListStore) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      let email = "dev@localhost";
      if (auth) {
        const header = req.get("authorization") ?? "";
        const token = header.startsWith("Bearer ") ? header.slice(7) : "";
        if (!token) {
          res.status(401).json({ error: "Sign-in required" });
          return;
        }
        let decoded: VerifiedToken;
        try {
          decoded = await auth.verifyIdToken(token);
        } catch {
          res.status(401).json({ error: "Session expired, please sign in again" });
          return;
        }
        const d = decideSignIn(decoded, auth.allowedDomains);
        if (!d.ok) {
          res.status(403).json({ error: d.reason });
          return;
        }
        email = d.email;
      }
      req.customerViewer = { email, level: auth ? accessLevel(email, await access.get()) : "admin" };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireLevel(need: CustomerAccessLevel) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!hasLevel(req.customerViewer?.level ?? null, need)) {
      res.status(403).json({ error: need === "admin" ? "Only customer database admins can open this" : "Your account isn't on the customer access list" });
      return;
    }
    next();
  };
}

export class MemoryAccessList implements AccessListStore {
  constructor(public list: CustomerAccessList = { viewers: [], sensitive: [], admins: [] }) {}
  async get() {
    return this.list;
  }
  async set(list: CustomerAccessList) {
    this.list = list;
  }
}
