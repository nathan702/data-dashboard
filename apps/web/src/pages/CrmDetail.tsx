import { lazy, Suspense, useState, type ReactNode } from "react";
import { addDays, BUSINESS_LINES_WITH_UNASSIGNED, businessLineLabel, campminderCalendar, isBusinessLineOrUnassigned, type CrmActivityRow, type CrmBooking, type CrmCampSession, type CrmDetail, type NoteTargetKind } from "@dash/shared";
import { useCrmMoney, useCustomersMe, usePreviewHousehold, usePreviewPerson } from "../lib/customers";
import { LinkRows, n, plural, Problem, RecordRows, SimpleTable } from "./Customers";
import { money } from "./CrmSensitive";

/**
 * The person and household pages' shared frame (PR 7b): a key-facts strip, a
 * business line × season table, then tabs: one per business line the person
 * or household has anything in (as the dashboard separates them: Camp,
 * Haunted Forest, Events…), then Money, Notes and Sources. Money and Sources
 * are for admins, Notes for the sensitive level (admins).
 */

const HouseholdMap = lazy(() => import("../components/HouseholdMap"));

export const lineLabel = (l: string) => (isBusinessLineOrUnassigned(l) ? businessLineLabel(l) : l);
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const fullDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
export const dateText = (iso: string | null) => (iso ? fullDate.format(new Date(`${iso}T00:00:00Z`)) : "–");

