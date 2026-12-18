import { useEffect, useMemo, useState } from "react";
import { Link, NavLink } from "react-router-dom";
import {
  ACCESS_LOG_ACTION_LABELS,
  ACCESS_LOG_LIMIT,
  CRM_SEARCH_KIND_LABELS,
  type CrmSearchKind,
  AID_RULE_KIND_LABELS,
  NOTE_MAX_LENGTH,
  REMOVAL_REASON_LABELS,
  REMOVAL_REASONS,
  SOURCE_LABELS,
  type AidRule,
  type CrmNote,
  type CrmRemoveResponse,
  type NoteTargetKind,
  type RemovalReason,
} from "@dash/shared";
import { timeAgo } from "../lib/format";
import {
  useAccessLog,
  canSeeSensitive,
  useAddNote,
  useAidSettings,
  useCrmNotes,
  useCustomersMe,
  useDeleteNote,
  useEditNote,
  useHouseholdAid,
  useRemovals,
  useRemovePerson,
  useSaveAidRules,
  useUndoRemoval,
} from "../lib/customers";
import { n, Page, plural, Problem, SimpleTable, sourcesText } from "./Customers";

/**
 * PR 8: notes and financial aid (sensitive level; admins have it), Remove
 * and its undo, and Settings → Financial aid (admins). Viewers never fetch
 * notes or aid: the API refuses them, and these sections don't ask.
 */

export const money = (v: number) => v.toLocaleString("en-US", { style: "currency", currency: "USD" });
const sourceLabel = (s: string) => SOURCE_LABELS[s] ?? s;

const NOTE_HELP = "Don't write medical or health details, custody arrangements, or card or bank details here.";

function NoteText({ text }: { text: string }) {
  return <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</div>;
}

function NoteEditor({ initial, busy, onSave, onCancel, label }: { initial: string; busy: boolean; onSave(body: string): void; onCancel?: () => void; label: string }) {
  const [text, setText] = useState(initial);
  const over = text.length > NOTE_MAX_LENGTH;
  return (
    <form
      className="save-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim() && !over) onSave(text);
      }}
    >
      <label className="field">
        <span className="field-label">{label}</span>
        <span className="hint">{NOTE_HELP}</span>
        <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} maxLength={NOTE_MAX_LENGTH + 200} />
      </label>
      <div className="dialog-actions">
        <button type="submit" className="button button-primary" disabled={busy || !text.trim() || over}>
          {busy ? "Saving…" : "Save"}
        </button>
        {onCancel && (
          <button type="button" className="button" onClick={onCancel}>
            Cancel
          </button>
        )}
        <span className={over ? "badge-none" : "hint"}>
          {n(text.length)} / {n(NOTE_MAX_LENGTH)}
        </span>
      </div>
    </form>
  );
}

