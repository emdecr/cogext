// @vitest-environment node
// ============================================================================
// PROXY (auth middleware) — UNIT TESTS
// ============================================================================
//
// The proxy is the gate in front of every non-static, non-API route. Its
// allow/deny logic is security-relevant and easy to get subtly wrong, yet
// nothing exercised it. These tests drive the real proxy() with real
// NextRequest objects and real jose-signed cookies, covering every branch:
//
//   Unauthenticated:
//     - protected path            → redirect to /nothing-to-see-here
//     - /login, /nothing-to-see-here → pass through (public)
//     - /register                 → public ONLY when ALLOW_REGISTRATION=true
//     - tampered/invalid cookie   → treated as unauthenticated
//   Authenticated:
//     - /login                    → bounce to its safe ?redirect= path, or /dashboard
//     - /register                 → bounce to /dashboard
//     - any other path            → pass through
//     - active session            → renewed daily, up to the cap since login
//
// Session cookies are verified inside the proxy with jose, and getJwtSecret /
// ALLOW_REGISTRATION are read at request time, so we set them per test rather
// than at module load.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// jwt.ts reads JWT_SECRET at module load, so it has to be set before the
// imports below. Same literal as TEST_JWT_SECRET (see auth-helpers.ts).
vi.hoisted(() => {
  process.env.JWT_SECRET = "test-jwt-secret-please-change-0123456789";
});


import { jwtVerify, SignJWT } from "jose";

import { proxy } from "@/proxy";
import {
  SESSION_COOKIE as COOKIE_NAME,
  SESSION_MAX_SECONDS,
  SESSION_TTL_SECONDS,
} from "@/lib/auth/session-cookie";
import { verifyToken } from "@/lib/auth/jwt";
import { TEST_JWT_SECRET, signSession, testSecretBytes } from "@/test/auth-helpers";

beforeAll(() => {
  // proxy reads JWT_SECRET at request time, so setting it here is enough.
  process.env.JWT_SECRET = TEST_JWT_SECRET;
});

afterEach(() => {
  // ALLOW_REGISTRATION is opt-in per test; never leak it across tests.
  delete process.env.ALLOW_REGISTRATION;
});

function request(
  pathname: string,
  cookie?: string,
  method = "GET"
): NextRequest {
  const headers = new Headers();
  if (cookie !== undefined) headers.set("cookie", `${COOKIE_NAME}=${cookie}`);
  return new NextRequest(new URL(`http://localhost${pathname}`), {
    headers,
    method,
  });
}

// A response is a redirect if it carries a Location header; "next()" (pass
// through) carries none.
function redirectLocation(res: Response): string | null {
  return res.headers.get("location");
}

describe("proxy — unauthenticated", () => {
  it("redirects a protected path to /nothing-to-see-here", async () => {
    const res = await proxy(request("/dashboard"));
    expect(redirectLocation(res)).toMatch(/\/nothing-to-see-here$/);
  });

  it("lets /login through", async () => {
    const res = await proxy(request("/login"));
    expect(redirectLocation(res)).toBeNull();
  });

  it("lets /nothing-to-see-here through (or the redirect would loop)", async () => {
    const res = await proxy(request("/nothing-to-see-here"));
    expect(redirectLocation(res)).toBeNull();
  });

  it("lets /register through only when ALLOW_REGISTRATION=true", async () => {
    process.env.ALLOW_REGISTRATION = "true";
    const open = await proxy(request("/register"));
    expect(redirectLocation(open)).toBeNull();
  });

  it("redirects /register when registration is closed", async () => {
    // ALLOW_REGISTRATION unset (afterEach cleared it).
    const res = await proxy(request("/register"));
    expect(redirectLocation(res)).toMatch(/\/nothing-to-see-here$/);
  });

  it("treats a tampered cookie as unauthenticated", async () => {
    const token = await signSession();
    // Flip the FIRST signature character, not the last. An HS256 signature is
    // 32 bytes = 43 base64url chars, and the last char only carries 4 data
    // bits (the low 2 are padding): A/B/C/D decode to the same bytes, so
    // swapping the last char left ~1 in 16 tokens still valid — a flaky test.
    // Every other char carries 6 data bits, so changing it always breaks the
    // signature.
    const [header, payload, signature] = token.split(".");
    const flipped = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    const tampered = `${header}.${payload}.${flipped}`;
    const res = await proxy(request("/dashboard", tampered));
    expect(redirectLocation(res)).toMatch(/\/nothing-to-see-here$/);
  });
});

