// ============================================================================
// POST /api/capture — INTEGRATION TEST
// ============================================================================
//
// Real Postgres, real keys, real saveRecord(). Mocked: the AI calls, the link
// lookup (network), file storage, next/cache and the session. getSession() throws, because a
// Shortcut has no session: if anything on this path reads it, including the
// background tagging, these tests fail.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { NextRequest } from "next/server";
import sharp from "sharp";

import { db } from "@/db";
import { authEvents, deviceKeys, records, recordTags, tags, users } from "@/db/schema";

const mocks = vi.hoisted(() => ({
  generateTags: vi.fn(async (): Promise<string[]> => []),
  saveBuffer: vi.fn(async () => "/uploads/a.webp"),
  deleteFile: vi.fn(async () => {}),
  getSession: vi.fn(async () => {
    throw new Error("the capture path must not read the session");
  }),
}));

vi.mock("@/lib/auth/session", () => ({ getSession: mocks.getSession }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/ai", () => ({
  getLLMProvider: vi.fn(async () => ({ generateTags: mocks.generateTags })),
}));
vi.mock("@/lib/ai/analyze-image", () => ({ analyzeImage: vi.fn(async () => null) }));
vi.mock("@/lib/storage", () => ({
  saveBuffer: mocks.saveBuffer,
  deleteFile: mocks.deleteFile,
}));
vi.mock("@/lib/ai/embed-record", () => ({ embedRecord: vi.fn(async () => {}) }));
vi.mock("@/lib/ai/usage", () => ({ logAiOutcome: vi.fn() }));
vi.mock("@/lib/url-metadata-fetch", () => ({
  lookUpUrlMetadata: vi.fn(async () => ({ title: "Page", description: "About" })),
}));

import { POST } from "@/app/api/capture/route";
import {
  createDeviceKey,
  hashDeviceKey,
  listDeviceKeys,
  parseBearer,
  revokeDeviceKey,
} from "@/lib/device-keys";

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
// auth_events has no user for a bad key, so find ours by user agent.
const userAgent = `capture-test-${suffix}`;

let ownerId: string;
let otherId: string;
let key: string;

// Each test gets its own IP, so bad keys in one don't use up another's limit.
let ip = "";
let ipCount = 0;

