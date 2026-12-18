import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Firestore } from "firebase-admin/firestore";
import { cleanSchool, cleanSeasonSettings, EMPTY_SCHOOL_SETTINGS, readSchoolSettings, resolveSchoolSpellings, type OfficialSchool } from "@dash/shared";

/**
 * The dashboard settings the person and household pages use (PR 7b), read
 * from Firestore (customers-api can read it): Settings → Schools, to name a
 * camper's school as the dashboard's reports do, and Settings → Seasons'
 * Campminder start dates, for the camp week grid.
 */
export interface PageSettingsStore {
  /** Firestore config/schools `settings` (null when never saved). */
  schools(): Promise<unknown>;
  /** Settings → Seasons: Campminder season start dates by season. */
  campminderStarts(): Promise<Record<string, string>>;
}

export class FirestorePageSettings implements PageSettingsStore {
  private cache = new Map<string, { at: number; value: unknown }>();
  constructor(private readonly db: Firestore) {}
  private async read(doc: string) {
    const c = this.cache.get(doc);
    if (c && Date.now() - c.at < 60_000) return c.value;
    const value: unknown = (await this.db.collection("config").doc(doc).get()).data()?.settings ?? null;
    this.cache.set(doc, { at: Date.now(), value });
    return value;
  }
  async schools() {
    return this.read("schools");
  }
  async campminderStarts() {
    const s = await this.read("seasons");
    return s ? cleanSeasonSettings(s).campminderStarts : {};
  }
}

export class MemoryPageSettings implements PageSettingsStore {
  constructor(
    public schoolSettings: unknown = null,
    public starts: Record<string, string> = {},
  ) {}
  async schools() {
    return this.schoolSettings;
  }
  async campminderStarts() {
    return this.starts;
  }
}

/**
 * The official school directory the dashboard ships (services/api/data), copied
 * into this service's image as data/official-schools.json. Empty when missing:
 * schools are then matched among the spellings themselves, as on the dashboard.
 */
export function loadOfficialSchools(): OfficialSchool[] {
  for (const rel of ["../../data/official-schools.json", "../../../api/data/official-schools.json"]) {
    try {
      const rows = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as OfficialSchool[];
      if (Array.isArray(rows)) return rows;
    } catch {
      // try the next place
    }
  }
  return [];
}

/** The spellings change once an hour (the build), so they're read again after this long. */
export const SPELLINGS_TTL_MS = 10 * 60_000;

/**
 * Names a school as entered the way Settings → Schools does for the
 * dashboard's reports: an admin's decision, else the matcher's, else (still
 * waiting for review) the review item's name. Resolving takes a moment, so it's
 * redone only when the spellings or the settings change; the spellings
 * themselves are kept for SPELLINGS_TTL_MS (a query on every page was slow).
 */
export class SchoolNames {
  private cached: { key: string; map: Map<string, { name: string } | null> } | null = null;
  private rows: { at: number; value: Promise<Array<{ entered: string; campers: number }>> } | null = null;
  constructor(
    private readonly settings: PageSettingsStore,
    private readonly official: OfficialSchool[],
    private readonly spellings: () => Promise<Array<{ entered: string; campers: number }>>,
    private readonly now: () => number = Date.now,
  ) {}

  private spellingRows() {
    if (!this.rows || this.now() - this.rows.at >= SPELLINGS_TTL_MS) {
      const value = this.spellings();
      const entry = { at: this.now(), value };
      this.rows = entry;
      // A failed read isn't kept.
      value.catch(() => {
        if (this.rows === entry) this.rows = null;
      });
    }
    return this.rows.value;
  }

  async namer(): Promise<(entered: string | null) => string | null> {
    const [stored, rows] = await Promise.all([this.settings.schools(), this.spellingRows()]);
    const settings = readSchoolSettings(stored, this.official) ?? EMPTY_SCHOOL_SETTINGS;
    const kept = rows.filter((r) => cleanSchool(r.entered) !== null);
    const key = createHash("sha1").update(JSON.stringify(kept)).update(JSON.stringify(settings)).digest("hex");
    if (this.cached?.key !== key) this.cached = { key, map: resolveSchoolSpellings(kept, this.official, settings).bySpelling };
    const map = this.cached.map;
    return (entered) => {
      if (!entered) return null;
      if (map.has(entered)) return map.get(entered)?.name ?? null;
      return cleanSchool(entered);
    };
  }
}
