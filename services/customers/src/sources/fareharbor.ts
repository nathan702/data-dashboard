import { HttpError, requestJson } from "../http.js";
import type { Logger } from "../log.js";
import { splitFullName } from "../normalize/name.js";
import { RemovalFilter } from "../removal.js";
import type { SecretStore } from "../secrets.js";
import type { ContactStore } from "../store.js";
import type { ContactRecord } from "../types.js";

/**
 * FareHarbor booking contacts → raw_contacts.fareharbor, one row per booking
 * (source id "company:uuid"), so the build can join a person to the
 * dashboard's bookings by booking id.
 *
 * Kept from each booking's contact block: name (one field, split as a best
 * guess), email, phone and the "subscribe to email updates" box. Never read:
 * custom-field answers, notes, participants, vouchers or payment details.
 *
 * The same API keys and paths as the dashboard's FareHarbor connector. New
 * bookings every run (by creation time); all bookings again once a week to
 * pick up edited contact details, resuming where a run stopped.
 */
export const COMPANIES_SECRET = "fareharbor-companies";
const clientIdSecret = (c: string) => `fareharbor-${c}-client-id`;
const clientSecretSecret = (c: string) => `fareharbor-${c}-client-secret`;
const SHORTNAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const PAGE = 100;
const OVERLAP_MS = 10 * 60_000;
const WEEK_MS = 7 * 86_400_000;
const MIN_REQUEST_GAP_MS = 110;
/**
 * Contacts held in memory before they're written. BigQuery allows only about
 * 5 changes to one table every 10 seconds, and each write changes several
 * tables, so writing every 100-booking page went over that limit.
 */
const FLUSH_AT = 5000;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * A booking's contact block → a contact record, or null when there's nothing
 * to identify anyone by. Field names are read forgivingly (the API docs need
 * a login): name or first/last name; email; phone or normalized_phone.
 */
export function contactFromBooking(raw: unknown, company: string): ContactRecord | null {
  const b = obj(raw);
  const uuid = str(b.uuid);
  if (!uuid) return null;
  const c = obj(b.contact);
  const split = splitFullName(str(c.name));
  const firstName = str(c.first_name) ?? split.firstName;
  const lastName = str(c.last_name) ?? split.lastName;
  const email = str(c.email);
  const phone = str(c.normalized_phone) ?? str(c.phone);
  if (!email && !phone && !lastName) return null;
  const subscribed = c.is_subscribed_for_email_updates;
  return {
    source: "fareharbor",
    sourceId: `${company}:${uuid}`,
    kind: "customer",
    firstName,
    lastName,
    emails: email ? [email] : [],
    phones: phone ? [phone] : [],
    address: null,
    emailConsent: typeof subscribed === "boolean" ? subscribed : null,
  };
}

export interface FareharborContactsConfig {
  secrets: SecretStore;
  store: ContactStore;
  log: Logger;
  pseudonymizationKey: string;
  baseUrl?: string;
  tokenUrl?: string;
  historyStart?: string;
  /** Stop starting new pages after this long; the next run resumes. */
  budgetMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /**
   * A removal was undone at this time (customers_admin.removal_undos): a full
   * read that finished before it runs again, so the person's bookings return.
   */
  fullReadAfter?: string | null;
}

interface Counts {
  bookings: number;
  contacts: number;
  withEmail: number;
  withPhone: number;
  withName: number;
  removed: number;
  /** Companies whose read failed this run (the others still ran). */
  companiesFailed: number;
}

export class FareharborContacts {
  private readonly base: string;
  private readonly tokenUrl: string;
  private readonly tokens = new Map<string, string>();
  private lastRequest = 0;
  private readonly started = Date.now();
  constructor(private readonly cfg: FareharborContactsConfig) {
    this.base = cfg.baseUrl ?? "https://api.fareharbor.com/v1";
    this.tokenUrl = cfg.tokenUrl ?? "https://api.fareharbor.com/v1/authentication/token/";
  }
  private sleep(ms: number) {
    return (this.cfg.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);
  }
  private outOfTime() {
    return Date.now() - this.started > (this.cfg.budgetMs ?? 20 * 60_000);
  }
  private async pace() {
    const wait = this.lastRequest + MIN_REQUEST_GAP_MS - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.lastRequest = Date.now();
  }

