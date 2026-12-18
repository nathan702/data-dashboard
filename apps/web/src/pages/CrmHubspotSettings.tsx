import { useEffect, useMemo, useState } from "react";
import { CRM_HUBSPOT_COUNT_LABELS, type CrmHubspotProperty, type CrmHubspotSettings } from "@dash/shared";
import { timeAgo } from "../lib/format";
import { useHubspotSettings, useSaveHubspotSettings } from "../lib/customers";
import { n, Page, Problem, SimpleTable } from "./Customers";
import { CrmSettingsNav } from "./CrmSensitive";

/** Values typed by hand, for a property with no fixed choices: one per line or comma. */
const splitValues = (text: string) => [...new Set(text.split(/[\n,]/).map((v) => v.trim()).filter(Boolean))];
const toggled = (list: string[], v: string, on: boolean) => (on ? [...new Set([...list, v])] : list.filter((x) => x !== v));

function PropertySelect({ label, value, onChange, properties, none = "None" }: { label: string; value: string | null; onChange: (v: string | null) => void; properties: CrmHubspotProperty[]; none?: string }) {
  // A saved property HubSpot no longer lists stays visible, so it can be changed.
  const missing = value && !properties.some((p) => p.name === value);
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">{none}</option>
        {missing && <option value={value}>{value} (no longer in HubSpot)</option>}
        {properties.map((p) => (
          <option key={p.name} value={p.name}>
            {p.label} ({p.name})
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * Settings → HubSpot (PR 10): what kind of person each HubSpot contact is,
 * which labels make parents and children, and which property fills each
 * allow-listed field. Choices come from HubSpot's own lists (read by the
 * hourly ingest). What's kept can't be widened here.
 */
export function HubspotSettingsPage() {
  const { data, error } = useHubspotSettings();
  const save = useSaveHubspotSettings();
  const [s, setS] = useState<CrmHubspotSettings | null>(null);
  useEffect(() => {
    if (data) setS(data.settings);
  }, [data]);
  const set = <K extends keyof CrmHubspotSettings>(k: K, v: CrmHubspotSettings[K]) => setS((prev) => (prev ? { ...prev, [k]: v } : prev));
  const c = data?.catalog;
  const props = c?.contactProperties ?? [];
  const byName = useMemo(() => new Map(props.map((p) => [p.name, p])), [props]);
  const typeProp = s?.contactTypeProperty ? byName.get(s.contactTypeProperty) : undefined;
  const marketingProp = s?.marketingProperty ? byName.get(s.marketingProperty) : undefined;
  const typeCount = new Map((c?.typeCounts ?? []).map((t) => [t.value, t.n]));
  const choiceProps = props.filter((p) => p.options.length > 0 || p.type === "string");
  const dateProps = props.filter((p) => p.type === "date" || p.type === "datetime");
  const textProps = props.filter((p) => p.type === "string");
  const labelRole = (id: string) =>
    s?.childLabels.includes(id) ? "child" : s?.parentLabels.includes(id) ? "parent" : s?.excludedLabels.includes(id) ? "excluded" : "";
  const setLabelRole = (id: string, role: string) =>
    setS((prev) =>
      prev
        ? {
            ...prev,
            childLabels: toggled(prev.childLabels, id, role === "child"),
            parentLabels: toggled(prev.parentLabels, id, role === "parent"),
            excludedLabels: toggled(prev.excludedLabels, id, role === "excluded"),
          }
        : prev,
    );

  return (
    <Page title="Settings" note="Admins only.">
      <CrmSettingsNav />
      <Problem error={error} />
      {data && s && (
        <form
          className="save-form"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(s);
          }}
        >
          <p className="muted">
            Every HubSpot contact is read each hour with the customer database's own HubSpot key. Only name, email, phone, address, date added, Marketing OK?, birth year, job title (school
            contacts), companies and programs are kept; nothing chosen here can add to that. HubSpot contacts stay out of matching until the HubSpot preview is checked and turned on.{" "}
            {c?.readAt ? `HubSpot's lists were read ${timeAgo(c.readAt)}.` : "HubSpot hasn't been read yet: the lists appear after the next ingest (:50) and build (:25)."} Changes here apply
            at the next ingest.
          </p>

          <h2 className="section-title">Kinds of contact</h2>
          <PropertySelect label="Contact type property" value={s.contactTypeProperty} onChange={(v) => set("contactTypeProperty", v)} properties={choiceProps} />
          {s.contactTypeProperty && typeProp && typeProp.options.length > 0 && (
            <SimpleTable head={["Value", "Contacts#", "Waiver participant", "School program contact"]}>
              {typeProp.options.map((o) => (
                <tr key={o.value}>
                  <td>{o.label}</td>
                  <td className="num">{typeCount.has(o.value) ? n(typeCount.get(o.value)) : "–"}</td>
                  <td>
                    <input type="checkbox" aria-label={`${o.label}: waiver participant`} checked={s.participantTypes.includes(o.value)} onChange={(e) => set("participantTypes", toggled(s.participantTypes, o.value, e.target.checked))} />
                  </td>
                  <td>
                    <input type="checkbox" aria-label={`${o.label}: school program contact`} checked={s.schoolTypes.includes(o.value)} onChange={(e) => set("schoolTypes", toggled(s.schoolTypes, o.value, e.target.checked))} />
                  </td>
                </tr>
              ))}
              {typeCount.has("(blank)") && (
                <tr>
                  <td className="muted">(blank)</td>
                  <td className="num">{n(typeCount.get("(blank)"))}</td>
                  <td colSpan={2} className="muted">
                    Other contacts, unless a link or company below says otherwise
                  </td>
                </tr>
              )}
            </SimpleTable>
          )}
          {s.contactTypeProperty && (!typeProp || typeProp.options.length === 0) && (
            <>
              <label className="field">
                <span className="field-label">Values for waiver participants (one per line)</span>
                <textarea rows={2} value={s.participantTypes.join("\n")} onChange={(e) => set("participantTypes", splitValues(e.target.value))} />
              </label>
              <label className="field">
                <span className="field-label">Values for school program contacts (one per line)</span>
                <textarea rows={2} value={s.schoolTypes.join("\n")} onChange={(e) => set("schoolTypes", splitValues(e.target.value))} />
              </label>
            </>
          )}
          <label className="field field-inline">
            <input type="checkbox" checked={s.companyMeansSchool} onChange={(e) => set("companyMeansSchool", e.target.checked)} />
            <span>A contact linked to a company is a school program contact (unless they're a waiver participant or a parent)</span>
          </label>
          <p className="muted">
            School program contacts stay out of households, except through their other records: a teacher who is also a camp parent joins their family's household.
          </p>

          <h2 className="section-title">Parents and children</h2>
          <SimpleTable head={["Contact-to-contact label", "Means"]} empty={(c?.contactLabels ?? []).length === 0}>
            {(c?.contactLabels ?? []).map((l) => (
              <tr key={l.id}>
                <td>{l.label}</td>
                <td>
                  <select aria-label={`${l.label} means`} value={labelRole(l.id)} onChange={(e) => setLabelRole(l.id, e.target.value)}>
                    <option value="">Nothing (ignored)</option>
                    <option value="child">The Child side of parent and child</option>
                    <option value="parent">The Parent/Guardian side</option>
                    <option value="excluded">Leave the contact out (e.g. emergency contact)</option>
                  </select>
                </td>
              </tr>
            ))}
          </SimpleTable>
          <label className="field">
            <span className="field-label">A label on contact A's link to contact B describes</span>
            <select value={s.labelDescribes} onChange={(e) => set("labelDescribes", e.target.value === "to" ? "to" : "from")}>
              <option value="from">Contact A (HubSpot's usual)</option>
              <option value="to">Contact B</option>
            </select>
          </label>
          <p className="muted">
            A parent and child linked this way become one household once HubSpot joins matching. If the preview shows parents counted as children, switch this. A contact left out is never
            stored, unless they're in a program themselves.
          </p>

          <h2 className="section-title">Programs</h2>
          <SimpleTable head={["Contact-to-program label", "Signed for a child only"]} empty={(c?.dealLabels ?? []).length === 0}>
            {(c?.dealLabels ?? []).map((l) => (
              <tr key={l.id}>
                <td>{l.label}</td>
                <td>
                  <input type="checkbox" aria-label={`${l.label}: signed for a child only`} checked={s.signerOnlyLabels.includes(l.id)} onChange={(e) => set("signerOnlyLabels", toggled(s.signerOnlyLabels, l.id, e.target.checked))} />
                </td>
              </tr>
            ))}
          </SimpleTable>
          <PropertySelect label="Program date (program property)" value={s.programDateProperty} onChange={(v) => set("programDateProperty", v)} properties={c?.dealProperties ?? []} />

          <h2 className="section-title">Marketing OK?</h2>
          <PropertySelect label="Marketing OK? property" value={s.marketingProperty} onChange={(v) => set("marketingProperty", v)} properties={choiceProps} />
          {s.marketingProperty && marketingProp && marketingProp.options.length > 0 && (
            <SimpleTable head={["Answer", "Means"]}>
              {marketingProp.options.map((o) => (
                <tr key={o.value}>
                  <td>{o.label}</td>
                  <td>
                    <select
                      aria-label={`${o.label} means`}
                      value={s.marketingYes.includes(o.value) ? "yes" : s.marketingNo.includes(o.value) ? "no" : ""}
                      onChange={(e) => {
                        setS((prev) => (prev ? { ...prev, marketingYes: toggled(prev.marketingYes, o.value, e.target.value === "yes"), marketingNo: toggled(prev.marketingNo, o.value, e.target.value === "no") } : prev));
                      }}
                    >
                      <option value="">Unknown</option>
                      <option value="yes">Yes, may be emailed</option>
                      <option value="no">No: never emailed</option>
                    </select>
                  </td>
                </tr>
              ))}
            </SimpleTable>
          )}
          {s.marketingProperty && (!marketingProp || marketingProp.options.length === 0) && (
            <>
              <label className="field">
                <span className="field-label">Answers meaning yes (one per line)</span>
                <textarea rows={2} value={s.marketingYes.join("\n")} onChange={(e) => set("marketingYes", splitValues(e.target.value))} />
              </label>
              <label className="field">
                <span className="field-label">Answers meaning no (one per line)</span>
                <textarea rows={2} value={s.marketingNo.join("\n")} onChange={(e) => set("marketingNo", splitValues(e.target.value))} />
              </label>
            </>
          )}
          <p className="muted">People who answer No are kept, marked "Marketing: No", and never sent to the email tool. A blank answer is unknown, as for the other sources.</p>

          <h2 className="section-title">Other fields</h2>
          <PropertySelect label="Birth date (contact property)" value={s.birthDateProperty} onChange={(v) => set("birthDateProperty", v)} properties={dateProps} none="None yet" />
          <PropertySelect label="Job title (kept for school program contacts only)" value={s.jobTitleProperty} onChange={(v) => set("jobTitleProperty", v)} properties={textProps} />

          <div className="dialog-actions">
            <button type="submit" className="button button-primary" disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </button>
            {save.isSuccess && !save.isPending && <span className="muted">Saved. The next ingest (:50 past the hour) uses it.</span>}
            {save.error && <span className="badge-none">{save.error.message}</span>}
          </div>

          {(c?.counts.length ?? 0) > 0 && (
            <>
              <h2 className="section-title">Last read</h2>
              <SimpleTable head={["", "Count#"]}>
                {c!.counts
                  .filter((x) => CRM_HUBSPOT_COUNT_LABELS[x.name])
                  .map((x) => (
                    <tr key={x.name}>
                      <td>{CRM_HUBSPOT_COUNT_LABELS[x.name]}</td>
                      <td className="num">{n(x.n)}</td>
                    </tr>
                  ))}
              </SimpleTable>
            </>
          )}
        </form>
      )}
    </Page>
  );
}
