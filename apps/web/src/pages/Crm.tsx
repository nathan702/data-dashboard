import { useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { CRM_SEARCH_KIND_LABELS, CRM_SEARCH_LIMIT, businessLineLabel, isBusinessLineOrUnassigned, type CrmActivityRow, type CrmHouseholdRef } from "@dash/shared";
import { useCrmHousehold, useCrmPerson, useCrmSearch, useCustomersMe } from "../lib/customers";
import type { CrmRemoveResponse } from "@dash/shared";
import { addressText, consentText, Facts, kindLabel, n, nameOf, Page, plural, Problem, SimpleTable, sourcesText } from "./Customers";
import { AidSection, NotesSection, RemovedChecklist, RemoveSection } from "./CrmSensitive";

/**
 * The CRM's pages for everyone on the customer access list (PR 7): Search,
 * and the person and household pages. Plain on purpose: no exports or copy
 * buttons. Every search and page is written to the access log by the API.
 */

/**
 * The last search, kept in memory only (never the address bar, history or
 * storage), so "Back" from a person returns to the results.
 */
let lastSearch = "";

const ROLE_LABELS: Record<string, string> = { camper: "Camper", guardian: "Parent / guardian", other: "Other" };
const roleLabel = (r: string) => ROLE_LABELS[r] ?? r;
const lineLabel = (l: string) => (isBusinessLineOrUnassigned(l) ? businessLineLabel(l) : l);

function HouseholdLinks({ refs }: { refs: CrmHouseholdRef[] }) {
  if (refs.length === 0) return <>–</>;
  return (
    <>
      {refs.map((h, i) => (
        <span key={h.householdId}>
          {i > 0 && ", "}
          <Link to={`/crm/household/${h.householdId}`}>{h.label}</Link>
        </span>
      ))}
    </>
  );
}

export function SearchPage() {
  const [text, setText] = useState(lastSearch);
  const [q, setQ] = useState(lastSearch);
  const { data, error, isFetching } = useCrmSearch(q);
  const submit = () => {
    const t = text.trim();
    lastSearch = t;
    setQ(t);
  };
  return (
    <Page title="Search" note="One box: a name, email, phone number, ZIP or street address.">
      <form
        className="card save-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="field">
          <span className="field-label">Find a person or household</span>
          <input
            type="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Jane Smith · jane@example.com · 301-555-0100 · 20837 · 12 Main St"
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            autoFocus
          />
        </label>
        <div className="dialog-actions">
          <button type="submit" className="button button-primary" disabled={text.trim().length < 2 || isFetching}>
            {isFetching ? "Searching…" : "Search"}
          </button>
          <span className="hint">Every search is written to the access log (what kind of search and how many people it found, not what you typed).</span>
        </div>
      </form>
      <Problem error={error} />
      {data && q && (
        <>
          <p className="muted">
            Searched by {CRM_SEARCH_KIND_LABELS[data.kind]}: {plural(data.total, "person", "people")}
            {data.total > data.people.length && <> (the first {n(CRM_SEARCH_LIMIT)} shown; add more to narrow it)</>}.
          </p>
          <SimpleTable head={["Name", "Kind", "Place", "Households", "Sources"]} empty={data.people.length === 0}>
            {data.people.map((p) => (
              <tr key={p.personId}>
                <td>
                  <Link to={`/crm/person/${p.personId}`}>{nameOf(p.firstName, p.lastName)}</Link>
                  {p.birthYear ? <span className="muted"> (born {p.birthYear})</span> : null}
                </td>
                <td>{kindLabel(p.kind)}</td>
                <td>{[p.city, [p.state, p.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") || "–"}</td>
                <td>
                  <HouseholdLinks refs={p.households} />
                </td>
                <td>{sourcesText(p.sources)}</td>
              </tr>
            ))}
          </SimpleTable>
        </>
      )}
    </Page>
  );
}

function ActivityTable({ rows, household }: { rows: CrmActivityRow[]; household?: boolean }) {
  const total = (k: "campSessions" | "bookings" | "guests") => rows.reduce((a, r) => a + r[k], 0);
  return (
    <>
      <SimpleTable head={["Season", "Business line", ...(household ? ["Campers#"] : []), "Camp sessions#", "Bookings#", "Guests#"]} empty={rows.length === 0}>
        {rows.map((r) => (
          <tr key={`${r.season}|${r.businessLine}`}>
            <td>{r.season}</td>
            <td>{lineLabel(r.businessLine)}</td>
            {household && <td className="num">{r.campers ? n(r.campers) : ""}</td>}
            <td className="num">{r.campSessions ? n(r.campSessions) : ""}</td>
            <td className="num">{r.bookings ? n(r.bookings) : ""}</td>
            <td className="num">{r.guests ? n(r.guests) : ""}</td>
          </tr>
        ))}
      </SimpleTable>
      <p className="hint">
        {rows.length > 0 && (
          <>
            In all:{" "}
            {[total("campSessions") ? plural(total("campSessions"), "camp session") : "", total("bookings") ? `${plural(total("bookings"), "booking")} with ${plural(total("guests"), "guest")}` : ""]
              .filter(Boolean)
              .join(", ")}
            .{" "}
          </>
        )}
        Camp sessions are enrolled Campminder sessions by Campminder season; FareHarbor bookings (not counting cancelled ones) by the year of the visit. Updated every hour.
      </p>
    </>
  );
}

function BackToSearch() {
  return <Link to="/crm">← Search</Link>;
}

/** Admins also get a link to how the records were matched. */
function MatchDetails({ to }: { to: string }): ReactNode {
  const me = useCustomersMe();
  return me.data?.level === "admin" ? (
    <>
      {" · "}
      <Link to={to}>Match details</Link>
    </>
  ) : null;
}

export function CrmPersonPage() {
  const { id } = useParams();
  const [removed, setRemoved] = useState<CrmRemoveResponse | null>(null);
  const { data, error } = useCrmPerson(removed ? undefined : id);
  const p = data?.person;
  const camper = p?.kind === "camper";
  if (removed) {
    return (
      <Page title="Removed" back={<BackToSearch />}>
        <RemovedChecklist result={removed} />
      </Page>
    );
  }
  return (
    <Page
      title={p ? nameOf(p.firstName, p.lastName) : "Person"}
      back={<BackToSearch />}
      note={p ? <>{kindLabel(p.kind)}<MatchDetails to={`/crm/preview/person/${p.personId}`} /></> : undefined}
    >
      <Problem error={error} />
      {data && p && (
        <>
          <Facts
            rows={[
              ["Kind", kindLabel(p.kind)],
              ...(camper
                ? ([["Birth year", p.birthYear ? String(p.birthYear) : "–"]] as Array<[string, ReactNode]>)
                : ([
                    ["Emails", p.emails.join(", ") || "–"],
                    ["Phones", p.phones.join(", ") || "–"],
                    ["Address", addressText(p.address)],
                    ["Email", consentText(p.emailConsent)],
                  ] as Array<[string, ReactNode]>)),
              ["Found in", sourcesText(p.sources)],
              [
                "Households",
                data.households.length
                  ? data.households.map((h, i) => (
                      <span key={h.householdId}>
                        {i > 0 && ", "}
                        <Link to={`/crm/household/${h.householdId}`}>{h.label}</Link> ({roleLabel(h.role).toLowerCase()}, {plural(h.memberCount, "member")})
                      </span>
                    ))
                  : "–",
              ],
            ]}
          />
          <h2 className="section-title">Activity by season</h2>
          <ActivityTable rows={data.activity} />
          <NotesSection kind="person" id={p.personId} />
          <RemoveSection personId={p.personId} onRemoved={setRemoved} />
        </>
      )}
    </Page>
  );
}

export function CrmHouseholdPage() {
  const { id } = useParams();
  const { data, error } = useCrmHousehold(id);
  const h = data?.household;
  return (
    <Page title={h?.label ?? "Household"} back={<BackToSearch />} note={h ? <>{plural(h.memberCount, "member")}<MatchDetails to={`/crm/preview/household/${h.householdId}`} /></> : undefined}>
      <Problem error={error} />
      {data && h && (
        <>
          <Facts
            rows={[
              ["Address", addressText(h.address)],
              ["Members", `${n(h.memberCount)} (${plural(h.camperCount, "camper")}, ${plural(h.guardianCount, "parent")})`],
              ["First season", h.firstSeason ? String(h.firstSeason) : "–"],
              ["Latest season", h.latestSeason ? String(h.latestSeason) : "–"],
            ]}
          />
          <h2 className="section-title">Members</h2>
          <SimpleTable head={["Name", "Role", "Birth year", "Emails", "Phones", "Found in"]} empty={data.members.length === 0}>
            {data.members.map((m) => (
              <tr key={m.personId}>
                <td>
                  <Link to={`/crm/person/${m.personId}`}>{nameOf(m.firstName, m.lastName)}</Link>
                </td>
                <td>{roleLabel(m.role)}</td>
                <td>{m.birthYear ?? ""}</td>
                <td>{m.emails.join(", ")}</td>
                <td>{m.phones.join(", ")}</td>
                <td>{sourcesText(m.sources)}</td>
              </tr>
            ))}
          </SimpleTable>
          <h2 className="section-title">Activity by season</h2>
          <ActivityTable rows={data.activity} household />
          <AidSection householdId={h.householdId} />
          <NotesSection kind="household" id={h.householdId} />
        </>
      )}
    </Page>
  );
}
