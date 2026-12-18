import { lazy, Suspense, useState, type ReactNode } from "react";
import { addDays, businessLineLabel, campminderCalendar, isBusinessLineOrUnassigned, type CrmActivityRow, type CrmBooking, type CrmCampSession, type CrmDetail, type NoteTargetKind } from "@dash/shared";
import { useCrmMoney, useCustomersMe, usePreviewHousehold, usePreviewPerson } from "../lib/customers";
import { LinkRows, n, plural, Problem, RecordRows, SimpleTable } from "./Customers";
import { money } from "./CrmSensitive";

/**
 * The person and household pages' shared frame (PR 7b): a key-facts strip, a
 * timeline with one column per season, then tabs (Camp, Bookings, Money,
 * Notes, Sources). Tabs with nothing in them are hidden; Money and Sources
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

/** One column per season, oldest first: what happened that season. */
export function SeasonTimeline({ activity, detail }: { activity: CrmActivityRow[]; detail: CrmDetail }) {
  const seasons = [...new Set([...activity.map((a) => a.season), ...detail.sessions.map((s) => s.season), ...detail.bookings.map((b) => b.season)])].sort((a, b) => a - b);
  if (seasons.length === 0) return <p className="muted">No camp sessions or bookings yet.</p>;
  return (
    <div className="season-timeline" role="list">
      {seasons.map((season) => {
        const sessions = detail.sessions.filter((s) => s.season === season);
        const enrolled = sessions.filter((s) => s.enrolled);
        const other = sessions.length - enrolled.length;
        const programs = [...new Set(enrolled.map((s) => s.program ?? s.sessionName))];
        const bookings = detail.bookings.filter((b) => b.season === season);
        const live = bookings.filter((b) => !b.cancelled);
        const lines = [...new Set(activity.filter((a) => a.season === season).map((a) => lineLabel(a.businessLine)))];
        return (
          <div key={season} className="season-col" role="listitem">
            <div className="season-year">{season}</div>
            {enrolled.length > 0 && <div>{plural(enrolled.length, "camp session")}</div>}
            {programs.length > 0 && <div className="muted">{programs.join(", ")}</div>}
            {other > 0 && <div className="muted">{plural(other, "session")} not enrolled</div>}
            {live.length > 0 && <div>{plural(live.length, "booking")}, {plural(live.reduce((a, b) => a + b.guests, 0), "guest")}</div>}
            {bookings.length > live.length && <div className="muted">{n(bookings.length - live.length)} cancelled</div>}
            {lines.length > 0 && <div className="season-lines">{lines.join(" · ")}</div>}
          </div>
        );
      })}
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

// ---- Bookings ----

export function BookingsTab({ bookings, admin, names }: { bookings: CrmBooking[]; admin: boolean; names?: Map<string, string> }) {
  return (
    <>
      <SimpleTable head={["Visit", "Item", "Business line", "Guests", "Status", ...(names ? ["Booked by"] : []), ...(admin ? ["Amount#"] : [])]} empty={bookings.length === 0}>
        {bookings.map((b) => (
          <tr key={b.bookingUuid} className={b.cancelled ? "row-off" : undefined}>
            <td>{dateText(b.serviceDate)}</td>
            <td>{b.item}</td>
            <td>{lineLabel(b.businessLine)}</td>
            <td>{b.guestTypes.length ? b.guestTypes.map((g) => `${n(g.count)} ${g.type}`).join(", ") : n(b.guests)}</td>
            <td>{b.cancelled ? "Cancelled" : (b.status ?? "–")}</td>
            {names && <td>{names.get(b.personId) ?? "–"}</td>}
            {admin && <td className="num">{b.amount === null || b.amount === undefined ? "–" : money(b.amount)}</td>}
          </tr>
        ))}
      </SimpleTable>
      <p className="hint">FareHarbor bookings by visit date; cancelled ones are grey.{admin ? " Amounts (booking total less refunds) are shown to admins only." : ""}</p>
    </>
  );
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
            </section>
          ))}
          <p className="hint">
            Campminder charges and credits (reversed lines left out) and FareHarbor booking totals. Payments, refunds and balances owed are never shown. Admins only; opening this tab is written to the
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
