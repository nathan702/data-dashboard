import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, Navigate, useParams, useSearchParams } from "react-router-dom";
import {
  isPreviewView,
  KEPT_APART_REASON_LABELS,
  MATCH_RULE_LABELS,
  PERSON_KIND_LABELS,
  PREVIEW_VIEW_INFO,
  PREVIEW_VIEWS,
  SOURCE_LABELS,
  type PreviewAddress,
  type PreviewGuardRow,
  type PreviewHouseholdRow,
  type PreviewIdChangeRow,
  type PreviewLinkRow,
  type PreviewLinkSide,
  type PreviewPersonRow,
  type PreviewSourceRecord,
  type PreviewStat,
} from "@dash/shared";
import { timeAgo } from "../lib/format";
import { AccessNav } from "./CrmSensitive";
import { useCustomerAccess, useCustomersMe, usePreviewHousehold, usePreviewList, usePreviewPerson, usePreviewSummary, useSaveCustomerAccess } from "../lib/customers";

/**
 * The CRM's admin pages (customer database, docs/CUSTOMER_DATABASE.md): the
 * Match preview and the access list; search and the viewers' person and
 * household pages are in Crm.tsx. The customers-api checks the access list
 * on every request; these pages only follow what it says.
 */
export const n = (v: number | null | undefined) => (v ?? 0).toLocaleString("en-US");
export const nameOf = (first: string | null, last: string | null) => [first, last].filter(Boolean).join(" ") || "(no name)";
const sourceLabel = (s: string) => SOURCE_LABELS[s] ?? s;
export const kindLabel = (k: string) => PERSON_KIND_LABELS[k] ?? k;
export const sourcesText = (xs: string[]) => xs.map(sourceLabel).join(", ");
export const addressText = (a: PreviewAddress | null) => (a ? [[a.line1, a.line2].filter(Boolean).join(" "), a.city, [a.state, a.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") : "–");
/** street|unit|zip as matching saw it, readable. */
const addressKeyText = (k: string | null) => (k ? k.split("|").filter(Boolean).join(", ") : "–");
export const plural = (count: number, one: string, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;

function stats(list: PreviewStat[]) {
  const get = (metric: string, dimension: string) => list.find((s) => s.metric === metric && s.dimension === dimension)?.value ?? 0;
  const dims = (metric: string) => list.filter((s) => s.metric === metric);
  return { get, dims };
}

export function Page({ title, note, back, children }: { title: string; note?: ReactNode; back?: ReactNode; children: ReactNode }) {
  return (
    <div className="page">
      <header className="page-header">
        <div>
          {back && <div className="hint">{back}</div>}
          <h1>{title}</h1>
        </div>
        {note && <p className="freshness-note">{note}</p>}
      </header>
      {children}
    </div>
  );
}

/** Admins only (Match preview, Access); others on the list are sent to Search. */
export function AdminOnlyCrm({ children }: { children: ReactNode }) {
  const me = useCustomersMe();
  if (!me.data) return null;
  if (me.data.level !== "admin") return <Navigate to="/crm" replace />;
  return <>{children}</>;
}

export function Problem({ error }: { error: Error | null }) {
  return error ? <div className="error-banner">Couldn't load this: {error.message}</div> : null;
}

/** A column heading; "#" at the end marks a number column (right-aligned). */
export function SimpleTable({ head, children, empty }: { head: string[]; children: ReactNode; empty?: boolean }) {
  return (
    <div className="table-card">
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {head.map((h, i) => (
                <th key={i} className={h.endsWith("#") ? "num" : undefined}>
                  <span className="th-static">{h.replace(/#$/, "")}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {empty ? (
              <tr>
                <td colSpan={head.length} className="empty">
                  Nothing here.
                </td>
              </tr>
            ) : (
              children
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PersonLink({ id, children }: { id: string | null; children: ReactNode }) {
  return id ? <Link to={`/crm/preview/person/${id}`}>{children}</Link> : <>{children}</>;
}

// ---- Summary ----

export function CustomersHome() {
  const { data, error } = usePreviewSummary();
  const s = stats(data?.stats ?? []);
  const sources = s.dims("records").map((r) => r.dimension);
  const overlaps = s.dims("overlap_people").filter((r) => r.value > 0);
  const personRules = ["email", "phone_name", "address_name", "child_camper"];
  const householdRules = ["household_parent", "household_address", "household_phone", "household_email"];
  const reasons = s.dims("blocked_reasons");
  return (
    <Page title="Match preview" note={data?.builtAt ? `Built ${timeAgo(data.builtAt)}. The build runs every hour at :25 when something changed.` : undefined}>
      <Problem error={error} />
      {data && !data.builtAt && <p className="muted">No build yet.</p>}
      {data?.builtAt && (
        <>
          <section className="card">
            <p style={{ marginTop: 0 }}>
              {n(s.get("total", "records"))} source records ({sources.map((src) => `${sourceLabel(src)} ${n(s.get("records", src))}`).join(", ")}) make{" "}
              <strong>{plural(s.get("total", "people"), "person", "people")}</strong> in <strong>{plural(s.get("total", "households"), "household")}</strong>.
            </p>
            <p>
              {plural(s.get("total", "people_in_more_than_one_source"), "person is", "people are")} in more than one source
              {overlaps.length > 0 && <> ({overlaps.map((o) => `${o.dimension.split("+").map(sourceLabel).join(" and ")}: ${n(o.value)}`).join("; ")})</>}.
            </p>
            <p>
              The largest person is made from {plural(s.get("largest_person_records", "1"), "record")}; the largest household has {plural(s.get("largest_household_members", "1"), "member")}.
            </p>
            <p style={{ marginBottom: 0 }}>
              Left out of matching because more than 3 last names share them: {plural(s.get("guarded", "address"), "address", "addresses")},{" "}
              {plural(s.get("guarded", "phone"), "phone")} and {plural(s.get("guarded", "email"), "email")}.
              {(s.get("id_changes", "person") > 0 || s.get("id_changes", "household") > 0) && (
                <> This build changed the ids of {plural(s.get("id_changes", "person"), "person", "people")} and {plural(s.get("id_changes", "household"), "household")}.</>
              )}
            </p>
          </section>

          <section className="card">
            <p style={{ margin: 0 }}>
              {sources.includes("hubspot") ? "HubSpot is in this build." : "HubSpot isn't in this build yet."}{" "}
              <Link to="/crm/preview/hubspot">See what HubSpot changes, and turn it on or off →</Link>
            </p>
          </section>

          <h2 className="section-title">How records were joined</h2>
          <SimpleTable head={["Rule", "Joined#", "Kept apart#"]}>
            {[...personRules, ...householdRules].map((rule) => (
              <tr key={rule}>
                <td>{MATCH_RULE_LABELS[rule]}</td>
                <td className="num">{n(s.get(personRules.includes(rule) ? "person_links" : "household_links", rule))}</td>
                <td className="num">{n(s.get("blocked_links", rule))}</td>
              </tr>
            ))}
          </SimpleTable>
          {reasons.some((r) => r.value > 0) && (
            <SimpleTable head={["Why links were kept apart", "Links#"]}>
              {reasons.map((r) => (
                <tr key={r.dimension}>
                  <td>
                    <Link to={`/crm/preview/kept_apart?reason=${r.dimension}`}>{KEPT_APART_REASON_LABELS[r.dimension] ?? r.dimension}</Link>
                  </td>
                  <td className="num">{n(r.value)}</td>
                </tr>
              ))}
            </SimpleTable>
          )}

          <h2 className="section-title">Check</h2>
          <SimpleTable head={["List", "What it shows"]}>
            {PREVIEW_VIEWS.map((v) => (
              <tr key={v}>
                <td>
                  <Link to={`/crm/preview/${v}`}>{PREVIEW_VIEW_INFO[v].label}</Link>
                </td>
                <td className="wrap">{PREVIEW_VIEW_INFO[v].description}</td>
              </tr>
            ))}
          </SimpleTable>
          <p className="hint">Every list and page you open here is written to the access log (who, when, which list or id, how many rows).</p>
        </>
      )}
    </Page>
  );
}

// ---- Lists ----

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage(p: number): void }) {
  const last = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  return (
    <div className="dialog-actions">
      <span className="muted">
        {n(from)}–{n(Math.min(page * pageSize, total))} of {n(total)}
      </span>
      <span className="spacer" />
      <button type="button" className="button" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <button type="button" className="button" disabled={page >= last} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </div>
  );
}

function PeopleRows({ rows }: { rows: PreviewPersonRow[] }) {
  return (
    <SimpleTable head={["Name", "Kind", "Sources", "Records#", "Emails#", "Phones#", "Households#"]} empty={rows.length === 0}>
      {rows.map((r) => (
        <tr key={r.personId}>
          <td>
            <PersonLink id={r.personId}>{nameOf(r.firstName, r.lastName)}</PersonLink>
          </td>
          <td>{kindLabel(r.kind)}</td>
          <td>{sourcesText(r.sources)}</td>
          <td className="num">{n(r.recordCount)}</td>
          <td className="num">{n(r.emails.length)}</td>
          <td className="num">{n(r.phones.length)}</td>
          <td className="num">{n(r.householdCount)}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

function HouseholdRows({ rows }: { rows: PreviewHouseholdRow[] }) {
  return (
    <SimpleTable head={["Household", "Place", "Members#", "Campers#", "Parents#", "Campminder households#"]} empty={rows.length === 0}>
      {rows.map((r) => (
        <tr key={r.householdId}>
          <td>
            <Link to={`/crm/preview/household/${r.householdId}`}>{r.label}</Link>
          </td>
          <td>{[r.city, r.state, r.zip].filter(Boolean).join(", ") || "–"}</td>
          <td className="num">{n(r.memberCount)}</td>
          <td className="num">{n(r.camperCount)}</td>
          <td className="num">{n(r.guardianCount)}</td>
          <td className="num">{n(r.campminderHouseholdIds.length)}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

const Side = ({ s }: { s: PreviewLinkSide }) => (
  <>
    <PersonLink id={s.personId}>{nameOf(s.firstName, s.lastName)}</PersonLink> <span className="muted">({sourceLabel(s.source)})</span>
  </>
);

export function LinkRows({ rows, showResult }: { rows: PreviewLinkRow[]; showResult?: boolean }) {
  return (
    <SimpleTable head={["Record", "Other record", "Rule", showResult ? "Result" : "Why kept apart"]} empty={rows.length === 0}>
      {rows.map((r, i) => (
        <tr key={`${r.a.record}|${r.b.record}|${r.rule}|${i}`}>
          <td>
            <Side s={r.a} />
          </td>
          <td>
            <Side s={r.b} />
          </td>
          <td>{MATCH_RULE_LABELS[r.rule] ?? r.rule}</td>
          <td>{r.blocked ? `${showResult ? "Kept apart: " : ""}${KEPT_APART_REASON_LABELS[r.reason ?? ""] ?? r.reason ?? "–"}` : "Joined"}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

function GuardRows({ rows }: { rows: PreviewGuardRow[] }) {
  const kind: Record<string, string> = { email: "Email", phone: "Phone", address: "Address" };
  return (
    <SimpleTable head={["Kind", "Value", "Last names#", "Records#"]} empty={rows.length === 0}>
      {rows.map((r) => (
        <tr key={`${r.kind}|${r.value}`}>
          <td>{kind[r.kind] ?? r.kind}</td>
          <td>{r.kind === "address" ? addressKeyText(r.value) : r.value}</td>
          <td className="num">{n(r.lastNames)}</td>
          <td className="num">{n(r.records)}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

function IdChangeRows({ rows }: { rows: PreviewIdChangeRow[] }) {
  return (
    <SimpleTable head={["When", "Kind", "Old id", "New id", "What happened"]} empty={rows.length === 0}>
      {rows.map((r, i) => (
        <tr key={`${r.oldId}|${r.newId}|${i}`}>
          <td>{r.changedAt ? timeAgo(r.changedAt) : "–"}</td>
          <td>{r.kind === "person" ? "Person" : "Household"}</td>
          <td>{r.oldId}</td>
          <td>{r.kind === "person" ? <PersonLink id={r.newId}>{r.newId}</PersonLink> : <Link to={`/crm/preview/household/${r.newId}`}>{r.newId}</Link>}</td>
          <td>{r.reason === "merged" ? "Joined into the new id" : "Split off from the old id"}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

export function PreviewListPage() {
  const { view = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get("page")) || 1);
  const reason = params.get("reason") ?? "";
  const valid = isPreviewView(view);
  const { data, error, isFetching } = usePreviewList(valid ? view : "largest_people", page, reason);
  if (!valid) return <Navigate to="/crm/preview" replace />;
  const set = (next: { page?: number; reason?: string }) => {
    const p = new URLSearchParams();
    const r = next.reason ?? reason;
    if (r) p.set("reason", r);
    if ((next.page ?? 1) > 1) p.set("page", String(next.page));
    setParams(p);
  };
  return (
    <Page title={PREVIEW_VIEW_INFO[view].label} back={<Link to="/crm/preview">← Match preview</Link>} note={PREVIEW_VIEW_INFO[view].description}>
      <div className="segmented">
        {PREVIEW_VIEWS.map((v) => (
          <NavLink key={v} to={`/crm/preview/${v}`} className={({ isActive }) => (isActive ? "active" : "")}>
            {PREVIEW_VIEW_INFO[v].label}
          </NavLink>
        ))}
      </div>
      {view === "kept_apart" && (
        <label className="field field-inline">
          <span className="field-label">Why</span>
          <select value={reason} onChange={(e) => set({ reason: e.target.value, page: 1 })}>
            <option value="">Any reason (a mixed sample)</option>
            {Object.entries(KEPT_APART_REASON_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      <Problem error={error} />
      {data && data.view === view && (
        <div className={isFetching ? "refetching" : undefined}>
          {(data.view === "largest_people" || data.view === "overlap") && <PeopleRows rows={data.rows} />}
          {data.view === "largest_households" && <HouseholdRows rows={data.rows} />}
          {data.view === "kept_apart" && <LinkRows rows={data.rows} />}
          {data.view === "guarded" && <GuardRows rows={data.rows} />}
          {data.view === "id_changes" && <IdChangeRows rows={data.rows} />}
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => set({ page: p })} />
        </div>
      )}
    </Page>
  );
}

// ---- Person and household ----

export function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <div className="table-card">
      <table className="facts">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td className="wrap">{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function RecordRows({ rows, current }: { rows: PreviewSourceRecord[]; current?: string }) {
  return (
    <SimpleTable head={["Source", "Source id", "Kind", "First name", "Last name", "Emails", "Phones", "Address (as matched)", "Left out#", ...(current ? [] : ["Person"])]} empty={rows.length === 0}>
      {rows.map((r) => (
        <tr key={r.record}>
          <td>{sourceLabel(r.source)}</td>
          <td>{r.sourceId}</td>
          <td>{kindLabel(r.kind)}</td>
          <td>{r.firstName ?? "–"}</td>
          <td>{r.lastName ?? "–"}</td>
          <td>{r.emails.join(", ") || "–"}</td>
          <td>{r.phones.join(", ") || "–"}</td>
          <td>{addressKeyText(r.addressKey)}</td>
          <td className="num">{r.guarded || ""}</td>
          {!current && (
            <td>
              <PersonLink id={r.personId}>{r.personId}</PersonLink>
            </td>
          )}
        </tr>
      ))}
    </SimpleTable>
  );
}

export const consentText = (c: boolean | null) => (c === true ? "Opted in (a source says so)" : c === false ? "Unsubscribed (a source says so)" : "Not known");

export function PersonPage() {
  const { id } = useParams();
  const { data, error } = usePreviewPerson(id);
  const p = data?.person;
  return (
    <Page
      title={p ? nameOf(p.firstName, p.lastName) : "Person"}
      back={<Link to="/crm/preview/largest_people">← Largest people</Link>}
      note={p ? <>{p.personId} · match details from the latest build · <Link to={`/crm/person/${p.personId}`}>Person page</Link></> : undefined}
    >
      <Problem error={error} />
      {data && p && (
        <>
          <Facts
            rows={[
              ["Kind", kindLabel(p.kind)],
              ["Sources", `${sourcesText(p.sources)} (${plural(p.recordCount, "record")})`],
              ["Emails", p.emails.join(", ") || "–"],
              ["Phones", p.phones.join(", ") || "–"],
              ["Address", addressText(p.address)],
              ...(p.birthYear ? ([["Birth year", String(p.birthYear)]] as Array<[string, ReactNode]>) : []),
              ["Email", consentText(p.emailConsent)],
              [
                "Households",
                data.households.length
                  ? data.households.map((h, i) => (
                      <span key={h.householdId}>
                        {i > 0 && ", "}
                        <Link to={`/crm/preview/household/${h.householdId}`}>{h.label}</Link> ({plural(h.memberCount, "member")})
                      </span>
                    ))
                  : "–",
              ],
            ]}
          />
          <h2 className="section-title">Source records</h2>
          <RecordRows rows={data.records} current={p.personId} />
          <h2 className="section-title">Links</h2>
          <p className="hint">Links made and refused between this person's records and any other record.</p>
          <LinkRows rows={data.links} showResult />
          {data.idChanges.length > 0 && (
            <>
              <h2 className="section-title">Id changes</h2>
              <IdChangeRows rows={data.idChanges} />
            </>
          )}
        </>
      )}
    </Page>
  );
}

export function HouseholdPage() {
  const { id } = useParams();
  const { data, error } = usePreviewHousehold(id);
  const h = data?.household;
  const roles: Record<string, string> = { camper: "Camper", guardian: "Parent / guardian", other: "Other" };
  return (
    <Page
      title={h?.label ?? "Household"}
      back={<Link to="/crm/preview/largest_households">← Largest households</Link>}
      note={h ? <>{h.householdId} · match details from the latest build · <Link to={`/crm/household/${h.householdId}`}>Household page</Link></> : undefined}
    >
      <Problem error={error} />
      {data && h && (
        <>
          <Facts
            rows={[
              ["Address", addressText(h.address)],
              ["Members", `${n(h.memberCount)} (${plural(h.camperCount, "camper")}, ${plural(h.guardianCount, "parent")})`],
              ["Campminder households", h.campminderHouseholdIds.join(", ") || "–"],
            ]}
          />
          <h2 className="section-title">Members</h2>
          <SimpleTable head={["Name", "Role", "Kind", "Sources", "Records#"]} empty={data.members.length === 0}>
            {data.members.map((m) => (
              <tr key={m.personId}>
                <td>
                  <PersonLink id={m.personId}>{nameOf(m.firstName, m.lastName)}</PersonLink>
                </td>
                <td>{roles[m.role] ?? m.role}</td>
                <td>{kindLabel(m.kind)}</td>
                <td>{sourcesText(m.sources)}</td>
                <td className="num">{n(m.recordCount)}</td>
              </tr>
            ))}
          </SimpleTable>
          <h2 className="section-title">Source records</h2>
          <RecordRows rows={data.records} />
          <h2 className="section-title">Household links</h2>
          <LinkRows rows={data.links} showResult />
        </>
      )}
    </Page>
  );
}

// ---- Access ----

const LEVELS = [
  { key: "admins", label: "Admins", help: "Everything, including this list and the match preview." },
  { key: "sensitive", label: "Sensitive", help: "Viewers who can also see notes and financial aid. Admins have this level; for now only admins get it (decided), so leave this list empty." },
  { key: "viewers", label: "Viewers", help: "Search, and the person and household pages." },
] as const;

export function AccessPage() {
  const { data, error } = useCustomerAccess();
  const save = useSaveCustomerAccess();
  const [draft, setDraft] = useState<Record<(typeof LEVELS)[number]["key"], string> | null>(null);
  useEffect(() => {
    if (data) setDraft({ admins: data.admins.join("\n"), sensitive: data.sensitive.join("\n"), viewers: data.viewers.join("\n") });
  }, [data]);
  const lines = (s: string) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  return (
    <Page title="Access" note="Who can open the CRM. Unlike the dashboard, someone on no list can't open anything here.">
      <AccessNav />
      <Problem error={error} />
      {draft && data && (
        <form
          className="card save-form"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ admins: lines(draft.admins), sensitive: lines(draft.sensitive), viewers: lines(draft.viewers) });
          }}
        >
          {LEVELS.map((l) => (
            <label key={l.key} className="field">
              <span className="field-label">{l.label}</span>
              <span className="hint">{l.help} One email per line.</span>
              <textarea rows={Math.max(3, lines(draft[l.key]).length + 1)} value={draft[l.key]} onChange={(e) => setDraft({ ...draft, [l.key]: e.target.value })} spellCheck={false} />
            </label>
          ))}
          <p className="hint" style={{ margin: 0 }}>
            Only {data.allowedDomains.map((d) => `@${d}`).join(", ")} accounts. A change reaches everyone within half a minute. Saving is written to the access log.
          </p>
          <div className="dialog-actions">
            <button type="submit" className="button button-primary" disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </button>
            {save.isSuccess && !save.isPending && <span className="muted">Saved.</span>}
            {save.error && <span className="badge-none">{save.error.message}</span>}
          </div>
        </form>
      )}
    </Page>
  );
}
