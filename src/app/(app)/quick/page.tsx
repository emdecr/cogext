// ============================================================================
// QUICK CAPTURE PAGE ( /quick )
// ============================================================================
//
// What the home screen app opens on: one text box and a Save button. Meant to
// load fast and get out of the way, so it fetches nothing but the session.
// Everything else (images, shelf types, tags, connections) is in the full form,
// behind the same "+" button the dashboard has.
// ============================================================================

import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import CreateRecordForm from "@/components/create-record-form";
import QuickCapture from "@/components/quick-capture";

export const metadata: Metadata = { title: "Quick add · CogExt" };

export default async function QuickPage() {
  // Defense in depth: the proxy already checked.
  const session = await getSession();
  if (!session) redirect("/login");

  return (
    <div className="min-h-page p-4 md:p-8">
      <div className="mx-auto max-w-xl">
        <div className="mb-4 flex items-center justify-between gap-4">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
            Quick add
          </h1>
          <Link
            href="/dashboard"
            className="rounded-md bg-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            Dashboard
          </Link>
        </div>

        <QuickCapture userId={session.userId} />

        <p className="mt-8 text-sm text-gray-500 dark:text-gray-400">
          Save from other apps or with Siri:{" "}
          <Link href="/devices" className="underline">
            set up Shortcuts
          </Link>
        </p>
      </div>

      {/* The full form, in the same spot as on the dashboard. */}
      <div className="fixed bottom-[calc(1rem+var(--safe-bottom))] right-[calc(1rem+var(--safe-right))] z-50 md:bottom-[calc(2rem+var(--safe-bottom))] md:right-[calc(2rem+var(--safe-right))]">
        <CreateRecordForm />
      </div>
    </div>
  );
}
