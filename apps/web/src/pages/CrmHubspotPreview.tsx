import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { HUBSPOT_PREVIEW_VIEW_LABELS, HUBSPOT_PREVIEW_VIEWS, MATCH_RULE_LABELS, type HubspotPreviewView } from "@dash/shared";
import { formatInt, timeAgo } from "../lib/format";
import { useHubspotPreview, useSetHubspotSwitch } from "../lib/customers";
import { kindLabel, n, Page, Pager, plural, Problem, SimpleTable } from "./Customers";

/**
 * Match preview → HubSpot (PR 10b, admins): what HubSpot changes in the
 * customer database, from two builds the hourly build makes (without HubSpot,
 * and with it), and the switch that puts it in for real. Names are shown as in
 * the rest of the preview; every list opened is written to the access log.
 */
const isView = (v: string | null): v is HubspotPreviewView => !!v && (HUBSPOT_PREVIEW_VIEWS as readonly string[]).includes(v);

export function HubspotPreviewPage() {
  const [params, setParams] = useSearchParams();
  const view: HubspotPreviewView = isView(params.get("view")) ? (params.get("view") as HubspotPreviewView) : "joins_person";
  const page = Math.max(1, Number(params.get("page")) || 1);
  const { data, error } = useHubspotPreview(view, page);
  const turn = useSetHubspotSwitch();
  const [confirming, setConfirming] = useState(false);
  const get = (metric: string, dimension: string) => data?.stats.find((s) => s.metric === metric && s.dimension === dimension)?.value ?? 0;
  const sw = data?.switch;
  const pending = !!data && !!data.builtWith && (sw?.on ? "on" : "off") !== data.builtWith;
  const go = (v: HubspotPreviewView, p = 1) => setParams({ view: v, page: String(p) });

  return (
    <Page
      title="Match preview → HubSpot"
      back={<Link to="/crm/preview">← Match preview</Link>}
      note={data?.builtAt ? `Built ${timeAgo(data.builtAt)}. The build runs every hour at :25 when something changed.` : undefined}
    >
      <Problem error={error ?? (turn.error as Error | null)} />
      {data && !data.builtAt && <p className="muted">No build with HubSpot yet: it appears after the next build that has HubSpot contacts to read.</p>}
      {data && sw && (
        <section className="card">
          <p style={{ marginTop: 0 }}>
            HubSpot is <strong>{sw.on ? "on" : "off"}</strong>
            {sw.setAt && (
              <>
                {" "}
                (turned {sw.on ? "on" : "off"} by {sw.setBy ?? "someone"}, {timeAgo(sw.setAt)})
              </>
            )}
            .{" "}
            {data.builtWith === "off"
              ? "Nobody from HubSpot is in the customer database yet: this page shows what turning it on would change."
              : data.builtWith === "on"
                ? "HubSpot's people are in the customer database: this page shows what HubSpot added."
                : null}
            {pending && <> The change takes effect at the next build (:25).</>}
          </p>
          {!confirming ? (
            <button type="button" className={sw.on ? "button" : "button button-primary"} disabled={turn.isPending} onClick={() => setConfirming(true)}>
              {sw.on ? "Turn HubSpot off" : "Turn HubSpot on"}
            </button>
          ) : (
            <div className="dialog-actions" style={{ justifyContent: "flex-start" }}>
              <span>
                {sw.on
                  ? "Take HubSpot's people out of the customer database at the next build? Everyone else keeps their ids."
                  : "Put HubSpot's people in the customer database at the next build, as shown below?"}
              </span>
              <button
                type="button"
                className="button button-primary"
                disabled={turn.isPending}
                onClick={() => turn.mutate(!sw.on, { onSuccess: () => setConfirming(false) })}
              >
                {sw.on ? "Yes, turn it off" : "Yes, turn it on"}
              </button>
              <button type="button" className="button" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          )}
        </section>
      )}

      {data?.builtAt && (
        <>
          <h2 className="section-title">What HubSpot changes</h2>
          <section className="card">
            <p style={{ marginTop: 0 }}>
              {plural(get("hubspot_records", "total"), "HubSpot contact")}: {n(get("hubspot_records", "guardian"))} parents, {n(get("hubspot_records", "participant"))} waiver participants
              and children, {n(get("hubspot_records", "org_contact"))} school program contacts and {n(get("hubspot_records", "customer"))} others.
            </p>
            <p>
              People: <strong>{formatInt(get("total", "people_before"))}</strong> today, <strong>{formatInt(get("total", "people_after"))}</strong> with HubSpot.{" "}
              {plural(get("people", "join_existing"), "HubSpot person joins", "HubSpot people join")} someone already here, {n(get("people", "new"))} are new
              {get("people", "bridge_existing") > 0 && <>, and {plural(get("people", "bridge_existing"), "time", "times")} two people here become one</>}.
            </p>
            <p style={{ marginBottom: 0 }}>
              Households: <strong>{formatInt(get("total", "households_before"))}</strong> today, <strong>{formatInt(get("total", "households_after"))}</strong> with HubSpot.{" "}
              {plural(get("households", "gain_people"), "household")} here gain{get("households", "gain_people") === 1 ? "s" : ""} HubSpot people, {n(get("households", "new"))} are new
              {get("households", "bridge_existing") > 0 && <>, and {plural(get("households", "bridge_existing"), "time", "times")} two households here become one</>}.{" "}
              {get("existing_records_changing", "person_id") > 0 && <>The ids of {plural(get("existing_records_changing", "person_id"), "record")} here would change (notes and removals follow records, not ids).</>}
            </p>
          </section>

          <SimpleTable head={["HubSpot joined someone here by", "People#"]}>
              {["email", "phone_name", "address_name", "child_camper"].map((r) => (
                <tr key={r}>
                  <td>{MATCH_RULE_LABELS[r] ?? r}</td>
                  <td className="num">{n(get("joined_by", r))}</td>
                </tr>
              ))}
            </SimpleTable>
            <SimpleTable head={["Parent / child links", "Links#"]}>
              {[
                ["joined", "Put parent and child in one household"],
                ["same_household", "Already in one household"],
                ["guarded", "Not used: parent of more than 10"],
                ["refused", "Not used: more than 3 last names"],
                ["missing", "A contact not stored (no name, email or phone)"],
                ["looks_backwards", "Look backwards (check the label direction)"],
              ].map(([k, label]) => (
                <tr key={k}>
                  <td>{label}</td>
                  <td className="num">{n(get("family_links", k!))}</td>
                </tr>
              ))}
            </SimpleTable>
          {get("family_links", "looks_backwards") > 0 && get("family_links", "looks_backwards") * 2 >= get("family_links", "joined") + get("family_links", "same_household") && (
            <p className="hint">
              Most family links look backwards: the "parent" is a camper or born later than the "child". Change "Label describes" on{" "}
              <Link to="/crm/settings/hubspot">Settings → HubSpot</Link>, then let the next ingest (:50) and build (:25) run.
            </p>
          )}

          <h2 className="section-title">Check</h2>
          <div className="settings-tabs" role="tablist">
            {HUBSPOT_PREVIEW_VIEWS.map((v) => (
              <a
                key={v}
                href={`?view=${v}`}
                role="tab"
                aria-selected={v === view}
                className={v === view ? "active" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  go(v);
                }}
              >
                {HUBSPOT_PREVIEW_VIEW_LABELS[v]} ({n(get("items", v))})
              </a>
            ))}
          </div>
          <SimpleTable head={["HubSpot contact", "Kind", "Here today", "Rule", "How many#"]} empty={data.items.length === 0}>
            {data.items.map((i, k) => (
              <tr key={`${i.hubspotIds.join(",")}-${k}`}>
                <td>
                  {i.hubspotName ?? "(no name)"}
                  {i.kind.endsWith("_link") && i.personName && <> → {i.personName}</>}
                  <span className="muted"> · HubSpot {i.hubspotIds.slice(0, 3).join(", ")}{i.hubspotIds.length > 3 ? "…" : ""}</span>
                </td>
                <td>{i.hubspotKind ? kindLabel(i.hubspotKind) : "–"}</td>
                <td>
                  {i.personId ? <Link to={`/crm/preview/person/${i.personId}`}>{i.personName ?? "(no name)"}</Link> : i.householdId ? <Link to={`/crm/preview/household/${i.householdId}`}>{i.householdLabel ?? "Household"}</Link> : "–"}
                </td>
                <td>{i.rule ? (MATCH_RULE_LABELS[i.rule] ?? (i.rule === "too_many_last_names" ? "More than 3 last names" : i.rule)) : "–"}</td>
                <td className="num">{i.n === null ? "–" : n(i.n)}</td>
              </tr>
            ))}
          </SimpleTable>
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => go(view, p)} />
          {get("items", view) > data.total && <p className="hint">Only the first {n(data.total)} of {n(get("items", view))} are kept for this list.</p>}
          <p className="hint">Every list you open here is written to the access log (who, when, which list, how many rows).</p>
        </>
      )}
    </Page>
  );
}
