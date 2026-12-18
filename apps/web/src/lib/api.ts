import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { encodeEnrollmentFilters, encodeFilters } from "@dash/shared";
import type {
  BusinessLine,
  FareharborDaysResponse,
  HubspotDealsResponse,
  HubspotProgramsResponse,
  HubspotProperty,
  AssignmentsResponse,
  CampLineItem,
  CampminderExtras,
  CampminderFinanceSummary,
  CamperTuitionResponse,
  RegistrationPaceResponse,
  ReturningResponse,
  AssignmentUpdate,
  BusinessLineOrUnassigned,
  ComparisonMode,
  EnrollmentBreakdownResponse,
  EnrollmentDimension,
  EnrollmentFilters,
  EnrollmentMapResponse,
  EnrollmentSeason,
  EnrollmentSummaryResponse,
  InventoryResponse,
  MeResponse,
  Preferences,
  RetailBreakdownResponse,
  RetailDimension,
  RetailFilters,
  RetailKpiResponse,
  RetailSource,
  RevenueQuery,
  ProgramFamilySettings,
  ResolvedSchool,
  ResolvedSpelling,
  SchoolAction,
  SchoolReviewItem,
  ReportResult,
  ReportSpec,
  RevenueSummaryResponse,
  SavedReport,
  SavedReportInput,
  SeasonSettings,
  SourceFreshness,
  TargetProgressResponse,
  TargetSettings,
  TargetsOverviewResponse,
  MyNotificationsResponse,
  NotificationSettings,
} from "@dash/shared";
import { useAuth } from "./auth";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function call<T>(path: string, token: string | null, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? "GET",
    signal: init.signal,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

function useApi<T>(key: unknown[], path: string, opts: { refetchInterval?: number } = {}) {
  return useApiWhen<T>(true, key, path, opts);
}

function useApiWhen<T>(ready: boolean, key: unknown[], path: string, opts: { refetchInterval?: number } = {}) {
  const { getToken, status } = useAuth();
  return useQuery({
    queryKey: key,
    queryFn: async () => call<T>(path, await getToken()),
    enabled: ready && status === "signed_in",
    // Keep showing the previous numbers while new ones load (no flashing).
    placeholderData: keepPreviousData,
    refetchInterval: opts.refetchInterval,
    retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
  });
}

/** A POST that only reads (report runs): cached like a GET, keyed by its body. */
function usePostQuery<T>(ready: boolean, key: unknown[], path: string, body: unknown) {
  const { getToken, status } = useAuth();
  return useQuery({
    queryKey: key,
    queryFn: async () => call<T>(path, await getToken(), { method: "POST", body }),
    enabled: ready && status === "signed_in",
    placeholderData: keepPreviousData,
    retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
  });
}

function useApiMutation<TBody, TResult>(path: string, invalidate: unknown[][]) {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: TBody) => call<TResult>(path, await getToken(), { method: "PUT", body }),
    onSuccess: () => Promise.all(invalidate.map((key) => qc.invalidateQueries({ queryKey: key }))),
  });
}

export function useSeasonSettings() {
  return useApi<SeasonSettings>(["season-settings"], "/api/settings/seasons", { refetchInterval: 10 * 60_000 });
}

export function useSaveSeasonSettings() {
  return useApiMutation<SeasonSettings, SeasonSettings>("/api/settings/seasons", [
    ["season-settings"],
    ["target-progress"],
    ["revenue"],
    ["enrollment-summary"],
    ["registration-pace"],
    ["returning-families"],
    ["camper-tuition"],
    ["fareharbor-days"],
    ["hubspot-programs"],
  ]);
}

export function useTargetSettings() {
  return useApi<TargetSettings>(["target-settings"], "/api/settings/targets");
}

export function useSaveTargetSettings() {
  return useApiMutation<TargetSettings, TargetSettings>("/api/settings/targets", [["target-settings"], ["target-progress"]]);
}