export function KeyFacts({ items }: { items: Array<[string, ReactNode]> }) {
  const shown = items.filter(([, v]) => v !== null && v !== undefined && v !== "");
  return (
    <dl className="key-facts">
      {shown.map(([label, value]) => (
        <div key={label} className="key-fact">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Business lines in the dashboard's order (unknown ones last, by name). */
export function lineOrder(a: string, b: string) {
  const rank = (l: string) => {
    const i = (BUSINESS_LINES_WITH_UNASSIGNED as readonly string[]).indexOf(l);
    return i < 0 ? BUSINESS_LINES_WITH_UNASSIGNED.length : i;
  };
  return rank(a) - rank(b) || a.localeCompare(b);
}

/** The business lines a page has anything in: camp sessions (any status) or bookings. */
export function linesOf(detail: CrmDetail, activity: CrmActivityRow[] = []) {
  return [...new Set([...activity.map((a) => a.businessLine), ...detail.sessions.map((s) => s.businessLine), ...detail.bookings.map((b) => b.businessLine)])].sort(lineOrder);
}

function ActivityCell({ rows, household }: { rows: CrmActivityRow[]; household: boolean }) {
  const sessions = rows.reduce((a, r) => a + r.campSessions, 0);
  const campers = rows.reduce((a, r) => a + (r.campers ?? 0), 0);
  const bookings = rows.reduce((a, r) => a + r.bookings, 0);
  const guests = rows.reduce((a, r) => a + r.guests, 0);
  if (!sessions && !bookings) return null;
  return (
    <>
      {sessions > 0 && (
        <div>
          {plural(sessions, "session")}
          {household && campers > 0 && <span className="muted"> · {plural(campers, "camper")}</span>}
        </div>
      )}
      {bookings > 0 && (
        <div>
          {plural(bookings, "booking")} <span className="muted">· {plural(guests, "guest")}</span>
        </div>
      )}
    </>
  );
}

/**
 * What happened each season, one row per business line as on the dashboard
 * (newest season first; the table scrolls sideways with the line names kept
 * in view). Enrolled camp sessions and bookings that weren't cancelled.
 */
export function SeasonTimeline({ activity, household = false }: { activity: CrmActivityRow[]; household?: boolean }) {
  const seasons = [...new Set(activity.map((a) => a.season))].sort((a, b) => b - a);
  const lines = [...new Set(activity.map((a) => a.businessLine))].sort(lineOrder);
  if (seasons.length === 0) return <p className="muted">No enrolled camp sessions or bookings yet.</p>;
  return (
    <div className="line-timeline-wrap">
      <table className="line-timeline">
        <thead>
          <tr>
            <th className="line-name">Business line</th>
            <th className="line-total">All seasons</th>
            {seasons.map((s) => (
              <th key={s}>{s}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => {
            const mine = activity.filter((a) => a.businessLine === line);
            const years = [...new Set(mine.map((a) => a.season))].sort((a, b) => a - b);
            return (
              <tr key={line}>
                <th className="line-name" scope="row">
                  {lineLabel(line)}
                </th>
                <td className="line-total">
                  <ActivityCell rows={mine} household={false} />
                  <div className="muted">{years.length > 1 ? `${years[0]}–${years[years.length - 1]} · ${plural(years.length, "season")}` : years[0]}</div>
                </td>
                {seasons.map((s) => (
                  <td key={s}>
                    <ActivityCell rows={mine.filter((a) => a.season === s)} household={household} />
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export interface DetailTab {
  id: string;
  label: string;
  show: boolean;
  render: () => ReactNode;
}

export function DetailTabs({ tabs }: { tabs: DetailTab[] }) {
  const shown = tabs.filter((t) => t.show);
  const [open, setOpen] = useState<string | null>(null);
  const current = shown.find((t) => t.id === open) ?? shown[0];
  if (!current) return null;
  return (
    <>
      <div className="settings-tabs" role="tablist">
        {shown.map((t) => (
          <a
            key={t.id}
            href={`#${t.id}`}
            role="tab"
            aria-selected={t.id === current.id}
            className={t.id === current.id ? "active" : undefined}
            onClick={(e) => {
              e.preventDefault();
              setOpen(t.id);
            }}
          >
            {t.label}
          </a>
        ))}
      </div>
      <div role="tabpanel">{current.render()}</div>
    </>
  );
}

// ---- Camp: a week grid per season ----

const PROGRAM_COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)", "var(--series-5)", "var(--series-6)", "var(--series-7)", "var(--series-8)"];

/** Programs get colours in the order they first appear, so the same program keeps its colour on the page. */
function programColors(sessions: CrmCampSession[]) {
  const order = [...new Set([...sessions].sort((a, b) => a.season - b.season || (a.start ?? "").localeCompare(b.start ?? "")).map((s) => s.program ?? s.sessionName))];
  return new Map(order.map((p, i) => [p, PROGRAM_COLORS[i % PROGRAM_COLORS.length]!]));
}

const DAY = 86_400_000;
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);

/** Weeks of the season (from Settings → Seasons' Campminder calendar) a session covers; null for long programs. */
function weeksOf(s: CrmCampSession, seasonStart: string): number[] | null {
  if (!s.start) return null;
  const end = s.end ?? s.start;
  if (days(s.start, end) > 20) return null;
  const first = Math.floor(days(seasonStart, s.start) / 7);
  const last = Math.floor(days(seasonStart, end) / 7);
  const out: number[] = [];
  for (let w = first; w <= last; w++) out.push(w);
  return out;
}

export function CampTab({ detail, names }: { detail: CrmDetail; names: Map<string, string> }) {
  const calendar = campminderCalendar(detail.campminderStarts);
  const colors = programColors(detail.sessions);
  const seasons = [...new Set(detail.sessions.map((s) => s.season))].sort((a, b) => b - a);
  const people = [...new Set(detail.sessions.map((s) => s.personId))];
  return (
    <>
      {seasons.map((season) => {
        const start = calendar.range(season).start;
        const inSeason = detail.sessions.filter((s) => s.season === season);
        const placed = inSeason.map((s) => ({ s, weeks: weeksOf(s, start) }));
        const weeks = [...new Set(placed.flatMap((p) => p.weeks ?? []))].sort((a, b) => a - b);
        const long = placed.filter((p) => p.weeks === null).map((p) => p.s);
        const rows = people.filter((id) => placed.some((p) => p.s.personId === id && p.weeks));
        const facts = detail.camperSeasons.filter((c) => c.season === season);
        return (
          <section key={season} className="camp-season">
            <h3 className="camp-season-title">
              {season}
              {facts.length > 0 && people.length === 1 && (
                <span className="muted">
                  {" "}
                  · {[facts[0]!.school, facts[0]!.schoolGrade && `school grade ${facts[0]!.schoolGrade}`, facts[0]!.campGrade && `camp grade ${facts[0]!.campGrade}`, facts[0]!.gender].filter(Boolean).join(" · ")}
                </span>
              )}
            </h3>
            {weeks.length > 0 && (
              <div className="week-grid-wrap">
                <table className="week-grid">
                  <thead>
                    <tr>
                      <th className="week-name">Camper</th>
                      {weeks.map((w) => (
                        <th key={w} title={`Week of ${dateText(addDays(start, w * 7))}`}>
                          {monthDay.format(new Date(`${addDays(start, w * 7)}T00:00:00Z`))}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((id) => (
                      <tr key={id}>
                        <th className="week-name" scope="row">
                          {names.get(id) ?? "Camper"}
                        </th>
                        {weeks.map((w) => {
                          const here = placed.filter((p) => p.s.personId === id && p.weeks?.includes(w)).map((p) => p.s);
                          return (
                            <td key={w}>
                              {here.map((s) => (
                                <span
                                  key={s.sessionName}
                                  className={`week-cell${s.enrolled ? "" : " week-cell-off"}`}
                                  style={s.enrolled ? { background: colors.get(s.program ?? s.sessionName) } : undefined}
                                  title={`${s.sessionName} · ${s.status ?? s.statusCode} · ${dateText(s.start)}–${dateText(s.end)}`}
                                >
                                  {s.program ?? s.sessionName}
                                  {!s.enrolled && <span className="week-status"> {s.status ?? s.statusCode}</span>}
                                </span>
                              ))}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {long.length > 0 && (
              <SimpleTable head={["Camper", "Program", "Dates", "Status"]}>
                {long.map((s) => (
                  <tr key={`${s.personId}|${s.sessionName}`} className={s.enrolled ? undefined : "row-off"}>
                    <td>{names.get(s.personId) ?? "Camper"}</td>
                    <td>{s.sessionName}</td>
                    <td>
                      {dateText(s.start)} – {dateText(s.end)}
                    </td>
                    <td>{s.status ?? s.statusCode}</td>
                  </tr>
                ))}
              </SimpleTable>
            )}
            {people.length > 1 && facts.length > 0 && (
              <p className="hint">
                {facts.map((f) => `${names.get(f.personId) ?? "Camper"}: ${[f.school, f.schoolGrade && `school grade ${f.schoolGrade}`, f.campGrade && `camp grade ${f.campGrade}`, f.gender].filter(Boolean).join(", ") || "–"}`).join(" · ")}
              </p>
            )}
          </section>
        );
      })}
      <p className="hint">
        Weeks follow the Campminder seasons on Settings → Seasons. Colour by program; sessions not enrolled (waitlisted, cancelled…) are grey with their status. Schools are named as on Settings → Schools.
      </p>
    </>
  );
}

// ---- One tab per business line: its camp sessions and its bookings ----

export function BookingsTab({ bookings, admin, names }: { bookings: CrmBooking[]; admin: boolean; names?: Map<string, string> }) {
  const seasons = [...new Set(bookings.map((b) => b.season))].sort((a, b) => b - a);
  return (
    <>
      {seasons.map((season) => {
        const mine = bookings.filter((b) => b.season === season);
        const live = mine.filter((b) => !b.cancelled);
        return (
          <section key={season} className="camp-season">
            <h3 className="camp-season-title">
              {season}{" "}
              <span className="muted">
                · {plural(live.length, "booking")}, {plural(live.reduce((a, b) => a + b.guests, 0), "guest")}
                {mine.length > live.length ? ` · ${n(mine.length - live.length)} cancelled` : ""}
              </span>
            </h3>
            <SimpleTable head={["Visit", "Item", "Guests", "Status", ...(names ? ["Booked by"] : []), ...(admin ? ["Amount#"] : [])]}>
              {mine.map((b) => (
                <tr key={b.bookingUuid} className={b.cancelled ? "row-off" : undefined}>
                  <td>{dateText(b.serviceDate)}</td>
                  <td>{b.item}</td>
                  <td>{b.guestTypes.length ? b.guestTypes.map((g) => `${n(g.count)} ${g.type}`).join(", ") : n(b.guests)}</td>
                  <td>{b.cancelled ? "Cancelled" : (b.status ?? "–")}</td>
                  {names && <td>{names.get(b.personId) ?? "–"}</td>}
                  {admin && <td className="num">{b.amount === null || b.amount === undefined ? "–" : money(b.amount)}</td>}
                </tr>
              ))}
            </SimpleTable>
          </section>
        );
      })}
      <p className="hint">FareHarbor bookings by visit date; cancelled ones are grey.{admin ? " Amounts (booking total less refunds) are shown to admins only." : ""}</p>
    </>
  );
}

/** A business line's tab: Campminder sessions (week grid or list), then FareHarbor bookings. */
export function LineTab({ line, detail, names, admin, household }: { line: string; detail: CrmDetail; names: Map<string, string>; admin: boolean; household: boolean }) {
  const sessions = detail.sessions.filter((s) => s.businessLine === line);
  const bookings = detail.bookings.filter((b) => b.businessLine === line);
  const seasons = new Set(sessions.map((s) => s.season));
  return (
    <>
      {sessions.length > 0 && (
        <CampTab detail={{ ...detail, sessions, camperSeasons: detail.camperSeasons.filter((c) => seasons.has(c.season)) }} names={names} />
      )}
      {sessions.length > 0 && bookings.length > 0 && <h3 className="camp-season-title">Bookings</h3>}
      {bookings.length > 0 && <BookingsTab bookings={bookings} admin={admin} names={household ? names : undefined} />}
    </>
  );
}

/** The business line tabs a page shows, in the dashboard's order. */
export function lineTabs(detail: CrmDetail, names: Map<string, string>, admin: boolean, household: boolean): DetailTab[] {
  return linesOf(detail).map((line) => ({
    id: `line-${line}`,
    label: lineLabel(line),
    show: true,
    render: () => <LineTab line={line} detail={detail} names={names} admin={admin} household={household} />,
  }));
}

// ---- Money (admins) ----

export function MoneyTab({ kind, id, names, children }: { kind: NoteTargetKind; id: string; names: Map<string, string>; children?: ReactNode }) {
  const me = useCustomersMe();
  const admin = me.data?.level === "admin";
  const { data, error } = useCrmMoney(kind, id, admin);
  return (
    <>
      {children}
      {admin && (
        <>
          <Problem error={error} />
          {data && data.seasons.length === 0 && <p className="muted">No charges, credits or booking totals.</p>}
          {data?.seasons.map((s) => (
            <section key={s.season} className="camp-season">
              <h3 className="camp-season-title">
                {s.season}{" "}
                <span className="muted">
                  · charges {money(s.charges)} · credits {money(s.credits)} · net {money(s.net)}
                  {s.bookings ? ` · bookings ${money(s.bookings)}` : ""}
                </span>
              </h3>
              {s.lines.length > 0 && s.bookingGroups.length > 0 && <h4 className="money-group-title">Campminder</h4>}
              {s.lines.length > 0 && (
                <SimpleTable head={["Posted", ...(kind === "household" ? ["Camper"] : []), "Category", "Line item", "Session", "Amount#"]}>
                  {s.lines.map((l, i) => (
                    <tr key={i}>
                      <td>{dateText(l.postDate)}</td>
                      {kind === "household" && <td>{names.get(l.personId) ?? "Camper"}</td>}
                      <td>{l.category ?? "–"}</td>
                      <td>{l.item ?? "–"}</td>
                      <td>{l.sessionName ?? "–"}</td>
                      <td className="num">{money(l.amount)}</td>
                    </tr>
                  ))}
                </SimpleTable>
              )}
              {s.bookingGroups.map((g) => (
                <div key={g.businessLine}>
                  <h4 className="money-group-title">
                    {lineLabel(g.businessLine)} <span className="muted">· FareHarbor · {plural(g.lines.length, "booking")} · {money(g.total)}</span>
                  </h4>
                  <SimpleTable head={["Visit", "Item", "Guests", ...(kind === "household" ? ["Booked by"] : []), "Amount#"]}>
                    {g.lines.map((l) => (
                      <tr key={l.bookingUuid} className={l.cancelled ? "row-off" : undefined}>
                        <td>{dateText(l.serviceDate)}</td>
                        <td>
                          {l.item}
                          {l.cancelled && <span className="muted"> (cancelled)</span>}
                        </td>
                        <td className="num">{n(l.guests)}</td>
                        {kind === "household" && <td>{names.get(l.personId) ?? "–"}</td>}
                        <td className="num">{money(l.amount)}</td>
                      </tr>
                    ))}
                  </SimpleTable>
                </div>
              ))}
            </section>
          ))}
          <p className="hint">
            Campminder charges and credits (reversed lines left out), then FareHarbor bookings by business line (each booking's total less refunds). Payments and balances owed are never shown. Admins only; opening this tab is written to the
            access log.
          </p>
        </>
      )}
    </>
  );
}

// ---- Sources (admins): how the records were matched ----

export function SourcesTab({ kind, id }: { kind: NoteTargetKind; id: string }) {
  const person = usePreviewPerson(kind === "person" ? id : undefined);
  const household = usePreviewHousehold(kind === "household" ? id : undefined);
  const data = kind === "person" ? person.data : household.data;
  const error = kind === "person" ? person.error : household.error;
  return (
    <>
      <Problem error={error} />
      {data && (
        <>
          <h3 className="camp-season-title">Source records</h3>
          <RecordRows rows={data.records} current={kind === "person" ? id : undefined} />
          <h3 className="camp-season-title">Links</h3>
          <p className="hint">Links made and refused between these records and any other record.</p>
          <LinkRows rows={data.links} showResult />
        </>
      )}
    </>
  );
}

export function MapCard({ location, distanceMiles }: { location: { lat: number; lon: number }; distanceMiles: number | null }) {
  return (
    <div className="household-map-card">
      <Suspense fallback={<div className="household-map" />}>
        <HouseholdMap location={location} />
      </Suspense>
      <p className="hint">
        Home rounded to about 100 m{distanceMiles !== null ? `, ${distanceMiles.toFixed(1)} miles from Poolesville` : ""}. Only map tiles are fetched from OpenStreetMap; no name or address is sent.
      </p>
    </div>
  );
}
