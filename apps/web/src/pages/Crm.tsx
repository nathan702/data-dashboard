import { useEffect, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { CRM_HUBSPOT_ITEM_LABELS, CRM_SEARCH_KIND_LABELS, CRM_SEARCH_LIMIT, type CrmHouseholdRef, type CrmHubspotItem } from "@dash/shared";
import { formatDate } from "../lib/format";
import { ApiError } from "../lib/api";
import { canSeeSensitive, useCrmHousehold, useCrmPerson, useCrmSearch, useCustomersMe } from "../lib/customers";
import { DetailTabs, KeyFacts, lineTabs, MapCard, MoneyTab, SeasonTimeline, SourcesTab } from "./CrmDetail";
import type { CrmRemoveResponse } from "@dash/shared";
import { addressText, consentText, kindLabel, n, nameOf, Page, plural, Problem, SimpleTable, sourcesText } from "./Customers";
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

/** Live search waits this long after the last key, and starts at 2 characters. */
const SEARCH_PAUSE_MS = 300;
const SEARCH_MIN = 2;

export function SearchPage() {
  const [text, setText] = useState(lastSearch);
  const [q, setQ] = useState(lastSearch);
  const { data, error, isFetching, isPlaceholderData } = useCrmSearch(q);
  // As you type, the list follows after a short pause; Enter or Search goes at once.
  useEffect(() => {
    const t = text.trim();
    if (t === q) return;
    const wait = setTimeout(() => {
      const next = t.length >= SEARCH_MIN ? t : "";
      lastSearch = next;
      setQ(next);
    }, SEARCH_PAUSE_MS);
    return () => clearTimeout(wait);
  }, [text, q]);
  const submit = () => {
    const t = text.trim();
    lastSearch = t;
    setQ(t);
  };
  // "Keep typing…" (an incomplete phone, ZIP or address) is a hint, not a problem.
  const unread = error instanceof ApiError && error.status === 400 ? error.message : null;
  return (
    <Page title="Search" note="One box: a name, email, phone number, ZIP or street address. The list narrows as you type.">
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
          <button type="submit" className="button button-primary" disabled={text.trim().length < SEARCH_MIN}>
            {isFetching ? "Searching…" : "Search"}
          </button>
          <span className="hint">
            Names and emails narrow as you type; phone numbers, ZIPs and addresses search once they're complete. Every search is written to the access log (what kind of search and
            how many people it found, not what you typed).
          </span>
        </div>
      </form>
      {unread && q ? <p className="muted">{unread}.</p> : <Problem error={error} />}
      {data && q && !unread && (
        <div className={isPlaceholderData ? "search-pending" : undefined} aria-busy={isPlaceholderData}>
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
        </div>
      )}
    </Page>
  );
}

function BackToSearch() {
  return <Link to="/crm">← Search</Link>;
}

