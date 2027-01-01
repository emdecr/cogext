// ============================================================================
// POST /api/capture — save from an Apple Shortcut
// ============================================================================
//
// CRUD normally goes through server actions, but a Shortcut can only make plain
// HTTP requests. It sends `Authorization: Bearer <device key>` and a small JSON
// body, or a form with a photo (see src/lib/capture.ts), and always gets back { ok, message }, so it can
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
import { parseCapture, parsePhotoFields } from "@/lib/capture";
import { checkDeviceKey, parseBearer } from "@/lib/device-keys";
import { logger } from "@/lib/logger";
import { MAX_IMAGE_MB } from "@/lib/image-limits";
import { linkRecord, photoRecord } from "@/lib/quick-capture";
import {
  badDeviceKeyLimiter,
  captureLimiter,
  getClientIp,
  type RateLimitResult,
} from "@/lib/rate-limit";
import { saveRecord } from "@/lib/records/save-record";
import { deleteFile } from "@/lib/storage";
import { saveImage } from "@/lib/storage/save-image";
import { lookUpUrlMetadata } from "@/lib/url-metadata-fetch";
import type { CreateRecordInput } from "@/lib/validations/records";

// Room for the longest text we accept (100,000 characters, several bytes each
// in some scripts) without letting a request fill memory.
const MAX_BODY_BYTES = 512 * 1024;
// A form can hold a photo as well as the text.
const MAX_FORM_BYTES = MAX_IMAGE_MB * 1024 * 1024 + MAX_BODY_BYTES;

function reply(status: number, message: string, headers?: HeadersInit) {
  return NextResponse.json({ ok: status < 400, message }, { status, headers });
}

function tooMany(message: string, rl: RateLimitResult) {
  const seconds = Math.max(1, rl.reset - Math.floor(Date.now() / 1000));
  return reply(429, message, { "Retry-After": String(seconds) });
}

// Read the body, giving up as soon as it's too big. Content-Length can't be
// relied on: it may be missing or wrong. Returns null if over the limit.
async function readBody(
  request: NextRequest,
  maxBytes: number,
): Promise<Buffer | null> {
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// Save a record and turn the outcome into a reply.
async function save(userId: string, input: CreateRecordInput, message: string) {
  const result = await saveRecord(userId, input);
  if (!result.success) {
    // Don't leave a photo behind that no record points to.
    if (input.imagePath) await deleteFile(input.imagePath);
    // fieldErrors means the input was refused; without it, the save failed.
    const fieldError = Object.values(result.fieldErrors ?? {}).flat()[0];
    return fieldError
      ? reply(400, `${fieldError}.`)
      : reply(500, "CogExt couldn't save that. Try again.");
  }
  revalidatePath("/dashboard");
  return reply(201, message);
}

async function savePhoto(
  userId: string,
  photos: FormDataEntryValue[],
  body: unknown,
) {
  if (photos.length > 1) return reply(400, "Send one photo at a time.");
  const [photo] = photos;
  if (typeof photo === "string") {
    return reply(400, "In the Shortcut, set the photo field's type to File.");
  }
  const fields = parsePhotoFields(body);
  if (!fields.ok) return reply(400, fields.message);

  const image = await saveImage(Buffer.from(await photo.arrayBuffer()), userId);
  if (!image.ok) return reply(400, `${image.message}.`);

  return save(
    userId,
    {
      ...photoRecord(image.path, fields.caption),
      sourceUrl: fields.url,
      sourceAuthor: fields.author,
    },
    "Photo saved.",
  );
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
    const contentType = request.headers.get("content-type") ?? "";
    const isForm = /^multipart\/form-data/i.test(contentType);

    const raw = await readBody(request, isForm ? MAX_FORM_BYTES : MAX_BODY_BYTES);
    if (raw === null) {
      return reply(
        413,
        isForm
          ? `That's too big. Photos can be up to ${MAX_IMAGE_MB}MB.`
          : "That's too long to save.",
      );
    }

    let body: unknown;
    let photos: FormDataEntryValue[] = [];
    try {
      if (isForm) {
        // Parsed from the bytes we already counted, not from the request.
        const form = await new Response(new Uint8Array(raw), {
          headers: { "content-type": contentType },
        }).formData();
        photos = form.getAll("photo").filter((photo) => photo !== "");
        form.delete("photo");
        body = Object.fromEntries(form);
      } else {
        body = JSON.parse(raw.toString("utf8"));
      }
    } catch {
      return reply(400, "Send a JSON dictionary with text or a url.");
    }

    if (photos.length > 0) {
      return await savePhoto(device.userId, photos, body);
    }

    const parsed = parseCapture(body);
    if (!parsed.ok) return reply(400, parsed.message);
    const { capture } = parsed;

    // ---- 3. Save ----
    if (capture.kind === "link") {
      const record = linkRecord(
        capture.url,
        await lookUpUrlMetadata(capture.url),
        capture.comment,
      );
      return await save(
        device.userId,
        { ...record, sourceAuthor: capture.author },
        record.title ? `Link saved: ${record.title}` : "Link saved.",
      );
    }
    return await save(
      device.userId,
      capture.record,
      capture.record.type === "quote" ? "Quote saved." : "Note saved.",
    );
  } catch (error) {
    logger.error("Capture failed", { error });
    return reply(500, "CogExt couldn't save that. Try again.");
  }
}
