import { Link, Navigate } from "react-router-dom";
import { useCustomersMe } from "../lib/customers";

/** Right after sign-in, for people on the customer access list: Dashboard or CRM. */
export function ChooseMode() {
  const me = useCustomersMe();
  if (me.isLoading) return <div className="loading">Loading…</div>;
  if (!me.data?.level) return <Navigate to="/" replace />;
  return (
    <main className="signin">
      <div className="signin-card">
        <h1>Open</h1>
        <Link to="/" className="button mode-choice">
          <strong>Dashboard</strong>
          <span className="muted">Sales, enrollments and reports</span>
        </Link>
        <Link to="/crm" className="button mode-choice">
          <strong>CRM</strong>
          <span className="muted">Families and customers</span>
        </Link>
        <p className="hint" style={{ margin: 0 }}>Switch any time with the button at the top right.</p>
      </div>
    </main>
  );
}