export function CrmPersonPage() {
  const { id } = useParams();
  const me = useCustomersMe();
  const admin = me.data?.level === "admin";
  const sensitive = canSeeSensitive(me.data?.level);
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
  const d = data?.detail;
  const latest = d?.camperSeasons[0];
  const names = new Map(p ? [[p.personId, nameOf(p.firstName, p.lastName)]] : []);
  return (
    <Page title={p ? nameOf(p.firstName, p.lastName) : "Person"} back={<BackToSearch />} note={p ? kindLabel(p.kind) : undefined}>
      <Problem error={error} />
      {data && p && d && (
        <>
          <KeyFacts
            items={[
              ...(camper
                ? ([
                    ["Birth year", p.birthYear ? String(p.birthYear) : "–"],
                    ["Years as a camper", latest?.yearsAsCamper ? String(latest.yearsAsCamper) : null],
                    ["School", latest?.school ?? null],
                    ["School grade", latest?.schoolGrade ? `${latest.schoolGrade} (${latest.season})` : null],
                    ["Camp grade", latest?.campGrade ?? null],
                    ["Gender", latest?.gender ?? null],
                  ] as Array<[string, ReactNode]>)
                : ([
                    ["Emails", p.emails.join(", ") || "–"],
                    ["Phones", p.phones.join(", ") || "–"],
                    ["Address", addressText(p.address)],
                    ["Email", consentText(p.emailConsent)],
                    ["Job title", (data.hubspot ?? []).find((i) => i.kind === "job_title")?.name ?? null],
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
          <SeasonTimeline activity={data.activity} />
          <DetailTabs
            tabs={[
              ...lineTabs(d, names, admin, false),
              { id: "hubspot", label: "HubSpot", show: (data.hubspot ?? []).some((i) => i.kind !== "job_title"), render: () => <HubspotTab items={data.hubspot} /> },
              { id: "money", label: "Money", show: admin && (d.sessions.length > 0 || d.bookings.length > 0), render: () => <MoneyTab kind="person" id={p.personId} names={names} /> },
              { id: "notes", label: "Notes", show: sensitive, render: () => <NotesSection kind="person" id={p.personId} /> },
              {
                id: "sources",
                label: "Sources",
                show: admin,
                render: () => (
                  <>
                    <SourcesTab kind="person" id={p.personId} />
                    <RemoveSection personId={p.personId} onRemoved={setRemoved} />
                  </>
                ),
              },
            ]}
          />
        </>
      )}
    </Page>
  );
}

/** PR 10b: programs (newest first), the waiver date and schools, from HubSpot. */
function HubspotTab({ items }: { items: CrmHubspotItem[] }) {
  const rows = items.filter((i) => i.kind !== "job_title");
  return (
    <SimpleTable head={["What", "Name", "Date"]} empty={rows.length === 0}>
      {rows.map((i, k) => (
        <tr key={k}>
          <td>{CRM_HUBSPOT_ITEM_LABELS[i.kind]}</td>
          <td>{i.name ?? "–"}</td>
          <td>{i.date ? formatDate(i.date) : "–"}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

export function CrmHouseholdPage() {
  const { id } = useParams();
  const me = useCustomersMe();
  const admin = me.data?.level === "admin";
  const sensitive = canSeeSensitive(me.data?.level);
  const { data, error } = useCrmHousehold(id);
  const h = data?.household;
  const d = data?.detail;
  const f = data?.facts ?? null;
  const names = new Map((data?.members ?? []).map((m) => [m.personId, nameOf(m.firstName, m.lastName)]));
  return (
    <Page title={h?.label ?? "Household"} back={<BackToSearch />} note={h ? plural(h.memberCount, "member") : undefined}>
      <Problem error={error} />
      {data && h && d && (
        <>
          <div className="crm-header">
            <div>
              <KeyFacts
                items={[
                  ["Address", addressText(h.address)],
                  ["Distance to Poolesville", f?.distanceMiles != null ? `${f.distanceMiles.toFixed(1)} miles` : null],
                  ["Members", `${n(h.memberCount)} (${plural(h.camperCount, "camper")}, ${plural(h.guardianCount, "parent")})`],
                  ["First season", h.firstSeason ? String(h.firstSeason) : "–"],
                  ["Latest season", h.latestSeason ? String(h.latestSeason) : "–"],
                  ["How they heard about us", f?.heardAbout ?? null],
                  ["Parents' occupations", f?.parentOccupations.length ? f.parentOccupations.join(", ") : null],
                ]}
              />
              <div className="member-chips">
                {data.members.map((m) => (
                  <span key={m.personId}>
                    <Link to={`/crm/person/${m.personId}`}>{nameOf(m.firstName, m.lastName)}</Link>{" "}
                    <span className="muted">
                      {roleLabel(m.role).toLowerCase()}
                      {m.birthYear ? `, born ${m.birthYear}` : ""}
                      {m.emails[0] ? ` · ${m.emails.join(", ")}` : ""}
                      {m.phones[0] ? ` · ${m.phones.join(", ")}` : ""}
                    </span>
                  </span>
                ))}
              </div>
            </div>
            {f?.location && <MapCard location={f.location} distanceMiles={f.distanceMiles} />}
          </div>
          <SeasonTimeline activity={data.activity} household />
          <DetailTabs
            tabs={[
              ...lineTabs(d, names, admin, true),
              {
                id: "money",
                label: admin ? "Money" : "Financial aid",
                show: admin || sensitive,
                render: () => (
                  <MoneyTab kind="household" id={h.householdId} names={names}>
                    <AidSection householdId={h.householdId} />
                  </MoneyTab>
                ),
              },
              { id: "notes", label: "Notes", show: sensitive, render: () => <NotesSection kind="household" id={h.householdId} /> },
              { id: "sources", label: "Sources", show: admin, render: () => <SourcesTab kind="household" id={h.householdId} /> },
            ]}
          />
        </>
      )}
    </Page>
  );
}
