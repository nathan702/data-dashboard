import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AidRule,
  AidSettingsResponse,
  CrmAccessLogResponse,
  CrmAidResponse,
  CrmHouseholdDetail,
  CrmHubspotSettings,
  CrmHubspotSettingsResponse,
  CrmMoneyResponse,
  CrmNotesResponse,
  CrmRemovalsResponse,
  CrmRemoveResponse,
  CustomerAccessLevel,
  NoteTargetKind,
  RemovalReason,
  CrmPersonDetail,
  CrmSearchResponse,
  CustomerAccessList,
  CustomerAccessResponse,
  CustomersMeResponse,
  PreviewHouseholdDetail,
  PreviewListResponse,
  PreviewPersonDetail,
  PreviewSummary,
  PreviewView,
  CrmHubspotPreviewResponse,
  CrmHubspotSwitch,
  HubspotPreviewView,
} from "@dash/shared";
import { ApiError, call } from "./api";
import { useAuth } from "./auth";

/**
 * The customer database's own API (customers-api), at /customers-api on the
 * same site. It checks the customer access list itself; hiding the tab is
 * only a convenience.
 */
const BASE = "/customers-api";

function useCustomersApi<T>(ready: boolean, key: unknown[], path: string) {
  const { getToken, status } = useAuth();
  return useQuery({
    queryKey: ["customers", ...key],
    queryFn: async () => call<T>(`${BASE}${path}`, await getToken()),
    enabled: ready && status === "signed_in",
    placeholderData: keepPreviousData,
    // Each read is a BigQuery query and an access-log row, so switching tabs or
    // coming back to a person within 5 minutes shows what was fetched, and
    // contact details are dropped from memory 5 minutes after they're left.
    staleTime: KEEP_MS,
    gcTime: KEEP_MS,
    refetchOnWindowFocus: false,
    retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
  });
}

/** How long a page, tab or search result is kept and reused. */
const KEEP_MS = 5 * 60_000;

/** The signed-in person's level on the customer access list (null: not on it). */
export function useCustomersMe() {
  return useCustomersApi<CustomersMeResponse>(true, ["me"], "/me");
}

export function usePreviewSummary() {
  return useCustomersApi<PreviewSummary>(true, ["summary"], "/preview/summary");
}

export function usePreviewList(view: PreviewView, page: number, reason: string) {
  const qs = new URLSearchParams({ view, page: String(page), ...(reason ? { reason } : {}) });
  return useCustomersApi<PreviewListResponse>(true, ["list", view, page, reason], `/preview/list?${qs}`);
}

export function usePreviewPerson(id: string | undefined) {
  return useCustomersApi<PreviewPersonDetail>(!!id, ["person", id], `/preview/person/${encodeURIComponent(id ?? "")}`);
}

export function usePreviewHousehold(id: string | undefined) {
  return useCustomersApi<PreviewHouseholdDetail>(!!id, ["household", id], `/preview/household/${encodeURIComponent(id ?? "")}`);
}

/**
 * One search (viewers and up). The text goes in a POST body, never a URL, so
 * it isn't in request logs or the browser's history. Each search is written
 * to the access log (its kind and count), so a result is kept for 5 minutes
 * instead of being asked for again. While the next search runs, the last
 * one's list stays (dimmed); results are keyed by their text, so an older
 * search's answer never replaces a newer one's.
 */
export function useCrmSearch(q: string) {
  const { getToken, status } = useAuth();
  return useQuery({
    queryKey: ["customers", "search", q],
    queryFn: async ({ signal }) => call<CrmSearchResponse>(`${BASE}/search`, await getToken(), { method: "POST", body: { q }, signal }),
    enabled: q.length > 0 && status === "signed_in",
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: KEEP_MS,
    refetchOnWindowFocus: false,
    retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
  });
}

export function useCrmPerson(id: string | undefined) {
  return useCustomersApi<CrmPersonDetail>(!!id, ["crm-person", id], `/person/${encodeURIComponent(id ?? "")}`);
}

export function useCrmHousehold(id: string | undefined) {
  return useCustomersApi<CrmHouseholdDetail>(!!id, ["crm-household", id], `/household/${encodeURIComponent(id ?? "")}`);
}

export function useCustomerAccess() {
  return useCustomersApi<CustomerAccessResponse>(true, ["access"], "/access");
}

export function useSaveCustomerAccess() {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: CustomerAccessList) => call<CustomerAccessResponse>(`${BASE}/access`, await getToken(), { method: "PUT", body }),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: ["customers", "access"] }), qc.invalidateQueries({ queryKey: ["customers", "me"] })]),
  });
}

