// ============================================================================
// SESSION MANAGEMENT (Cookie Handling)
// ============================================================================
//
// This file manages the auth cookie — the bridge between the JWT we
// create and the browser that stores it.
//
// Why cookies (not localStorage)?
//   - Cookies are sent AUTOMATICALLY with every request. No client-side
//     code needed to attach them.
//   - HTTP-only cookies can't be accessed by JavaScript. This protects
//     against XSS attacks (if malicious JS gets injected into your page,
//     it can't steal the token from localStorage, but it CAN'T read
//     HTTP-only cookies).
//   - Cookies work with server-side rendering (SSR). localStorage is
//     only available in the browser, so server components can't read it.
//     Cookies are sent with the HTTP request, so the server has them.
//
// Cookie settings explained:
//   httpOnly: true   — JavaScript can't read it (XSS protection)
//   secure: true     — only sent over HTTPS (prevents interception)
//   sameSite: "lax"  — only sent for same-site requests + top-level
//                       navigations (CSRF protection). "strict" would
//                       break links from other sites to your app.
//   path: "/"        — cookie is available on all routes
//   maxAge: seconds  — when the cookie expires (browser deletes it)
// ============================================================================

import { cookies } from "next/headers";
import { createToken, verifyToken, type JwtPayload } from "./jwt";
import { logAuthEventFromHeaders } from "./auth-log";
import {
  SESSION_COOKIE,
  SESSION_COOKIE_OPTIONS,
  SESSION_TTL_SECONDS,
} from "./session-cookie";

// Cookie name, lifetime and settings live in session-cookie.ts, because the
// proxy needs them too and can't import this file.

/**
 * Create a session for a user — generates a JWT and sets it as a cookie.
 * Call this after successful login or registration.
 *
 * @example
 *   await setSession(user.id);
 *   // Browser now has the auth cookie — user is "logged in"
 */
export async function setSession(userId: string): Promise<void> {
  const token = createToken({ userId });

  // next/headers cookies() is async in Next.js 15+.
  // It provides access to the request's cookies in server components,
  // server actions, and route handlers.
  const cookieStore = await cookies();

  // maxAge (when the BROWSER drops the cookie) matches the token's own expiry
  // (when the SERVER rejects it), so the cookie never outlives the token.
  cookieStore.set(SESSION_COOKIE, token, {
    ...SESSION_COOKIE_OPTIONS,
    maxAge: SESSION_TTL_SECONDS,
  });
}

/**
 * Read the current session from the cookie.
 * Returns the JWT payload (with userId) if valid, or null if
 * there's no cookie or the token is invalid/expired.
 *
 * @example
 *   const session = await getSession();
 *   if (!session) redirect("/login");
 *   // session.userId is available
 */
export async function getSession(): Promise<JwtPayload | null> {
  const cookieStore = await cookies();
  const cookie = cookieStore.get(SESSION_COOKIE);

  // No cookie = not logged in.
  if (!cookie?.value) return null;

  // Verify the JWT inside the cookie.
  // Returns null if expired, tampered with, or malformed.
  return verifyToken(cookie.value);
}

/**
 * Clear the session cookie — logs the user out.
 * The browser deletes the cookie, so subsequent requests
 * won't have a token, and middleware will redirect to login.
 *
 * @example
 *   await clearSession();
 *   redirect("/login");
 */
export async function clearSession(): Promise<void> {
  const cookieStore = await cookies();

  // Capture who's logging out — read the (still-present) cookie before we
  // delete it so the auth log has a userId. Best-effort; logAuthEvent* never
  // throws, so this can't block logout.
  const cookie = cookieStore.get(SESSION_COOKIE);
  if (cookie?.value) {
    const payload = verifyToken(cookie.value);
    if (payload) {
      await logAuthEventFromHeaders("logout", { userId: payload.userId });
    }
  }

  // .delete() tells the browser to remove the cookie.
  // Under the hood, it sets the cookie with maxAge=0.
  cookieStore.delete(SESSION_COOKIE);
}
