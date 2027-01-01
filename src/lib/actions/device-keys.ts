// ============================================================================
// DEVICE KEY SERVER ACTIONS
// ============================================================================
// Make and revoke your own keys, from the /devices page. Both go in the auth
// log: a new key is a new way into the account.
// ============================================================================

"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { logAuthEventFromHeaders } from "@/lib/auth/auth-log";
import { getSession } from "@/lib/auth/session";
import { createDeviceKey, revokeDeviceKey } from "@/lib/device-keys";

async function requireUserId(): Promise<string> {
  const session = await getSession();
  if (!session) redirect("/login");
  return session.userId;
}

export type DeviceKeyState = {
  error?: string;
  // The new key, in full. Shown once by the form and never stored.
  key?: string;
  name?: string;
};

const nameSchema = z
  .string()
  .trim()
  .min(1, "Name the device, like “iPhone”.")
  .max(60, "That name is too long.");

export async function createDeviceKeyAction(
  _previous: DeviceKeyState,
  formData: FormData,
): Promise<DeviceKeyState> {
  const userId = await requireUserId();

  const parsed = nameSchema.safeParse(formData.get("name") ?? "");
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const key = await createDeviceKey(userId, parsed.data);
  await logAuthEventFromHeaders("device_key_created", { userId });
  revalidatePath("/devices");
  return { key, name: parsed.data };
}

export async function revokeDeviceKeyAction(formData: FormData): Promise<void> {
  const userId = await requireUserId();

  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) return;

  if (await revokeDeviceKey(userId, id.data)) {
    await logAuthEventFromHeaders("device_key_revoked", { userId });
  }
  revalidatePath("/devices");
}
