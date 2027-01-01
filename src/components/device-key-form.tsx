// ============================================================================
// DEVICE KEY FORM
// ============================================================================
// Makes a key for an Apple Shortcut. The key is shown once, here, with a Copy
// button; only its hash is stored, so it can't be shown again.
// ============================================================================

"use client";

import { useActionState, useState } from "react";
import {
  createDeviceKeyAction,
  type DeviceKeyState,
} from "@/lib/actions/device-keys";

export default function DeviceKeyForm() {
  const [state, formAction, isPending] = useActionState<DeviceKeyState, FormData>(
    createDeviceKeyAction,
    {},
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  // The key whose box was closed: hidden from then on.
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const { key } = state;

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(value);
    } catch {
      // No clipboard access. The key is selectable, so it can be copied by hand.
    }
  }

  return (
    <div className="space-y-4">
      <form action={formAction} className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 grow">
          <label
            htmlFor="device-name"
            className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Device name
          </label>
          <input
            id="device-name"
            name="name"
            required
            maxLength={60}
            placeholder="iPhone"
            className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-gray-500 focus:outline-none focus:ring-1 focus:ring-gray-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 dark:placeholder:text-gray-500"
          />
        </div>
        <button
          type="submit"
          disabled={isPending}
          className="rounded-md bg-gray-900 px-4 py-2.5 text-sm text-white hover:bg-gray-700 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-300"
        >
          {isPending ? "Making..." : "Make a key"}
        </button>
      </form>

      {state.error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {state.error}
        </p>
      )}

      {key && key !== dismissedKey && (
        <div
          role="status"
          className="space-y-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <p className="font-medium">
            Key for {state.name}. Copy it now: it won&apos;t be shown again.
          </p>
          <code className="block select-all break-all rounded bg-white/70 px-2 py-1.5 font-mono text-xs dark:bg-black/30">
            {key}
          </code>
          <p>
            Anyone with this key can add records to your account, but not read
            them, until you revoke it.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => copy(key)}
              className="rounded-md border border-current px-3 py-1.5"
            >
              {copiedKey === key ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              onClick={() => setDismissedKey(key)}
              className="rounded-md px-3 py-1.5"
            >
              I&apos;ve saved it
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
