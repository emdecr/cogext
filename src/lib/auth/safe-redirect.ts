// ============================================================================
// SAFE REDIRECT
// ============================================================================
//
// /login?redirect=<path> says where to go after login. That value comes from
// the URL, so anyone can craft a link with it. Sending the user there unchecked
// is an "open redirect": a link to OUR login page that lands on someone else's
// site, which could be a fake "wrong password, try again" form.
//
// So we only accept paths on this site, and fall back to the dashboard.
//
// Used by the login page (browser) and the proxy (Edge), so: no imports.
// ============================================================================

export const DEFAULT_REDIRECT = "/dashboard";

// A placeholder origin to resolve against. If the result has any other origin,
// the value pointed off-site.
const BASE = "http://internal.invalid";

// Going back to these would loop, or strand a logged-in user.
const BLOCKED = ["/login", "/register", "/nothing-to-see-here"];

export function safeRedirectPath(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith("/")) return DEFAULT_REDIRECT;

  let url: URL;
  try {
    // Let the URL parser decide instead of pattern-matching: it treats "//host",
    // "/\host" and "/<tab>/host" as other sites, exactly as browsers do.
    url = new URL(raw, BASE);
  } catch {
    return DEFAULT_REDIRECT;
  }
  if (url.origin !== BASE) return DEFAULT_REDIRECT;

  // "/.//host" stays on-site when parsed, but its path normalizes to "//host",
  // which would be off-site the next time it's resolved.
  if (url.pathname.startsWith("//")) return DEFAULT_REDIRECT;

  if (BLOCKED.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) {
    return DEFAULT_REDIRECT;
  }

  return url.pathname + url.search + url.hash;
}
