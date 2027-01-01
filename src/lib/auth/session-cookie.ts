// ============================================================================
// SESSION COOKIE: SHARED CONSTANTS
// ============================================================================
//
// Session name, lifetimes and cookie settings, shared by the code that issues
// sessions (session.ts, jwt.ts) and the proxy, which renews them.
//
// Why its own file with zero imports: the proxy runs on the Edge Runtime, so it
// can't import session.ts (next/headers) or jwt.ts (jsonwebtoken, Node only).
// ============================================================================

export const SESSION_COOKIE = "cogext-session";

const DAY = 24 * 60 * 60; // seconds

// How long a session lasts without being used. It slides: page loads push the
// expiry forward, so you only log in again after 30 days away.
export const SESSION_TTL_SECONDS = 30 * DAY;

// Hard limit from the moment you logged in, however active you are. Our JWTs
// are stateless, so one stolen cookie can't be revoked on its own (only by
// rotating JWT_SECRET, which logs everyone out). Without this cap, whoever held
// it could keep renewing it forever.
export const SESSION_MAX_SECONDS = 180 * DAY;

// Don't re-issue on every page load, just once the token is a day old.
export const SESSION_RENEW_AFTER_SECONDS = DAY;

// httpOnly: JavaScript can't read it. secure: HTTPS only (off in dev, which is
// plain HTTP). sameSite "lax": not sent on cross-site POSTs.
export const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
};
