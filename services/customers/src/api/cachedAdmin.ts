import type { AidRule, CrmHubspotSettings, CrmNote } from "@dash/shared";
import type { AccessLogEntry, AdminStore, NoteTarget, RemovalWrite } from "./store.js";

/** A note with the source records it follows. */
export type StoredNote = CrmNote & { records: string[] };

/**
 * PR 7e: notes and financial-aid rules kept in customers-api's memory, so the
 * Notes tab and Settings → Financial aid don't wait on BigQuery. Every write
 * goes to BigQuery first; then the notes or rules are read again, so memory
 * always matches the tables. customers-api runs one instance (max-instances
 * 1), so no other copy can miss a change. Everything else passes through.
 */
export class CachedAdminStore implements AdminStore {
  private notes: Promise<StoredNote[]> | null = null;
  private rules: Promise<AidRule[]> | null = null;
  constructor(private readonly inner: AdminStore & { allNotes(): Promise<StoredNote[]> }) {}

  get lastLogWrite() {
    return this.inner.lastLogWrite;
  }

  /** Reads notes and rules again (the warm-up call, and after each write). A failed read isn't kept. */
  async refresh() {
    const notes = this.inner.allNotes();
    const rules = this.inner.getAidRules();
    this.notes = notes;
    this.rules = rules;
    notes.catch(() => {
      if (this.notes === notes) this.notes = null;
    });
    rules.catch(() => {
      if (this.rules === rules) this.rules = null;
    });
    await Promise.all([notes, rules]);
  }
  private allNotes() {
    if (!this.notes) {
      const p = this.inner.allNotes();
      this.notes = p;
      p.catch(() => {
        if (this.notes === p) this.notes = null;
      });
    }
    return this.notes;
  }
  private async notesChanged() {
    this.notes = null;
    await this.allNotes();
  }

  ensureTables() {
    return this.inner.ensureTables();
  }
  logAccess(entry: AccessLogEntry) {
    return this.inner.logAccess(entry);
  }
  readAccessLog(action: string, limit: number) {
    return this.inner.readAccessLog(action, limit);
  }
  listAccessLog(filter: { email?: string; action?: string }, limit: number) {
    return this.inner.listAccessLog(filter, limit);
  }
  countRemovals() {
    return this.inner.countRemovals();
  }

  /** The same rule as the SQL: notes on this target, by its id or any record it follows; newest first. */
  async listNotes(t: NoteTarget): Promise<CrmNote[]> {
    const records = new Set(t.records);
    return (await this.allNotes())
      .filter((n) => n.targetKind === t.kind && (n.targetId === t.id || n.records.some((r) => records.has(r))))
      .sort((a, b) => ((a.createdAt ?? "") < (b.createdAt ?? "") ? 1 : -1))
      .slice(0, 500)
      .map(({ records: _r, ...n }) => n);
  }
  async addNote(t: NoteTarget, noteId: string, body: string, by: string) {
    await this.inner.addNote(t, noteId, body, by);
    await this.notesChanged();
  }
  async editNote(noteId: string, body: string, by: string) {
    const ok = await this.inner.editNote(noteId, body, by);
    await this.notesChanged();
    return ok;
  }
  async deleteNote(noteId: string) {
    const ok = await this.inner.deleteNote(noteId);
    await this.notesChanged();
    return ok;
  }
  async deleteNotesFor(t: NoteTarget) {
    const n = await this.inner.deleteNotesFor(t);
    await this.notesChanged();
    return n;
  }
  countSensitiveNotes() {
    return this.inner.countSensitiveNotes();
  }

  addRemoval(r: RemovalWrite) {
    return this.inner.addRemoval(r);
  }
  listRemovals() {
    return this.inner.listRemovals();
  }
  undoRemoval(removalId: string, by: string) {
    return this.inner.undoRemoval(removalId, by);
  }
  removedPersonIds() {
    return this.inner.removedPersonIds();
  }

  async getAidRules() {
    if (!this.rules) {
      const p = this.inner.getAidRules();
      this.rules = p;
      p.catch(() => {
        if (this.rules === p) this.rules = null;
      });
    }
    return [...(await this.rules)];
  }
  async setAidRules(rules: AidRule[], by: string) {
    await this.inner.setAidRules(rules, by);
    this.rules = null;
    await this.getAidRules();
  }

  // Settings → HubSpot (PR 10): rarely opened, read from BigQuery each time.
  getHubspotSettings() {
    return this.inner.getHubspotSettings();
  }
  setHubspotSettings(settings: CrmHubspotSettings, by: string) {
    return this.inner.setHubspotSettings(settings, by);
  }
  getHubspotSwitch() {
    return this.inner.getHubspotSwitch();
  }
  setHubspotSwitch(on: boolean, by: string) {
    return this.inner.setHubspotSwitch(on, by);
  }
}