export function useTargetProgress(businessLine: BusinessLine, season: number | undefined) {
  const qs = retailQs({ businessLine, season: season ? String(season) : undefined });
  return useApi<TargetProgressResponse>(["target-progress", qs], `/api/targets/progress?${qs}`, { refetchInterval: 10 * 60_000 });
}

export function useTargetsOverview() {
  return useApi<TargetsOverviewResponse>(["target-progress", "overview"], "/api/targets/overview", { refetchInterval: 10 * 60_000 });
}

export function useMyNotifications() {
  return useApi<MyNotificationsResponse>(["my-notifications"], "/api/me/notifications");
}

export function useSaveMyNotifications() {
  return useApiMutation<NotificationSettings, NotificationSettings>("/api/me/notifications", [["my-notifications"]]);
}

/** Sends this person a test digest now; the result says whether it was delivered. */
export function useSendTestNotification() {
  const { getToken } = useAuth();
  return useMutation({
    mutationFn: async () => {
      const token = await getToken();
      const res = await fetch("/api/me/notifications/test", { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} });
      return ((await res.json().catch(() => ({}))) as { result?: string }).result ?? `error ${res.status}`;
    },
  });
}

export function useMe() {
  return useApi<MeResponse>(["me"], "/api/me");
}

export function usePreferences() {
  return useApi<Preferences>(["preferences"], "/api/me/preferences");
}

export function useSavePreferences() {
  return useApiMutation<Preferences, Preferences>("/api/me/preferences", [["preferences"]]);
}

export function useFreshness() {
  return useApi<{ sources: SourceFreshness[] }>(["freshness"], "/api/freshness", { refetchInterval: 30_000 });
}

export function revenueParams(q: RevenueQuery): string {
  const p = new URLSearchParams({
    start: q.start,
    end: q.end,
    basis: q.basis,
    measure: q.measure,
    granularity: q.granularity,
    compare: q.compare,
    groupBy: q.groupBy,
  });
  if (q.businessLines?.length) p.set("businessLines", q.businessLines.join(","));
  if (q.sources?.length) p.set("sources", q.sources.join(","));
  return p.toString();
}

export function useRevenueSummary(q: RevenueQuery) {
  const qs = revenueParams(q);
  // Re-poll every minute so "live" sources update without a reload.
  return useApi<RevenueSummaryResponse>(["revenue", qs], `/api/revenue/summary?${qs}`, { refetchInterval: 60_000 });
}

type RetailScope = { start: string; end: string; businessLine?: BusinessLineOrUnassigned; filters?: RetailFilters };

function retailQs(q: Record<string, string | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
  return p.toString();
}

export function useHubspotPrograms(businessLine: BusinessLine, season: number | undefined) {
  const qs = retailQs({ businessLine, season: season ? String(season) : undefined });
  return useApi<HubspotProgramsResponse>(["hubspot-programs", qs], `/api/hubspot/programs?${qs}`, { refetchInterval: 10 * 60_000 });
}

export function useCampItems() {
  return useApi<{ items: CampLineItem[]; extras: string[]; automatic: boolean }>(["camp-items"], "/api/campminder/camp-items");
}

export function useHubspotProperties() {
  return useApi<{ properties: HubspotProperty[] }>(["hubspot-properties"], "/api/hubspot/properties");
}

export function useHubspotDeals(businessLine: BusinessLine) {
  return useApi<HubspotDealsResponse>(["hubspot-deals", businessLine], `/api/hubspot/deals?businessLine=${businessLine}`, { refetchInterval: 5 * 60_000 });
}

export function useFareharborDays(businessLine: BusinessLine, season: number | undefined) {
  const qs = retailQs({ businessLine, season: season ? String(season) : undefined });
  return useApi<FareharborDaysResponse>(["fareharbor-days", qs], `/api/fareharbor/days?${qs}`, { refetchInterval: 10 * 60_000 });
}

export function useRetailKpis(source: RetailSource, q: RetailScope & { compare: ComparisonMode }) {
  const qs = retailQs({ ...q, filters: encodeFilters(q.filters ?? {}) });
  return useApi<RetailKpiResponse>(["retail-kpis", source, qs], `/api/retail/${source}/kpis?${qs}`, { refetchInterval: 60_000 });
}

