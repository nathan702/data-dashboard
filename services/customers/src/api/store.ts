import { createHash } from "node:crypto";
import {
  PREVIEW_PAGE_SIZE,
  type PreviewHouseholdDetail,
  type PreviewHouseholdRow,
  type PreviewIdChangeRow,
  type PreviewLinkRow,
  type PreviewListResponse,
  type PreviewPersonDetail,
  type PreviewPersonRow,
  type PreviewSourceRecord,
  type PreviewSummary,
  type PreviewView,
} from "@dash/shared";
import type { BuildResult, HouseholdOut, MatchLink, PersonOut, SourceRecordOut } from "../match/build.js";

/** One row of customers_admin.access_log: who opened what, never contact details. */
export interface AccessLogEntry {
  at: string;
  email: string;
  /** The view, "person", "household", "summary", "access_list" or "access_update". */
  action: string;
  targetId: string | null;
  rowCount: number;
}

export interface ListOptions {
  page: number;
  /** kept_apart only: one reason. */
  reason?: string;
  pageSize?: number;
}

/** Reads the customers tables the build writes (read-only for this account). */
export interface PreviewStore {
  summary(): Promise<PreviewSummary>;
  list(view: PreviewView, opts: ListOptions): Promise<PreviewListResponse>;
  person(id: string): Promise<PreviewPersonDetail | null>;
  household(id: string): Promise<PreviewHouseholdDetail | null>;
}

/** customers_admin: the access log, and the removals table the ingest reads. */
export interface AdminStore {
  /** Creates access_log and removals if missing. */
  ensureTables(): Promise<void>;
  logAccess(entry: AccessLogEntry): Promise<void>;
  /** The latest entries for an action (self-check and tests). */
  readAccessLog(action: string, limit: number): Promise<AccessLogEntry[]>;
  /** The ingest's removals query (self-check): how many hashes. */
  countRemovals(): Promise<number>;
}

/** Person and household ids as the build makes them (p_ / h_ and a hex hash). */
export const isPersonId = (id: string) => /^p_[0-9a-f]{16}$/.test(id);
export const isHouseholdId = (id: string) => /^h_[0-9a-f]{16}$/.test(id);

const recordKey = (r: { source: string; sourceId: string }) => `${r.source}:${r.sourceId}`;
const shuffleKey = (l: MatchLink) => createHash("sha256").update(`${l.a}|${l.b}`).digest("hex");

/** The demo warehouse: one build of made-up people, kept in memory. */
export class MemoryPreviewStore implements PreviewStore {
  private readonly records = new Map<string, SourceRecordOut>();
  constructor(
    private readonly res: BuildResult,
    private readonly builtAt: string | null = new Date().toISOString(),
    private readonly idChangesAt: string = new Date().toISOString(),
  ) {
    for (const r of res.sourceRecords) this.records.set(recordKey(r), r);
  }

  async summary(): Promise<PreviewSummary> {
    return { builtAt: this.builtAt, stats: this.builtAt ? this.res.stats : [] };
  }

  private personRow(p: PersonOut): PreviewPersonRow {
    return { personId: p.personId, kind: p.kind, firstName: p.firstName, lastName: p.lastName, emails: p.emails, phones: p.phones, sources: p.sources, recordCount: p.recordCount, householdCount: p.householdIds.length };
  }
  private householdRow(h: HouseholdOut): PreviewHouseholdRow {
    return { householdId: h.householdId, label: h.label, city: h.address?.city ?? null, state: h.address?.state ?? null, zip: h.address?.zip ?? null, memberCount: h.memberCount, camperCount: h.camperCount, guardianCount: h.guardianCount, campminderHouseholdIds: h.campminderHouseholdIds };
  }
  private side(key: string) {
    const r = this.records.get(key);
    return { record: key, source: r?.source ?? key.split(":")[0]!, firstName: r?.firstName ?? null, lastName: r?.lastName ?? null, personId: r?.personId ?? null };
  }
  private linkRow(l: MatchLink): PreviewLinkRow {
    return { rule: l.rule, blocked: l.blocked, reason: l.reason, a: this.side(l.a), b: this.side(l.b) };
  }
  private sourceRecord(r: SourceRecordOut): PreviewSourceRecord {
    return { record: recordKey(r), source: r.source, sourceId: r.sourceId, kind: r.kind, personId: r.personId, firstName: r.firstName, lastName: r.lastName, emails: r.emails, phones: r.phones, addressKey: r.addressKey, guarded: r.guarded };
  }
  private idChangeRow(c: BuildResult["idChanges"][number]): PreviewIdChangeRow {
    return { changedAt: this.idChangesAt, kind: c.kind, oldId: c.oldId, newId: c.newId, reason: c.reason };
  }

