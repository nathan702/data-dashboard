/**
 * Two modes on one site: the Dashboard (at /) and the CRM (at /crm), each
 * with its own top bar. Right after signing in, people on the customer
 * access list choose one; everyone else goes straight to the Dashboard.
 */
const KEY = "chooseMode";

/** Set when the Sign in button is pressed, so the choice shows once per sign-in. */
export function markJustSignedIn() {
  try {
    sessionStorage.setItem(KEY, "1");
  } catch {
    /* private mode: no chooser, which is fine */
  }
}

/** True once after a sign-in; clears itself. */
export function takeJustSignedIn(): boolean {
  try {
    const v = sessionStorage.getItem(KEY) === "1";
    sessionStorage.removeItem(KEY);
    return v;
  } catch {
    return false;
  }
}