function NoteItem({ note }: { note: CrmNote }) {
  const [editing, setEditing] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const edit = useEditNote();
  const del = useDeleteNote();
  return (
    <li className="card" style={{ listStyle: "none", marginBottom: 8 }}>
      {editing ? (
        <NoteEditor
          label="Edit note"
          initial={note.body}
          busy={edit.isPending}
          onCancel={() => setEditing(false)}
          onSave={(body) => edit.mutate({ noteId: note.noteId, body }, { onSuccess: () => setEditing(false) })}
        />
      ) : (
        <NoteText text={note.body} />
      )}
      <div className="hint" style={{ marginTop: 6 }}>
        {note.createdBy ?? "someone"}, {note.createdAt ? timeAgo(note.createdAt) : "–"}
        {note.editedAt && (
          <>
            {" · "}edited by {note.editedBy ?? "someone"}, {timeAgo(note.editedAt)}
          </>
        )}
        {!editing && (
          <>
            {" · "}
            <button type="button" className="button button-ghost" onClick={() => setEditing(true)}>
              Edit
            </button>
            <button
              type="button"
              className="button button-ghost"
              disabled={del.isPending}
              onClick={() => {
                if (window.confirm("Delete this note? It can't be undone here.")) del.mutate(note.noteId);
              }}
            >
              Delete
            </button>
            {note.versions.length > 0 && (
              <button type="button" className="button button-ghost" onClick={() => setShowVersions(!showVersions)}>
                {showVersions ? "Hide" : "Show"} earlier text ({n(note.versions.length)})
              </button>
            )}
          </>
        )}
      </div>
      {(edit.error || del.error) && <div className="badge-none">{(edit.error ?? del.error)!.message}</div>}
      {showVersions && (
        <ul style={{ paddingLeft: 16 }}>
          {note.versions.map((v, i) => (
            <li key={i} className="muted" style={{ marginTop: 6 }}>
              <NoteText text={v.body} />
              <span className="hint">
                {v.writtenBy ?? "someone"}, {v.writtenAt ? timeAgo(v.writtenAt) : "–"}; replaced {timeAgo(v.replacedAt)}. Kept 30 days after it was replaced.
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** Notes on a person or household: sensitive people and admins only. Opening them is written to the access log. */
export function NotesSection({ kind, id }: { kind: NoteTargetKind; id: string }) {
  const me = useCustomersMe();
  const allowed = canSeeSensitive(me.data?.level);
  const { data, error } = useCrmNotes(kind, id, allowed);
  const add = useAddNote(kind, id);
  const [key, setKey] = useState(0);
  if (!allowed) return null;
  return (
    <>
      <h2 className="section-title">Notes</h2>
      <Problem error={error} />
      {data && (
        <>
          {data.notes.length === 0 ? <p className="muted">No notes yet.</p> : <ul style={{ padding: 0 }}>{data.notes.map((x) => <NoteItem key={x.noteId} note={x} />)}</ul>}
          <div className="card">
            <NoteEditor key={key} label="Add a note" initial="" busy={add.isPending} onSave={(body) => add.mutate(body, { onSuccess: () => setKey(key + 1) })} />
            {add.error && <div className="badge-none">{add.error.message}</div>}
          </div>
          <p className="hint">
            Only people with the sensitive level (and admins) see notes. Opening, adding, editing and deleting are written to the access log (never the text). A note stays with its{" "}
            {kind} when records are matched again. Deleted notes are gone (BigQuery can restore them for 7 days).
          </p>
        </>
      )}
    </>
  );
}

/** Financial aid by season on a household: sensitive people and admins only; logged as aid_view. */
export function AidSection({ householdId }: { householdId: string }) {
  const me = useCustomersMe();
  const allowed = canSeeSensitive(me.data?.level);
  const { data, error } = useHouseholdAid(householdId, allowed);
  if (!allowed) return null;
  return (
    <>
      <h2 className="section-title">Financial aid</h2>
      <Problem error={error} />
      {data && (
        <>
          <SimpleTable head={["Season", "Aid", "Amount#", "Credit lines#"]} empty={data.rows.length === 0}>
            {data.rows.map((r) => (
              <tr key={r.season}>
                <td>{r.season}</td>
                <td>{r.aid ? "Yes" : "No"}</td>
                <td className="num">{money(r.amount)}</td>
                <td className="num">{n(r.lines)}</td>
              </tr>
            ))}
          </SimpleTable>
          <p className="hint">
            Campminder credits that count as aid (chosen on Settings → Financial aid), reversed ones left out, through the household's campers. Never an audience filter, never sent to the email tool.
            Opening this is written to the access log.
          </p>
        </>
      )}
    </>
  );
}

/** Remove (admins): a reason from the fixed list, then the checklist of sources where the person still is. */
export function RemoveSection({ personId, onRemoved }: { personId: string; onRemoved(r: CrmRemoveResponse): void }) {
  const me = useCustomersMe();
  const remove = useRemovePerson(personId);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<RemovalReason | "">("");
  if (me.data?.level !== "admin") return null;
  return (
    <>
      <h2 className="section-title">Remove</h2>
      {!open ? (
        <p>
          <button type="button" className="button" onClick={() => setOpen(true)}>
            Remove this person…
          </button>
        </p>
      ) : (
        <form
          className="card save-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (reason) remove.mutate(reason, { onSuccess: onRemoved });
          }}
        >
          <p style={{ margin: 0 }}>
            They disappear from search and these pages now, their notes are deleted, ingestion drops their records at its next run and the next build leaves them out. Their source records, and
            emails and phones no one else has, are kept only as keyed hashes. Undo is under Access → Removals.
          </p>
          <label className="field field-inline">
            <span className="field-label">Reason</span>
            <select value={reason} onChange={(e) => setReason(e.target.value as RemovalReason)} required>
              <option value="">Choose…</option>
              {REMOVAL_REASONS.map((r) => (
                <option key={r} value={r}>
                  {REMOVAL_REASON_LABELS[r]}
                </option>
              ))}
            </select>
          </label>
          <div className="dialog-actions">
            <button type="submit" className="button button-primary" disabled={!reason || remove.isPending}>
              {remove.isPending ? "Removing…" : "Remove"}
            </button>
            <button type="button" className="button" onClick={() => setOpen(false)}>
              Cancel
            </button>
            {remove.error && <span className="badge-none">{remove.error.message}</span>}
          </div>
        </form>
      )}
    </>
  );
}

/** What's left to do after a removal: the sources where the person still is. */
export function RemovedChecklist({ result }: { result: CrmRemoveResponse }) {
  return (
    <section className="card">
      <p style={{ marginTop: 0 }}>
        <strong>Removed.</strong> {plural(result.identifiers, "identifier")} stored as keyed hashes
        {result.skippedShared > 0 && <> ({plural(result.skippedShared, "email or phone", "emails or phones")} left out because someone else has them too)</>}
        {result.notesDeleted > 0 && <>; {plural(result.notesDeleted, "note")} deleted</>}.
      </p>
      <p>The database can't delete anything in the source systems. They're still in:</p>
      <ul>
        {result.sources.map((s) => (
          <li key={s}>{sourceLabel(s)}: delete or anonymize them there if they asked to be removed.</li>
        ))}
      </ul>
      <p style={{ marginBottom: 0 }}>
        <Link to="/crm/access/removals">Removals</Link> lists it, with Undo.
      </p>
    </section>
  );
}

// ---- Settings → Financial aid (admins) ----

export function CrmSettingsNav() {
  return (
    <div className="segmented">
      <NavLink to="/crm/settings/aid" className={({ isActive }) => (isActive ? "active" : "")}>
        Financial aid
      </NavLink>
      <NavLink to="/crm/settings/hubspot" className={({ isActive }) => (isActive ? "active" : "")}>
        HubSpot
      </NavLink>
    </div>
  );
}

const ruleKey = (r: AidRule) => `${r.kind}|${r.value}`;

export function AidSettingsPage() {
  const { data, error } = useAidSettings();
  const save = useSaveAidRules();
  const [ticked, setTicked] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (data) setTicked(new Set(data.rules.map(ruleKey)));
  }, [data]);
  const kinds = useMemo(() => (["category", "item"] as const).map((k) => ({ kind: k, rows: (data?.candidates ?? []).filter((c) => c.kind === k) })), [data]);
  // Rules ticked earlier whose category or item no longer appears stay listed, so they can be unticked.
  const stale = (data?.rules ?? []).filter((r) => !data?.candidates.some((c) => ruleKey(c) === ruleKey(r)));
  const toggle = (k: string) => {
    const next = new Set(ticked);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setTicked(next);
  };
  return (
    <Page title="Settings" note="Admins only.">
      <CrmSettingsNav />
      <Problem error={error} />
      {data && ticked && (
        <form
          className="save-form"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate([...ticked].map((k) => ({ kind: k.slice(0, k.indexOf("|")) as AidRule["kind"], value: k.slice(k.indexOf("|") + 1) })));
          }}
        >
          <p className="muted">
            Tick the credit categories and line items in Campminder's Financial report that count as financial aid. A credit counts if its category or its line item is ticked; reversed credits
            never count. Households get aid by season at the next hourly build. Aid is shown to sensitive people and admins only, and is never an audience filter.
            {data.builtAt ? ` Counted ${timeAgo(data.builtAt)}.` : " The build hasn't counted them yet."}
          </p>
          {kinds.map(({ kind, rows }) => (
            <div key={kind}>
              <h2 className="section-title">{kind === "category" ? "Financial categories" : "Line items"}</h2>
              <SimpleTable head={["Counts as aid", AID_RULE_KIND_LABELS[kind], "Credit lines#", "Total#"]} empty={rows.length === 0}>
                {rows.map((c) => (
                  <tr key={ruleKey(c)}>
                    <td>
                      <input type="checkbox" aria-label={`${c.value} counts as aid`} checked={ticked.has(ruleKey(c))} onChange={() => toggle(ruleKey(c))} />
                    </td>
                    <td>{c.value}</td>
                    <td className="num">{n(c.lines)}</td>
                    <td className="num">{money(c.total)}</td>
                  </tr>
                ))}
              </SimpleTable>
            </div>
          ))}
          {stale.length > 0 && (
            <>
              <h2 className="section-title">Ticked, but no longer in the report</h2>
              <SimpleTable head={["Counts as aid", "Kind", "Name"]}>
                {stale.map((r) => (
                  <tr key={ruleKey(r)}>
                    <td>
                      <input type="checkbox" aria-label={`${r.value} counts as aid`} checked={ticked.has(ruleKey(r))} onChange={() => toggle(ruleKey(r))} />
                    </td>
                    <td>{AID_RULE_KIND_LABELS[r.kind]}</td>
                    <td>{r.value}</td>
                  </tr>
                ))}
              </SimpleTable>
            </>
          )}
          <div className="dialog-actions">
            <button type="submit" className="button button-primary" disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </button>
            {save.isSuccess && !save.isPending && <span className="muted">Saved. Aid updates at the next hourly build.</span>}
            {save.error && <span className="badge-none">{save.error.message}</span>}
          </div>
        </form>
      )}
    </Page>
  );
}

// ---- Access → Removals (admins) ----

export function AccessNav() {
  return (
    <div className="segmented">
      <NavLink to="/crm/access" end className={({ isActive }) => (isActive ? "active" : "")}>
        Who has access
      </NavLink>
      <NavLink to="/crm/access/removals" className={({ isActive }) => (isActive ? "active" : "")}>
        Removals
      </NavLink>
      <NavLink to="/crm/access/log" className={({ isActive }) => (isActive ? "active" : "")}>
        Access log
      </NavLink>
    </div>
  );
}

export function RemovalsPage() {
  const { data, error } = useRemovals();
  const undo = useUndoRemoval();
  return (
    <Page title="Access" note="People removed from the customer database. Contact details aren't kept here, only keyed hashes.">
      <AccessNav />
      <Problem error={error} />
      {data && (
        <>
          <SimpleTable head={["When", "By", "Reason", "Still in", "Identifiers#", ""]} empty={data.removals.length === 0}>
            {data.removals.map((r) => (
              <tr key={r.removalId}>
                <td>{r.removedAt ? timeAgo(r.removedAt) : "–"}</td>
                <td>{r.removedBy ?? "–"}</td>
                <td>{r.reason ? (REMOVAL_REASON_LABELS[r.reason as RemovalReason] ?? r.reason) : "–"}</td>
                <td>{sourcesText(r.sources) || "–"}</td>
                <td className="num">{n(r.identifiers)}</td>
                <td>
                  <button
                    type="button"
                    className="button"
                    disabled={undo.isPending}
                    onClick={() => {
                      if (window.confirm("Undo this removal? The person comes back at the next ingest and build (within about two hours).")) undo.mutate(r.removalId);
                    }}
                  >
                    Undo
                  </button>
                </td>
              </tr>
            ))}
          </SimpleTable>
          {undo.isSuccess && <p className="muted">Undone. The person comes back at the next ingest and build.</p>}
          {undo.error && <div className="badge-none">{undo.error.message}</div>}
          <p className="hint">Undo deletes the removal's hashes; ingestion then reads the sources again in full. Opening this list and each undo are written to the access log.</p>
        </>
      )}
    </Page>
  );
}

// ---- Access → Access log (admins) ----

const fullTime = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/** What a row opened: a link for a person or household, a search's kind, or the id. */
function LogTarget({ action, targetId }: { action: string; targetId: string | null }) {
  if (!targetId) return <>–</>;
  if (action === "search") return <>by {CRM_SEARCH_KIND_LABELS[targetId as CrmSearchKind] ?? targetId}</>;
  if (/^p_[0-9a-f]+$/.test(targetId)) return <Link to={action === "person" ? `/crm/preview/person/${targetId}` : `/crm/person/${targetId}`}>a person</Link>;
  if (/^h_[0-9a-f]+$/.test(targetId)) return <Link to={action === "household" ? `/crm/preview/household/${targetId}` : `/crm/household/${targetId}`}>a household</Link>;
  return <span className="muted">{targetId}</span>;
}

export function AccessLogPage() {
  const [email, setEmail] = useState("");
  const [action, setAction] = useState("");
  const { data, error, isFetching } = useAccessLog(email, action);
  const people = useMemo(() => [...new Set((data?.rows ?? []).map((r) => r.email))].sort(), [data]);
  return (
    <Page title="Access" note="Who opened what in the CRM, newest first. Never contact details or what was typed in a search.">
      <AccessNav />
      <div className="card save-form access-log-filters">
        <label className="field">
          <span className="field-label">Person</span>
          <select value={email} onChange={(e) => setEmail(e.target.value)}>
            <option value="">Everyone</option>
            {[...new Set([...people, ...(email ? [email] : [])])].map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">What</span>
          <select value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="">Everything</option>
            {Object.entries(ACCESS_LOG_ACTION_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Problem error={error} />
      {data && (
        <div className={isFetching ? "search-pending" : undefined}>
          <SimpleTable head={["When", "Who", "What", "Opened", "Rows#"]} empty={data.rows.length === 0}>
            {data.rows.map((r, i) => (
              <tr key={`${r.at}|${i}`}>
                <td title={fullTime.format(new Date(r.at))}>{timeAgo(r.at)}</td>
                <td>{r.email}</td>
                <td>{ACCESS_LOG_ACTION_LABELS[r.action] ?? r.action.replace(/_/g, " ")}</td>
                <td>
                  <LogTarget action={r.action} targetId={r.targetId} />
                </td>
                <td className="num">{n(r.rowCount)}</td>
              </tr>
            ))}
          </SimpleTable>
          <p className="hint">
            The latest {n(ACCESS_LOG_LIMIT)} entries{email || action ? " that match" : ""}. Rows: people a search found, members of a household, lines of Money, notes listed… Kept a year. Opening this page is
            written to the log too.
          </p>
        </div>
      )}
    </Page>
  );
}
