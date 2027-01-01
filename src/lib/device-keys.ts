// ============================================================================
// DEVICE KEYS
// ============================================================================
//
// Make, check and revoke the keys Apple Shortcuts use for POST /api/capture.
// See deviceKeys in src/db/schema.ts for the rules. Server only; callers check
// the session (src/lib/actions/device-keys.ts) or are the check (the route).
// ============================================================================

import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { deviceKeys } from "@/db/schema";

// "cgx_" + 43 base64url characters (32 random bytes). The prefix makes a key
// recognizable if it's ever pasted somewhere it shouldn't be.
const PREFIX = "cgx_";
const KEY_PATTERN = /^cgx_[A-Za-z0-9_-]{43}$/;

export function hashDeviceKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * The key from `Authorization: Bearer <key>`, or null if the header is missing
 * or isn't shaped like one of our keys, so junk never reaches the database.
 */
export function parseBearer(header: string | null): string | null {
  const key = header?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
  return key && KEY_PATTERN.test(key) ? key : null;
}

/** Make a key. This return value is the only time it exists in full. */
export async function createDeviceKey(
  userId: string,
  name: string,
): Promise<string> {
  const key = PREFIX + randomBytes(32).toString("base64url");
  await db.insert(deviceKeys).values({
    userId,
    name,
    keyHash: hashDeviceKey(key),
    hint: key.slice(-4),
  });
  return key;
}

/** Whose live key this is, marking it as used now. Null if unknown or revoked. */
export async function checkDeviceKey(
  key: string,
): Promise<{ id: string; userId: string } | null> {
  // One statement, so a key revoked at the same moment can't slip through
  // between a read and a write.
  const [row] = await db
    .update(deviceKeys)
    .set({ lastUsedAt: new Date() })
    .where(
      and(eq(deviceKeys.keyHash, hashDeviceKey(key)), isNull(deviceKeys.revokedAt)),
    )
    .returning({ id: deviceKeys.id, userId: deviceKeys.userId });
  return row ?? null;
}

/** Revoke one of this user's keys. False if they have no such live key. */
export async function revokeDeviceKey(
  userId: string,
  id: string,
): Promise<boolean> {
  const rows = await db
    .update(deviceKeys)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(deviceKeys.id, id),
        eq(deviceKeys.userId, userId),
        isNull(deviceKeys.revokedAt),
      ),
    )
    .returning({ id: deviceKeys.id });
  return rows.length > 0;
}

/** This user's keys for display: live ones first, newest first. No hashes. */
export async function listDeviceKeys(userId: string) {
  return db
    .select({
      id: deviceKeys.id,
      name: deviceKeys.name,
      hint: deviceKeys.hint,
      createdAt: deviceKeys.createdAt,
      lastUsedAt: deviceKeys.lastUsedAt,
      revokedAt: deviceKeys.revokedAt,
    })
    .from(deviceKeys)
    .where(eq(deviceKeys.userId, userId))
    .orderBy(sql`${deviceKeys.revokedAt} is not null`, desc(deviceKeys.createdAt));
}
