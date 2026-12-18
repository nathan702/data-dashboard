import { Link, NavLink, Navigate, Outlet } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { useCustomersMe } from "../lib/customers";

/**
 * The CRM's own top bar: none of the dashboard's tabs. Only for people on the
 * customer access list (customers-api checks it again on every request).
 */
export function CrmLayout() {
  const { user, signOut } = useAuth();
  const me = useCustomersMe();
  if (me.isLoading) return <div className="loading">Loading…</div>;
  if (!me.data?.level) return <Navigate to="/" replace />;
  const admin = me.data.level === "admin";
  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">CRM</div>
        <nav className="nav" aria-label="CRM">
          <NavLink to="/crm" end>
            Search
          </NavLink>
          {admin && (
            <>
              <NavLink to="/crm/preview">Match preview</NavLink>
              <NavLink to="/crm/access">Access</NavLink>
              <NavLink to="/crm/settings">Settings</NavLink>
            </>
          )}
        </nav>
        <div className="user">
          <span className="muted user-email">{user?.email}</span>
          <Link to="/" className="button" title="Switch to the dashboard">
            Dashboard
          </Link>
          <button type="button" className="button button-ghost" title={user?.email ? `Signed in as ${user.email}` : undefined} onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </header>
      <main className="content">
        <Outlet />
      </main>
    </div>
  );
}
