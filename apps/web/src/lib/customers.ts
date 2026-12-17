import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CrmHouseholdDetail,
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
    // Contact details shouldn't linger in memory after the page is left.
    gcTime: 60_000,
    retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
  });
}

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
 * to the access log (its kind and count), so a result is kept for its minute
 * instead of being asked for again.
 */
export function useCrmSearch(q: string) {
  const { getToken, status } = useAuth();
  return useQuery({
    queryKey: ["customers", "search", q],
    queryFn: async () => call<CrmSearchResponse>(`${BASE}/search`, await getToken(), { method: "POST", body: { q } }),
    enabled: q.length > 0 && status === "signed_in",
    staleTime: Infinity,
    gcTime: 60_000,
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
