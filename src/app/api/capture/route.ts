// ============================================================================
// POST /api/capture — save from an Apple Shortcut
// ============================================================================
//
// CRUD normally goes through server actions, but a Shortcut can only make plain
// HTTP requests. It sends `Authorization: Bearer <device key>` and a small JSON
// body (see src/lib/capture.ts), and always gets back { ok, message }, so it can
// show or speak `message` whatever happened.
//
// SECURITY
//   - The device key is the only way in. The proxy doesn't run on /api, and the
//     session cookie is ignored here, so this handler is the whole check.
//   - Save-only. Nothing about existing records ever comes back.
//   - Rate-limited per key and, for bad keys, per IP.
//   - No CSRF risk: a browser can't attach this header cross-site without a CORS
//     preflight, which this route doesn't answer.
// ============================================================================

import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { logAuthEvent } from "@/lib/auth/auth-log";
import { parseCapture } from "@/lib/capture";
import { checkDeviceKey, parseBearer } from "@/lib/device-keys";
import { logger } from "@/lib/logger";
import { linkRecord } from "@/lib/quick-capture";
import {
  badDeviceKeyLimiter,
  captureLimiter,
  getClientIp,
  type RateLimitResult,
} from "@/lib/rate-limit";
import { saveRecord } from "@/lib/records/save-record";
import { lookUpUrlMetadata } from "@/lib/url-metadata-fetch";

// Room for the longest text we accept (100,000 characters, several bytes each
// in some scripts) without letting a request fill memory.
const MAX_BODY_BYTES = 512 * 1024;

function reply(status: number, message: string, headers?: HeadersInit) {
  return NextResponse.json({ ok: status < 400, message }, { status, headers });
}

function tooMany(message: string, rl: RateLimitResult) {
  const seconds = Math.max(1, rl.reset - Math.floor(Date.now() / 1000));
  return reply(429, message, { "Retry-After": String(seconds) });
}

// Read the body, giving up as soon as it's too big. Content-Length can't be
// relied on: it may be missing or wrong. Returns null if over the limit.
async function readBody(request: NextRequest): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST(request: NextRequest) {
  try {
    // ---- 1. The key ----
    const key = parseBearer(request.headers.get("authorization"));
    const device = key ? await checkDeviceKey(key) : null;
    if (!device) {
      // Past the limit, stop writing log rows too.
      const rl = badDeviceKeyLimiter(getClientIp(request));
      if (!rl.success) return tooMany("Too many tries. Wait a few minutes.", rl);
      await logAuthEvent(request, "capture_rejected");
      return reply(
        401,
        "That device key doesn't work. Make a new one on CogExt's Devices page.",
      );
    }

    const rl = captureLimiter(device.id);
    if (!rl.success) {
      return tooMany("That's a lot of saves. Try again within the hour.", rl);
    }

    // ---- 2. The body ----
    const raw = await readBody(request);
    if (raw === null) return reply(413, "That's too long to save.");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return reply(400, "Send a JSON dictionary with text or a url.");
    }
    const parsed = parseCapture(body);
    if (!parsed.ok) return reply(400, parsed.message);
    const { capture } = parsed;

    // ---- 3. Save ----
    const input =
      capture.kind === "link"
        ? {
            ...linkRecord(
              capture.url,
              await lookUpUrlMetadata(capture.url),
              capture.comment,
            ),
            sourceAuthor: capture.author,
          }
        : capture.record;

    const result = await saveRecord(device.userId, input);
    if (!result.success) {
      // fieldErrors means the input was refused; without it, the save failed.
      const fieldError = Object.values(result.fieldErrors ?? {}).flat()[0];
      return fieldError
        ? reply(400, `${fieldError}.`)
        : reply(500, "CogExt couldn't save that. Try again.");
    }

    revalidatePath("/dashboard");
    return reply(
      201,
      input.type === "link"
        ? input.title
          ? `Link saved: ${input.title}`
          : "Link saved."
        : input.type === "quote"
          ? "Quote saved."
          : "Note saved.",
    );
  } catch (error) {
    logger.error("Capture failed", { error });
    return reply(500, "CogExt couldn't save that. Try again.");
  }
}