export function useRetailBreakdown(source: RetailSource, q: RetailScope & { dimension: RetailDimension }) {
  const qs = retailQs({ ...q, filters: encodeFilters(q.filters ?? {}) });
  return useApi<RetailBreakdownResponse>(["retail-breakdown", source, qs], `/api/retail/${source}/breakdown?${qs}`, {
    refetchInterval: 60_000,
  });
}

export function useShopifyInventory() {
  return useApi<InventoryResponse>(["shopify-inventory"], "/api/shopify/inventory", { refetchInterval: 5 * 60_000 });
}

export function useAssignments() {
  return useApi<AssignmentsResponse>(["assignments"], "/api/assignments", { refetchInterval: 60_000 });
}

export function useSaveAssignments() {
  return useApiMutation<AssignmentUpdate, { ok: true; saved: number }>("/api/assignments", [
    ["assignments"],
    ["revenue"],
    ["retail-kpis"],
    ["retail-breakdown"],
    ["enrollment-seasons"],
    ["enrollment-summary"],
    ["enrollment-breakdown"],
    ["enrollment-map"],
  ]);
}

export function useEnrollmentSeasons(businessLine?: BusinessLineOrUnassigned) {
  const qs = retailQs({ businessLine });
  return useApi<{ seasons: EnrollmentSeason[] }>(["enrollment-seasons", qs], `/api/campminder/seasons?${qs}`, { refetchInterval: 10 * 60_000 });
}

type EnrollmentScope = { season: number | undefined; businessLine?: BusinessLineOrUnassigned; filters?: EnrollmentFilters };
const enrollmentQs = (q: EnrollmentScope, extra: Record<string, string> = {}) =>
  retailQs({ season: q.season ? String(q.season) : undefined, businessLine: q.businessLine, filters: encodeEnrollmentFilters(q.filters ?? {}), ...extra });

export function useEnrollmentSummary(q: EnrollmentScope) {
  const qs = enrollmentQs(q);
  return useApiWhen<EnrollmentSummaryResponse>(!!q.season, ["enrollment-summary", qs], `/api/campminder/summary?${qs}`);
}

export function useRegistrationPace(q: Omit<EnrollmentScope, "season">) {
  const qs = enrollmentQs({ ...q, season: undefined });
  return useApi<RegistrationPaceResponse>(["registration-pace", qs], `/api/campminder/registration-pace?${qs}`);
}

/** Returning families (Camp): the season shown (default: the one whose registration is next or under way) and the two before. */
export function useReturningFamilies(season: number | undefined) {
  const qs = season ? `season=${season}` : "";
  return useApi<ReturningResponse>(["returning-families", qs], `/api/campminder/returning?${qs}`, { refetchInterval: 10 * 60_000 });
}

/** Net tuition per camper (and per camper-week), against last season at the same point. */
export function useCamperTuition(q: EnrollmentScope) {
  const qs = enrollmentQs(q);
  return useApiWhen<CamperTuitionResponse>(!!q.season, ["camper-tuition", qs], `/api/campminder/per-camper?${qs}`);
}

export function useCampminderFinance(q: EnrollmentScope) {
  const qs = enrollmentQs(q);
  return useApiWhen<CampminderFinanceSummary>(!!q.season, ["campminder-finance", qs], `/api/campminder/finance?${qs}`);
}

export function useCampminderExtras(q: { season: number | undefined; businessLine?: EnrollmentScope["businessLine"] }) {
  const qs = retailQs({ season: q.season ? String(q.season) : undefined, businessLine: q.businessLine });
  return useApiWhen<CampminderExtras>(!!q.season, ["campminder-extras", qs], `/api/campminder/extras?${qs}`);
}