function send(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest("http://localhost/api/capture", {
      method: "POST",
      headers: { "x-real-ip": ip, "user-agent": userAgent, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}
const sendWithKey = (body: unknown, k = key) =>
  send(body, { authorization: `Bearer ${k}` });

const recordsOf = (userId: string) =>
  db.select().from(records).where(eq(records.userId, userId));
const rejections = () =>
  db
    .select()
    .from(authEvents)
    .where(
      and(
        eq(authEvents.userAgent, userAgent),
        eq(authEvents.eventType, "capture_rejected"),
      ),
    );

beforeAll(async () => {
  const rows = await db
    .insert(users)
    .values(
      ["owner", "other"].map((n) => ({
        email: `capture-${n}-${suffix}@example.com`,
        passwordHash: "x",
      })),
    )
    .returning({ id: users.id });
  [ownerId, otherId] = rows.map((r) => r.id);
});

beforeEach(async () => {
  ip = `test-${suffix}-${++ipCount}`;
  key = await createDeviceKey(ownerId, "iPhone");
  mocks.generateTags.mockReset().mockResolvedValue([]);
  mocks.getSession.mockClear();
});

afterAll(async () => {
  const ids = [ownerId, otherId];
  const ours = db
    .select({ id: records.id })
    .from(records)
    .where(inArray(records.userId, ids));
  await db.delete(recordTags).where(inArray(recordTags.recordId, ours));
  await db.delete(records).where(inArray(records.userId, ids));
  await db.delete(tags).where(eq(tags.name, `captured-${suffix}`));
  await db.delete(deviceKeys).where(inArray(deviceKeys.userId, ids));
  await db.delete(authEvents).where(eq(authEvents.userAgent, userAgent));
  await db.delete(users).where(inArray(users.id, ids));
});

describe("POST /api/capture", () => {
  it("saves a note to the key's owner and tags it without a session", async () => {
    const tag = `captured-${suffix}`;
    mocks.generateTags.mockResolvedValue([tag]);

    const res = await sendWithKey({ text: `thought ${suffix}` });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true, message: "Note saved." });

    const saved = (await recordsOf(ownerId)).find(
      (r) => r.content === `thought ${suffix}`,
    );
    expect(saved).toMatchObject({ type: "note" });
    expect(await recordsOf(otherId)).toHaveLength(0);

    // Tagging finishes in the background, after the reply.
    await vi.waitFor(async () => {
      const linked = await db
        .select({ name: tags.name })
        .from(recordTags)
        .innerJoin(tags, eq(recordTags.tagId, tags.id))
        .where(eq(recordTags.recordId, saved!.id));
      expect(linked).toEqual([{ name: tag }]);
    });
    expect(mocks.getSession).not.toHaveBeenCalled();
  });

  it("saves a link with its looked-up title", async () => {
    const url = `https://example.com/${suffix}`;
    const res = await sendWithKey({ url, text: "why", author: "Someone" });
    expect(await res.json()).toEqual({ ok: true, message: "Link saved: Page" });
    const saved = (await recordsOf(ownerId)).find((r) => r.sourceUrl === url);
    expect(saved).toMatchObject({
      type: "link",
      title: "Page",
      content: "About",
      note: "why",
      sourceAuthor: "Someone",
    });
  });

  it("stores only a hash, and marks the key as used", async () => {
    const find = async () =>
      (await listDeviceKeys(ownerId)).find((k) => k.hint === key.slice(-4));
    expect((await find())?.lastUsedAt).toBeNull();
    await sendWithKey({ text: "x" });
    expect((await find())?.lastUsedAt).toBeInstanceOf(Date);

    const rows = await db.select().from(deviceKeys).where(eq(deviceKeys.userId, ownerId));
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(rows.map((r) => r.keyHash)).toContain(hashDeviceKey(key));
  });

  it("refuses a missing, malformed or unknown key, and a cookie alone", async () => {
    const before = (await rejections()).length;
    const unknown = `cgx_${"A".repeat(43)}`;
    for (const headers of [
      {},
      { authorization: key },
      { authorization: "Bearer nope" },
      { authorization: `Bearer ${unknown}` },
      { cookie: "cogext-session=anything" },
    ] as Record<string, string>[]) {
      const res = await send({ text: "should not save" }, headers);
      expect(res.status).toBe(401);
      expect((await res.json()).ok).toBe(false);
    }
    expect((await rejections()).length).toBe(before + 5);
    const all = [...(await recordsOf(ownerId)), ...(await recordsOf(otherId))];
    expect(all.some((r) => r.content === "should not save")).toBe(false);
  });

  it("refuses a revoked key, which only its owner can revoke", async () => {
    const { id } = (await listDeviceKeys(ownerId)).find(
      (k) => k.hint === key.slice(-4) && !k.revokedAt,
    )!;
    expect(await revokeDeviceKey(otherId, id)).toBe(false);
    expect((await sendWithKey({ text: "still works" })).status).toBe(201);

    expect(await revokeDeviceKey(ownerId, id)).toBe(true);
    expect((await sendWithKey({ text: "x" })).status).toBe(401);
  });

  it("stops logging bad keys past the limit, but a good key still works", async () => {
    const before = (await rejections()).length;
    for (let i = 0; i < 10; i++) expect((await send({})).status).toBe(401);
    const res = await send({});
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await rejections()).length).toBe(before + 10);
    expect((await sendWithKey({ text: "x" })).status).toBe(201);
  });

  it("limits how much one key can save", async () => {
    // Invalid bodies count too, and don't fill the database.
    for (let i = 0; i < 60; i++) await sendWithKey({});
    const res = await sendWithKey({ text: "one too many" });
    expect(res.status).toBe(429);
    expect((await res.json()).ok).toBe(false);
  });

  it("explains a bad body", async () => {
    expect((await sendWithKey("{not json")).status).toBe(400);
    expect((await sendWithKey({ text: "" })).status).toBe(400);
    expect((await sendWithKey({ text: "x".repeat(100_001) })).status).toBe(400);
    expect((await sendWithKey({ text: "x".repeat(600_000) })).status).toBe(413);
  });
});