  async companies(): Promise<string[]> {
    const raw = (await this.cfg.secrets.get(COMPANIES_SECRET)) ?? "";
    return raw
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => SHORTNAME.test(s));
  }

  private async token(company: string, fresh = false): Promise<string | null> {
    if (!fresh && this.tokens.has(company)) return this.tokens.get(company)!;
    const id = await this.cfg.secrets.get(clientIdSecret(company));
    const secret = await this.cfg.secrets.get(clientSecretSecret(company));
    if (!id || !secret) return null;
    await this.pace();
    const res = await requestJson<{ token?: string }>(this.tokenUrl, {
      body: { client_id: id, client_secret: secret, organization: company },
      fetchImpl: this.cfg.fetchImpl,
      sleep: this.cfg.sleep,
      maxRetries: 3,
    });
    if (!res.token) throw new Error("FareHarbor sign-in returned no token");
    this.tokens.set(company, res.token);
    return res.token;
  }

  private async page(company: string, params: Record<string, string | number>): Promise<Json[]> {
    const qs = new URLSearchParams({ company_shortname: company });
    for (const [k, v] of Object.entries(params)) qs.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(company, attempt > 0);
      if (!token) throw new Error("FareHarbor keys missing");
      await this.pace();
      try {
        const res = await requestJson<{ data?: Json[] }>(`${this.base}/bookings/?${qs}`, {
          headers: { Authorization: `Bearer ${token}` },
          fetchImpl: this.cfg.fetchImpl,
          sleep: this.cfg.sleep,
          // FareHarbor sometimes times out (504) for a while: about 2.5 minutes of retries.
          maxRetries: 8,
        });
        return res.data ?? [];
      } catch (err) {
        if (err instanceof HttpError && err.status === 401 && attempt === 0) continue;
        throw err;
      }
    }
  }

  /**
   * Bookings created from `since` on, oldest first, written in batches of
   * FLUSH_AT contacts; `cursorKey` keeps the newest creation time written.
   * Returns whether it got to the end.
   *
   * Keyset paging: each page asks for bookings created after the last one
   * read, so FareHarbor never has to skip thousands of rows (deep offsets
   * timed out with HTTP 504). Each new start is a second early, in case
   * created_after is exclusive or coarse; bookings already read are skipped.
   * Offset is used only when a whole page shares one creation time.
   */
  private async walk(company: string, since: string, cursorKey: string, filter: RemovalFilter, counts: Counts): Promise<boolean> {
    let after = Date.parse(since) - OVERLAP_MS;
    let offset = 0;
    const seen = new Set<string>();
    let batch: ContactRecord[] = [];
    let newest: string | null = null;
    // Write what's held, then move the cursor, so a cut-off run re-reads at most one batch.
    const flush = async () => {
      if (batch.length) await this.cfg.store.upsert("fareharbor", batch);
      if (newest) await this.cfg.store.setCursor(cursorKey, newest);
      batch = [];
      newest = null;
    };
    try {
      for (;;) {
        if (this.outOfTime()) {
          await flush();
          return false;
        }
        const rows = await this.page(company, { created_after: new Date(after).toISOString(), sort_by: "created_at", sort_order: "asc", limit: PAGE, offset });
        const fresh = rows.filter((r) => {
          const id = str(r.uuid) ?? JSON.stringify(r);
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
        counts.bookings += fresh.length;
        const records = fresh.map((r) => contactFromBooking(r, company)).filter((r): r is ContactRecord => r !== null);
        const { kept, dropped } = filter.apply(records);
        counts.removed += dropped;
        counts.contacts += kept.length;
        counts.withEmail += kept.filter((r) => r.emails.length).length;
        counts.withPhone += kept.filter((r) => r.phones.length).length;
        counts.withName += kept.filter((r) => r.lastName).length;
        batch.push(...kept);
        const last = rows.map((r) => str(r.created_at)).filter((t): t is string => !!t && Number.isFinite(Date.parse(t))).pop();
        if (last) newest = new Date(Date.parse(last)).toISOString();
        if (rows.length < PAGE) {
          await flush();
          return true;
        }
        if (batch.length >= FLUSH_AT) await flush();
        const next = last ? Date.parse(last) - 1000 : after;
        if (next > after) {
          after = next;
          offset = 0;
        } else offset += PAGE;
      }
    } catch (err) {
      await flush(); // keep what was read before the failure
      throw err;
    }
  }

  async run(): Promise<{ status: "ok" | "not_connected" | "partial"; counts: Counts }> {
    const counts: Counts = { bookings: 0, contacts: 0, withEmail: 0, withPhone: 0, withName: 0, removed: 0, companiesFailed: 0 };
    const companies = await this.companies();
    if (companies.length === 0) return { status: "not_connected", counts };
    const store = this.cfg.store;
    await store.ensureTables("fareharbor");
    const removals = await store.removalHashes();
    const filter = new RemovalFilter(removals, this.cfg.pseudonymizationKey);
    const now = (this.cfg.now?.() ?? new Date()).getTime();
    const start = this.cfg.historyStart ?? "2019-01-01T00:00:00.000Z";
    let finished = true;
    let connected = 0;
    let lastError: unknown;
    for (const company of companies) {
      if (!(await this.token(company))) {
        this.cfg.log.warn("fareharbor company not connected", { source: "fareharbor" });
        continue;
      }
      connected++;
      try {
        // 1. New bookings since the last run (everything on the first run).
        const newKey = `fareharbor:new:${company}`;
        const doneKey = `fareharbor:full_done:${company}`;
        const posKey = `fareharbor:full_pos:${company}`;
        const since = await store.getCursor(newKey);
        const newDone = await this.walk(company, since ?? start, newKey, filter, counts);
        finished = newDone && finished;
        // A first run that read everything counts as this week's full read; a
        // company with no bookings yet starts next time from now, not from 2019.
        if (since === null && newDone) {
          await store.setCursor(doneKey, new Date(now).toISOString());
          if ((await store.getCursor(newKey)) === null) await store.setCursor(newKey, new Date(now).toISOString());
        }
        // 2. Weekly: every booking again, for contact details edited since.
        const lastFull = await store.getCursor(doneKey);
        const pos = await store.getCursor(posKey);
        const undone = this.cfg.fullReadAfter && lastFull ? Date.parse(lastFull) < Date.parse(this.cfg.fullReadAfter) : false;
        if (!this.outOfTime() && (pos || !lastFull || undone || now - Date.parse(lastFull) >= WEEK_MS)) {
          if (await this.walk(company, pos || start, posKey, filter, counts)) {
            await store.setCursor(posKey, "");
            await store.setCursor(doneKey, new Date(now).toISOString());
          } else finished = false;
        }
      } catch (err) {
        // One company's trouble (FareHarbor timing out, say) doesn't stop the others.
        this.cfg.log.error("fareharbor company failed", err, { source: "fareharbor" });
        counts.companiesFailed++;
        finished = false;
        lastError = err;
      }
    }
    if (connected > 0 && counts.companiesFailed === connected) throw lastError;
    // People removed since their rows were stored.
    if (removals.length) {
      const removedIds = (await store.all("fareharbor")).filter((r) => filter.isRemoved(r)).map((r) => r.sourceId);
      counts.removed += await store.deleteIds("fareharbor", removedIds);
    }
    if (connected === 0) return { status: "not_connected", counts };
    return { status: finished ? "ok" : "partial", counts };
  }

  /**
   * One-off survey (step "fareharbor-survey"): which fields recent bookings
   * carry, to see whether guests or waivers hold names or emails. Reads up to
   * `pages` pages per company from the last year and stores nothing. Logs
   * only field names (as labels) with counts: how often each appears, has a
   * value, looks like an email, looks like a phone. Never a value.
   */
  async survey(pages = 5): Promise<{ bookings: number; fields: Map<string, FieldCounts> }> {
    const fields = new Map<string, FieldCounts>();
    let bookings = 0;
    const since = new Date((this.cfg.now?.() ?? new Date()).getTime() - 365 * 86_400_000).toISOString();
    for (const company of await this.companies()) {
      if (!(await this.token(company))) continue;
      for (let p = 0; p < pages; p++) {
        const rows = await this.page(company, { created_after: since, sort_by: "created_at", sort_order: "asc", limit: PAGE, offset: p * PAGE });
        bookings += rows.length;
        for (const r of rows) surveyValue(r, "booking", fields, 0);
        if (rows.length < PAGE) break;
      }
    }
    return { bookings, fields };
  }
}

export interface FieldCounts {
  seen: number;
  withValue: number;
  emailLike: number;
  phoneLike: number;
}

/** A field path as a log label: lowercase, dots between parts, at most 41 characters (the end kept). */
export function fieldLabel(path: string): string {
  const l = path.toLowerCase().replace(/[^a-z0-9.]+/g, "_").replace(/_+/g, "_").replace(/(^|\.)_|_($|\.)/g, "$1$2");
  const cut = l.length > 41 ? l.slice(-41).replace(/^[^a-z]+/, "") : l;
  return /^[a-z]/.test(cut) ? cut : `f${cut}`.slice(0, 41);
}

const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const PHONE_LIKE = /(\d[\s().-]*){10,}/;

/**
 * Walk a booking, counting each field path. Custom fields are counted under
 * their own name ("guest_field.<name>" / "booking_field.<name>"), since
 * that's where a form asking each guest for a name or email would put it.
 */
export function surveyValue(v: unknown, path: string, out: Map<string, FieldCounts>, depth: number) {
  const bump = (label: string, value: unknown) => {
    const c = out.get(label) ?? { seen: 0, withValue: 0, emailLike: 0, phoneLike: 0 };
    c.seen++;
    const text = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
    if (text.trim() || (value && typeof value === "object" && Object.keys(value).length)) c.withValue++;
    if (EMAIL_LIKE.test(text)) c.emailLike++;
    if (PHONE_LIKE.test(text)) c.phoneLike++;
    out.set(label, c);
  };
  if (depth > 5) return;
  if (Array.isArray(v)) {
    for (const item of v) surveyValue(item, path, out, depth + 1);
    return;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    // A custom field answer: count it by the field's name.
    const cf = o.custom_field && typeof o.custom_field === "object" ? (o.custom_field as Record<string, unknown>) : null;
    const cfName = typeof cf?.name === "string" ? cf.name : null;
    if (cfName && path.endsWith("custom_field_values")) {
      const scope = path.includes("customers") ? "guest_field" : "booking_field";
      bump(fieldLabel(`${scope}.${cfName}`), o.display_value ?? o.value ?? o.name);
    }
    for (const [k, val] of Object.entries(o)) {
      const p = `${path}.${k}`;
      bump(fieldLabel(p), val);
      if (val && typeof val === "object") surveyValue(val, p, out, depth + 1);
    }
  }
}