export function useEnrollmentBreakdown(q: EnrollmentScope & { dimension: EnrollmentDimension }) {
  const qs = enrollmentQs(q, { dimension: q.dimension });
  return useApiWhen<EnrollmentBreakdownResponse>(!!q.season, ["enrollment-breakdown", qs], `/api/campminder/breakdown?${qs}`);
}

export function useEnrollmentMap(q: EnrollmentScope) {
  const qs = enrollmentQs(q);
  return useApiWhen<EnrollmentMapResponse>(!!q.season, ["enrollment-map", qs], `/api/campminder/map?${qs}`);
}

// ---- Report builder ----
export type ReportListItem = SavedReport & { canEdit: boolean };

export function useReports() {
  return useApi<{ reports: ReportListItem[] }>(["reports"], "/api/reports");
}

export function useSavedReport(id: string | undefined) {
  return useApiWhen<ReportListItem>(!!id, ["report", id], `/api/reports/${id}`);
}

export function useRunReport(spec: ReportSpec | null) {
  return usePostQuery<ReportResult>(!!spec, ["report-run", JSON.stringify(spec)], "/api/reports/run", { spec });
}

export function useReportValues(spec: ReportSpec, field: string | null) {
  return usePostQuery<{ field: string; values: Array<{ value: string; count: number }>; truncated: boolean }>(
    !!field,
    ["report-values", JSON.stringify(spec), field],
    "/api/reports/values",
    { spec, field },
  );
}

export function useReportMutations() {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: ["reports"] });
  return {
    create: useMutation({
      mutationFn: async (body: SavedReportInput) => call<ReportListItem>("/api/reports", await getToken(), { method: "POST", body }),
      onSuccess: done,
    }),
    update: useMutation({
      mutationFn: async ({ id, body }: { id: string; body: SavedReportInput }) =>
        call<ReportListItem>(`/api/reports/${id}`, await getToken(), { method: "PUT", body }),
      onSuccess: (r) => Promise.all([done(), qc.invalidateQueries({ queryKey: ["report", r.id] })]),
    }),
    remove: useMutation({
      mutationFn: async (id: string) => call<{ ok: true }>(`/api/reports/${id}`, await getToken(), { method: "DELETE" }),
      onSuccess: done,
    }),
  };
}

export type ProgramFamilyRow = { program: string; enrollments: number; family: string; branch: string | null; origin: "explicit" | "draft" };

export function useProgramFamilies() {
  return useApi<ProgramFamilySettings & { programs: ProgramFamilyRow[] }>(["program-families"], "/api/settings/program-families");
}

export function useSaveProgramFamilies() {
  return useApiMutation<ProgramFamilySettings, ProgramFamilySettings>("/api/settings/program-families", [
    ["program-families"],
    ["report-run"],
    ["report-values"],
  ]);
}

export type SchoolsResponse = {
  schools: ResolvedSchool[];
  review: SchoolReviewItem[];
  notSchools: ResolvedSpelling[];
  /** Schools in the official directory (0 until it's loaded). */
  officialCount: number;
};

export function useSchools() {
  return useApi<SchoolsResponse>(["schools"], "/api/settings/schools");
}

export type SchoolSearchResult = { id: string; name: string; level: string; city: string | null; state: string | null; type: string | null };

/** Official and added schools matching what's typed (two letters or more). */
export function useSchoolSearch(q: string) {
  const term = q.trim();
  return useApiWhen<{ results: SchoolSearchResult[] }>(term.length >= 2, ["school-search", term], `/api/settings/schools/search?q=${encodeURIComponent(term)}`);
}

/** One change on Settings → Schools; everything that shows schools refreshes. */
export function useSchoolAction() {
  const { getToken } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (action: SchoolAction) => call<{ ok: true }>("/api/settings/schools/actions", await getToken(), { method: "POST", body: action }),
    onSuccess: () =>
      Promise.all(
        [["schools"], ["school-search"], ["report-run"], ["report-values"], ["enrollment-summary"], ["enrollment-breakdown"], ["enrollment-map"]].map((key) =>
          qc.invalidateQueries({ queryKey: key }),
        ),
      ),
  });
}