// ---- Notes, financial aid, removal (PR 8) ----

/** Notes and financial aid need the sensitive level; admins have it. */
export const canSeeSensitive = (level: CustomerAccessLevel | null | undefined) => level === "sensitive" || level === "admin";

/** Fetched only for sensitive people and admins; the API refuses everyone else. Opening them is logged. */
export function useCrmNotes(kind: NoteTargetKind, id: string | undefined, ready: boolean) {
  return useCustomersApi<CrmNotesResponse>(ready && !!id, ["notes", kind, id], `/notes/${kind}/${encodeURIComponent(id ?? "")}`);
}

function useNotesMutation<T>(fn: (token: string | null, arg: T) => Promise<unknown>) {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (arg: T) => fn(await getToken(), arg),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers", "notes"] }),
  });
}

export function useAddNote(kind: NoteTargetKind, id: string) {
  return useNotesMutation<string>((token, body) => call(`${BASE}/notes/${kind}/${encodeURIComponent(id)}`, token, { method: "POST", body: { body } }));
}
export function useEditNote() {
  return useNotesMutation<{ noteId: string; body: string }>((token, a) => call(`${BASE}/notes/${encodeURIComponent(a.noteId)}`, token, { method: "PUT", body: { body: a.body } }));
}
export function useDeleteNote() {
  return useNotesMutation<string>((token, noteId) => call(`${BASE}/notes/${encodeURIComponent(noteId)}`, token, { method: "DELETE" }));
}

export function useHouseholdAid(id: string | undefined, ready: boolean) {
  return useCustomersApi<CrmAidResponse>(ready && !!id, ["aid", id], `/household/${encodeURIComponent(id ?? "")}/aid`);
}

export function useAidSettings() {
  return useCustomersApi<AidSettingsResponse>(true, ["aid-settings"], "/settings/aid");
}

export function useSaveAidRules() {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (rules: AidRule[]) => call<{ rules: AidRule[] }>(`${BASE}/settings/aid`, await getToken(), { method: "PUT", body: { rules } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers", "aid-settings"] }),
  });
}

// ---- Settings → HubSpot (PR 10, admins) ----
export function useHubspotSettings() {
  return useCustomersApi<CrmHubspotSettingsResponse>(true, ["hubspot-settings"], "/settings/hubspot");
}

export function useSaveHubspotSettings() {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (settings: CrmHubspotSettings) => call<{ settings: CrmHubspotSettings }>(`${BASE}/settings/hubspot`, await getToken(), { method: "PUT", body: { settings } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers", "hubspot-settings"] }),
  });
}

/** PR 10b: Match preview → HubSpot, one list's page. */
export function useHubspotPreview(view: HubspotPreviewView, page: number) {
  const qs = new URLSearchParams({ view, page: String(page) });
  return useCustomersApi<CrmHubspotPreviewResponse>(true, ["hubspot-preview", view, page], `/preview/hubspot?${qs}`);
}

export function useSetHubspotSwitch() {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (on: boolean) => call<CrmHubspotSwitch>(`${BASE}/preview/hubspot/switch`, await getToken(), { method: "PUT", body: { on } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers", "hubspot-preview"] }),
  });
}

export function useRemovePerson(id: string) {
  const { getToken } = useAuth();
  return useMutation({
    mutationFn: async (reason: RemovalReason) => call<CrmRemoveResponse>(`${BASE}/person/${encodeURIComponent(id)}/remove`, await getToken(), { method: "POST", body: { reason } }),
  });
}

export function useRemovals() {
  return useCustomersApi<CrmRemovalsResponse>(true, ["removals"], "/removals");
}

export function useUndoRemoval() {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (removalId: string) => call<{ removalId: string }>(`${BASE}/removals/${encodeURIComponent(removalId)}/undo`, await getToken(), { method: "POST", body: {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers"] }),
  });
}

/** Money (PR 7b): admins only, fetched when the Money tab opens (logged as money_view). */
export function useCrmMoney(kind: NoteTargetKind, id: string | undefined, ready: boolean) {
  return useCustomersApi<CrmMoneyResponse>(ready && !!id, ["crm-money", kind, id], `/${kind}/${encodeURIComponent(id ?? "")}/money`);
}

/** Access → Access log (admins); opening it is itself logged. */
export function useAccessLog(email: string, action: string) {
  const qs = new URLSearchParams({ ...(email ? { email } : {}), ...(action ? { action } : {}) });
  return useCustomersApi<CrmAccessLogResponse>(true, ["access-log", email, action], `/access-log?${qs}`);
}
