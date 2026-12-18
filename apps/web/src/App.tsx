import { HubspotPreviewPage } from "./pages/CrmHubspotPreview";
import { MyNotifications } from "./pages/MyNotifications";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { Layout } from "./components/Layout";
import { ApiError, useMe } from "./lib/api";
import { useAuth } from "./lib/auth";
import { BusinessLinePage } from "./pages/BusinessLinePage";
import { CrmLayout } from "./components/CrmLayout";
import { ChooseMode } from "./pages/ChooseMode";
import { AccessPage, AdminOnlyCrm, CustomersHome, HouseholdPage, PersonPage, PreviewListPage } from "./pages/Customers";
import { CrmHouseholdPage, CrmPersonPage, SearchPage } from "./pages/Crm";
import { AccessLogPage, AidSettingsPage, RemovalsPage } from "./pages/CrmSensitive";
import { HubspotSettingsPage } from "./pages/CrmHubspotSettings";
import { useCustomersMe } from "./lib/customers";
import { takeJustSignedIn } from "./lib/mode";
import { useEffect } from "react";
import { Overview } from "./pages/Overview";
import { PlatformPage } from "./pages/PlatformPage";
import { ReportBuilder } from "./pages/ReportBuilder";
import { ReportsPage } from "./pages/ReportsPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SignIn } from "./pages/SignIn";
import { Status } from "./pages/Status";

/** Old per-platform links (/line/square) now live under Advanced. */
function LegacyLineRedirect() {
  const { line = "" } = useParams();
  const { search } = useLocation();
  return <Navigate to={`/advanced/platform/${line}${search}`} replace />;
}

function AdminOnly({ children }: { children: React.ReactNode }) {
  const me = useMe();
  if (!me.data) return null;
  return me.data.isAdmin ? <>{children}</> : <Navigate to="/" replace />;
}

/** The CRM was at /customers for its first deploy. */
function LegacyCustomersRedirect() {
  const { "*": rest = "" } = useParams();
  const { search } = useLocation();
  return <Navigate to={`/crm${rest ? `/${rest}` : ""}${search}`} replace />;
}

/** Right after signing in, people on the customer access list choose Dashboard or CRM. */
function useModeChoice(signedIn: boolean) {
  const crm = useCustomersMe();
  const navigate = useNavigate();
  const settled = !!crm.data || !!crm.error;
  useEffect(() => {
    // Read (and clear) the sign-in flag only once the access level is known.
    if (signedIn && settled && takeJustSignedIn() && crm.data?.level) navigate("/start", { replace: true });
  }, [signedIn, settled, crm.data, navigate]);
}

function Gate() {
  const { status } = useAuth();
  const me = useMe();
  useModeChoice(status === "signed_in");
  if (status === "loading") return <div className="loading">Loading…</div>;
  if (status === "signed_out") return <SignIn />;
  if (me.error instanceof ApiError && me.error.status === 403) return <SignIn message={me.error.message} />;
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Overview />} />
        <Route path="bl/:id" element={<BusinessLinePage />} />
        <Route path="line/:line" element={<LegacyLineRedirect />} />
        <Route path="status" element={<Navigate to="/advanced/status" replace />} />
        <Route path="reports" element={<ReportsPage />} />
        <Route path="reports/new" element={<ReportBuilder />} />
        <Route path="reports/:id" element={<ReportBuilder />} />
        <Route path="advanced/settings/:tab?" element={<SettingsPage />} />
        <Route path="me/notifications" element={<MyNotifications />} />
        <Route path="advanced/status" element={<AdminOnly><Status /></AdminOnly>} />
        <Route path="advanced/platform/:source" element={<AdminOnly><PlatformPage /></AdminOnly>} />
        <Route path="dashboard/*" element={<Navigate to="/" replace />} />
        <Route path="customers/*" element={<LegacyCustomersRedirect />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
      <Route path="start" element={<ChooseMode />} />
      <Route path="crm" element={<CrmLayout />}>
        <Route index element={<SearchPage />} />
        <Route path="person/:id" element={<CrmPersonPage />} />
        <Route path="household/:id" element={<CrmHouseholdPage />} />
        <Route path="preview" element={<AdminOnlyCrm><CustomersHome /></AdminOnlyCrm>} />
        <Route path="preview/person/:id" element={<AdminOnlyCrm><PersonPage /></AdminOnlyCrm>} />
        <Route path="preview/household/:id" element={<AdminOnlyCrm><HouseholdPage /></AdminOnlyCrm>} />
        <Route path="preview/hubspot" element={<AdminOnlyCrm><HubspotPreviewPage /></AdminOnlyCrm>} />
        <Route path="preview/:view" element={<AdminOnlyCrm><PreviewListPage /></AdminOnlyCrm>} />
        <Route path="access" element={<AdminOnlyCrm><AccessPage /></AdminOnlyCrm>} />
        <Route path="access/removals" element={<AdminOnlyCrm><RemovalsPage /></AdminOnlyCrm>} />
        <Route path="access/log" element={<AdminOnlyCrm><AccessLogPage /></AdminOnlyCrm>} />
        <Route path="settings" element={<Navigate to="/crm/settings/aid" replace />} />
        <Route path="settings/aid" element={<AdminOnlyCrm><AidSettingsPage /></AdminOnlyCrm>} />
        <Route path="settings/hubspot" element={<AdminOnlyCrm><HubspotSettingsPage /></AdminOnlyCrm>} />
        <Route path="*" element={<Navigate to="/crm" replace />} />
      </Route>
    </Routes>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Gate />
    </BrowserRouter>
  );
}