describe("POST /api/capture with a photo", () => {
  const jpeg = () =>
    sharp({ create: { width: 40, height: 20, channels: 3, background: "red" } })
      .jpeg()
      .toBuffer();

  function sendForm(fields: [string, string | Buffer][], k = key) {
    const form = new FormData();
    for (const [name, value] of fields) {
      // No type on the file: Shortcuts can't be relied on to send one.
      if (typeof value === "string") form.append(name, value);
      else form.append(name, new Blob([new Uint8Array(value)]), "photo");
    }
    return POST(
      new NextRequest("http://localhost/api/capture", {
        method: "POST",
        headers: { "x-real-ip": ip, "user-agent": userAgent, authorization: `Bearer ${k}` },
        body: form,
      }),
    );
  }

  beforeEach(() => {
    mocks.saveBuffer.mockClear();
    mocks.deleteFile.mockClear();
  });

  it("saves it with the text as the note", async () => {
    const res = await sendForm([["photo", await jpeg()], ["text", `cap ${suffix}`]]);
    expect(await res.json()).toEqual({ ok: true, message: "Photo saved." });
    expect(res.status).toBe(201);
    const saved = (await recordsOf(ownerId)).find((r) => r.note === `cap ${suffix}`);
    expect(saved).toMatchObject({
      type: "image",
      content: "Image",
      imagePath: "/uploads/a.webp",
    });
    expect(mocks.saveBuffer).toHaveBeenCalledWith(expect.anything(), "webp", "image/webp");
  });

  it("takes a form without a photo too", async () => {
    const res = await sendForm([["text", "from a form"], ["photo", ""]]);
    expect(await res.json()).toEqual({ ok: true, message: "Note saved." });
  });

  it("explains what it can't use, and stores nothing", async () => {
    const heic = Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1");
    const photo = await jpeg();
    for (const [fields, status, message] of [
      [[["photo", heic]], 400, /Convert it to JPEG/],
      [[["photo", Buffer.from("hello")]], 400, /isn't a JPEG/],
      [[["photo", "a path"]], 400, /type to File/],
      [[["photo", photo], ["photo", photo]], 400, /one photo at a time/],
      [[["photo", Buffer.alloc(11 * 1024 * 1024)]], 413, /up to 10MB/],
    ] as [[string, string | Buffer][], number, RegExp][]) {
      const res = await sendForm(fields);
      expect((await res.json()).message).toMatch(message);
      expect(res.status).toBe(status);
    }
    expect((await sendForm([["photo", photo]], `cgx_${"B".repeat(43)}`)).status).toBe(401);
    expect(mocks.saveBuffer).not.toHaveBeenCalled();
  });

  it("removes the stored photo if the record is refused", async () => {
    const res = await sendForm([["photo", await jpeg()], ["url", "not a url"]]);
    expect(res.status).toBe(400);
    expect(mocks.deleteFile).toHaveBeenCalledWith("/uploads/a.webp");
  });
});

describe("parseBearer", () => {
  it("only accepts our keys", () => {
    expect(parseBearer(`Bearer ${key}`)).toBe(key);
    expect(parseBearer(`bearer  ${key} `)).toBe(key);
    for (const bad of [null, "", key, `Basic ${key}`, `Bearer ${key}x`, "Bearer "]) {
      expect(parseBearer(bad)).toBeNull();
    }
  });
});