describe("proxy — authenticated", () => {
  it("lets a protected path through with a valid session", async () => {
    const res = await proxy(request("/dashboard", await signSession()));
    expect(redirectLocation(res)).toBeNull();
  });

  it("bounces an authenticated user off /login to /dashboard", async () => {
    const res = await proxy(request("/login", await signSession()));
    expect(redirectLocation(res)).toMatch(/\/dashboard$/);
  });

  it("bounces an authenticated user off /register to /dashboard", async () => {
    const res = await proxy(request("/register", await signSession()));
    expect(redirectLocation(res)).toMatch(/\/dashboard$/);
  });
});

describe("proxy — home screen app entry (/login?redirect=)", () => {
  it("sends a logged-in user to the redirect path", async () => {
    const res = await proxy(
      request("/login?redirect=/quick", await signSession())
    );
    expect(redirectLocation(res)).toBe("http://localhost/quick");
  });

  it("ignores an off-site redirect", async () => {
    const res = await proxy(
      request("/login?redirect=//evil.example", await signSession())
    );
    expect(redirectLocation(res)).toBe("http://localhost/dashboard");
  });

  it("shows the login page when logged out", async () => {
    const res = await proxy(request("/login?redirect=/quick"));
    expect(redirectLocation(res)).toBeNull();
  });

  it("still sends a logged-out /quick to the dead end", async () => {
    const res = await proxy(request("/quick"));
    expect(redirectLocation(res)).toMatch(/\/nothing-to-see-here$/);
  });
});

describe("proxy — session renewal", () => {
  const DAY = 24 * 60 * 60;
  const now = () => Math.floor(Date.now() / 1000);

  // A token issued `age` seconds ago, for a login `loginAge` seconds ago.
  function token(age: number, loginAge?: number, ttl = SESSION_TTL_SECONDS) {
    const claims: Record<string, unknown> = { userId: "user-1" };
    if (loginAge !== undefined) claims.loginAt = now() - loginAge;
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt(now() - age)
      .setExpirationTime(now() - age + ttl)
      .sign(testSecretBytes);
  }

  it("leaves a token less than a day old alone", async () => {
    const res = await proxy(request("/quick", await token(DAY / 2, DAY / 2)));
    expect(res.cookies.get(COOKIE_NAME)).toBeUndefined();
  });

  it("re-issues an older token for another full term, keeping loginAt", async () => {
    const res = await proxy(request("/quick", await token(2 * DAY, 10 * DAY)));
    const cookie = res.cookies.get(COOKIE_NAME);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });

    const { payload } = await jwtVerify(cookie!.value, testSecretBytes);
    expect(payload.userId).toBe("user-1");
    expect(payload.loginAt).toBeCloseTo(now() - 10 * DAY, -1);
    expect(payload.exp).toBeCloseTo(now() + SESSION_TTL_SECONDS, -1);
    // The rest of the app verifies with jsonwebtoken, not jose.
    expect(verifyToken(cookie!.value)?.userId).toBe("user-1");
  });

  it("renews when opening the app through /login?redirect=/quick", async () => {
    const res = await proxy(
      request("/login?redirect=/quick", await token(2 * DAY, 2 * DAY))
    );
    expect(redirectLocation(res)).toBe("http://localhost/quick");
    expect(res.cookies.get(COOKIE_NAME)).toBeDefined();
  });

  it("never extends past the cap since login", async () => {
    const loginAge = SESSION_MAX_SECONDS - 5 * DAY;
    // Expires in 1 day, and the cap is 5 days away: gets those 5, not 30.
    const res = await proxy(
      request("/quick", await token(2 * DAY, loginAge, 3 * DAY))
    );
    const { payload } = await jwtVerify(
      res.cookies.get(COOKIE_NAME)!.value,
      testSecretBytes
    );
    expect(payload.exp).toBeCloseTo(now() + 5 * DAY, -1);
  });

  it("stops renewing once the token already runs to the cap", async () => {
    const res = await proxy(
      request("/quick", await token(2 * DAY, SESSION_MAX_SECONDS - DAY, 3 * DAY))
    );
    expect(res.cookies.get(COOKIE_NAME)).toBeUndefined();
  });

  it("renews a token from before loginAt existed, counting from iat", async () => {
    const res = await proxy(request("/quick", await token(3 * DAY)));
    const { payload } = await jwtVerify(
      res.cookies.get(COOKIE_NAME)!.value,
      testSecretBytes
    );
    expect(payload.loginAt).toBeCloseTo(now() - 3 * DAY, -1);
  });

  it("doesn't renew on POST, which would undo a logout", async () => {
    const res = await proxy(
      request("/dashboard", await token(2 * DAY, 2 * DAY), "POST")
    );
    expect(res.cookies.get(COOKIE_NAME)).toBeUndefined();
  });
});