  async list(view: PreviewView, opts: ListOptions): Promise<PreviewListResponse> {
    const pageSize = opts.pageSize ?? PREVIEW_PAGE_SIZE;
    const page = <T>(all: T[]) => ({ page: opts.page, pageSize, total: all.length, rows: all.slice((opts.page - 1) * pageSize, opts.page * pageSize) });
    const byRecords = (a: PersonOut, b: PersonOut) => b.recordCount - a.recordCount || (a.personId < b.personId ? -1 : 1);
    switch (view) {
      case "largest_people":
        return { view, ...page([...this.res.people].sort(byRecords).map((p) => this.personRow(p))) };
      case "overlap":
        return { view, ...page(this.res.people.filter((p) => p.sources.length > 1).sort(byRecords).map((p) => this.personRow(p))) };
      case "largest_households":
        return { view, ...page([...this.res.households].sort((a, b) => b.memberCount - a.memberCount || (a.householdId < b.householdId ? -1 : 1)).map((h) => this.householdRow(h))) };
      case "kept_apart":
        return {
          view,
          ...page(
            this.res.links
              .filter((l) => l.blocked && (!opts.reason || l.reason === opts.reason))
              .sort((a, b) => (shuffleKey(a) < shuffleKey(b) ? -1 : 1))
              .map((l) => this.linkRow(l)),
          ),
        };
      case "guarded":
        return { view, ...page([...this.res.guards].sort((a, b) => b.records - a.records || (a.kind + a.value < b.kind + b.value ? -1 : 1))) };
      case "id_changes":
        return { view, ...page(this.res.idChanges.map((c) => this.idChangeRow(c))) };
    }
  }

  async person(id: string): Promise<PreviewPersonDetail | null> {
    const p = this.res.people.find((x) => x.personId === id);
    if (!p) return null;
    const records = this.res.sourceRecords.filter((r) => r.personId === id);
    const keys = new Set(records.map(recordKey));
    return {
      person: { ...this.personRow(p), address: p.address, birthYear: p.birthYear, emailConsent: p.emailConsent },
      households: this.res.households.filter((h) => p.householdIds.includes(h.householdId)).map((h) => ({ householdId: h.householdId, label: h.label, memberCount: h.memberCount })),
      records: records.map((r) => this.sourceRecord(r)),
      links: this.res.links.filter((l) => keys.has(l.a) || keys.has(l.b)).map((l) => this.linkRow(l)),
      idChanges: this.res.idChanges.filter((c) => c.oldId === id || c.newId === id).map((c) => this.idChangeRow(c)),
    };
  }

  async household(id: string): Promise<PreviewHouseholdDetail | null> {
    const h = this.res.households.find((x) => x.householdId === id);
    if (!h) return null;
    const records = this.res.sourceRecords.filter((r) => r.householdIds.includes(id));
    const keys = new Set(records.map(recordKey));
    const people = new Map(this.res.people.map((p) => [p.personId, p]));
    return {
      household: { ...this.householdRow(h), address: h.address },
      members: this.res.members
        .filter((m) => m.householdId === id)
        .map((m) => {
          const p = people.get(m.personId)!;
          return { personId: m.personId, role: m.role, kind: p.kind, firstName: p.firstName, lastName: p.lastName, sources: p.sources, recordCount: p.recordCount };
        }),
      records: records.map((r) => this.sourceRecord(r)),
      links: this.res.links.filter((l) => l.rule.startsWith("household_") && (keys.has(l.a) || keys.has(l.b))).map((l) => this.linkRow(l)),
    };
  }
}

export class MemoryAdminStore implements AdminStore {
  readonly log: AccessLogEntry[] = [];
  tables = false;
  async ensureTables() {
    this.tables = true;
  }
  async logAccess(entry: AccessLogEntry) {
    this.log.push(entry);
  }
  async readAccessLog(action: string, limit: number) {
    return this.log.filter((e) => e.action === action).slice(-limit).reverse();
  }
  async countRemovals() {
    return 0;
  }
}
