// ============================================================================
// DASHBOARD PAGE (Protected)
// ============================================================================
//
// This is a SERVER component — it fetches data on the server before
// sending HTML to the browser. The flow:
//   1. Middleware verifies the session cookie
//   2. This page reads the session to get the userId
//   3. It queries the database for the user's records
//   4. It renders the HTML with records data
//   5. The browser receives ready-to-display HTML
//
// Server components are great for data fetching because:
//   - No loading spinners — data is ready before the page arrives
//   - No client-side fetch waterfall
//   - Database queries run on the server (never exposed to the browser)
//
// Interactive parts (the form, delete buttons) are client components
// imported here. Server and client components can be mixed — the server
// component passes data down as props.
// ============================================================================

import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession, clearSession } from "@/lib/auth/session";
import { getRecords } from "@/lib/actions/records";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import CreateRecordForm from "@/components/create-record-form";
import RecordGrid from "@/components/record-grid";
import ThemeToggle from "@/components/theme-toggle";
import CommandPalette from "@/components/command-palette";
import ChatToggle from "@/components/chat-toggle";
import ReflectionIndicator from "@/components/reflection-indicator";
import { getReflections } from "@/lib/actions/reflections";
import { getCollections } from "@/lib/actions/collections";
import KeyboardShortcuts from "@/components/keyboard-shortcuts";
import { config } from "@/lib/config";
import { isAdminEmail } from "@/lib/auth/admin-emails";

export default async function DashboardPage() {
  // Auth check (defense in depth — middleware already verified this)
  const session = await getSession();
  if (!session) redirect("/login");

  // Fetch user and records in parallel using Promise.all.
  // This runs both queries at the same time instead of one after the other.
  // If each takes 50ms, sequential = 100ms, parallel = ~50ms.
  // Fetch user, records, and reflections in parallel.
  // getReflections() returns all reflections; we filter to unread client-side
  // for the indicator. This single query also powers "View all" later.
  const [user, records, allReflections, collections] = await Promise.all([
    db.query.users.findFirst({
      where: eq(users.id, session.userId),
    }),
    getRecords(),
    getReflections(),
    getCollections(),
  ]);

  // Filter to unread for the notification popover
  const unreadReflections = allReflections.filter((r) => !r.isRead);

  if (!user) redirect("/login");

  // We already have the user row, so check the allowlist directly rather than
  // calling getAdminUser() (which would repeat the lookup). /admin itself is
  // gated separately — hiding the link is UI only.
  const showAdminLink = isAdminEmail(user.email, config.admin.emails);

  return (
    <div className="min-h-screen bg-gray-50 p-4 dark:bg-gray-950 md:p-8">
      <div className="mx-auto max-w-6xl">
        {/* ---- Header ---- */}
        <div className="mb-6 space-y-4">
          {/* Title row — Log out pinned to the top-right corner. It scrolls
              with the page (intentionally not sticky). */}
          <div className="flex items-center justify-between gap-4">
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
              Dashboard
            </h1>

            <div className="flex items-center gap-2">
              {/* Quick add — the page the home screen app opens on. */}
              <Link
                href="/quick"
                className="rounded-md bg-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                Quick add
              </Link>

              {/* Logout — using a server action inline */}
              <form
                action={async () => {
                  "use server";
                  await clearSession();
                  redirect("/login");
                }}
              >
                <button
                  type="submit"
                  className="rounded-md bg-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                >
                  Log out
                </button>
              </form>
            </div>
          </div>

          {/* Toolbar row — record count + keyboard hints on the left, icon
              buttons right-aligned. Every icon button shares the same h-9/w-9
              footprint so they read as one uniform set. Collections and Chat are
              icon-only; only Admin expands a label on ≥sm. */}
          <div className="flex items-center gap-3">
            {/* Record count */}
            <span className="text-sm text-gray-500 dark:text-gray-400">
              {records.length} record{records.length !== 1 ? "s" : ""}
            </span>

            {/* Keyboard shortcut hints */}
            <div className="hidden items-center gap-2 sm:flex">
              <kbd className="rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-400 dark:border-gray-700">
                ⌘K
              </kbd>
              <span className="text-xs text-gray-400">search</span>
              <kbd className="ml-1 rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-400 dark:border-gray-700">
                N
              </kbd>
              <span className="text-xs text-gray-400">new</span>
            </div>

            <div className="ml-auto flex items-center gap-2">
              <ThemeToggle />

              {/* Collections — quick link to the collections index page
                  (icon-only; label via title/aria-label) */}
              <Link
                href="/collections"
                className="flex h-9 w-9 items-center justify-center rounded-md bg-gray-200 text-sm text-gray-700 hover:bg-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                title="Collections"
                aria-label="Collections"
              >
                {/* Folder/stack icon */}
                <svg
                  className="h-4 w-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"
                  />
                </svg>
              </Link>

              {/* Reflections — sparkle icon with unread notification dot */}
              <ReflectionIndicator unreadReflections={unreadReflections} />

              {/* AI Chat — opens the conversation sidebar */}
              <ChatToggle />

              {/* Admin — only for ADMIN_EMAILS users */}
              {showAdminLink && (
                <Link
                  href="/admin"
                  className="flex h-9 w-9 items-center justify-center rounded-md bg-gray-200 text-sm text-gray-700 hover:bg-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700 sm:w-auto sm:px-3"
                  title="Admin"
                  aria-label="Admin"
                >
                  <span className="flex items-center gap-1.5">
                    {/* Shield icon */}
                    <svg
                      className="h-4 w-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
                      />
                    </svg>
                    <span className="hidden sm:inline">Admin</span>
                  </span>
                </Link>
              )}
            </div>
          </div>
        </div>

        {/* ---- Keyboard Shortcuts ---- */}
        {/* Mounts the global shortcut listener. Renders nothing.
            N → open create form, Esc → close open panels. */}
        <KeyboardShortcuts />

        {/* ---- Command Palette (⌘K) ---- */}
        {/* Always mounted but hidden until ⌘K is pressed.
            Renders null when closed so it costs nothing. */}
        <CommandPalette />

        {/* ---- Create Record Form ---- */}
        {/* Fixed position in the bottom-right corner of the screen.
            Starts as a "+" button, expands into the full form on click.
            Hidden while the chat sidebar is open (it sets data-chat-open
            on <body>) so it doesn't cover the chat input. */}
        <div className="fixed bottom-[calc(1rem+var(--safe-bottom))] right-[calc(1rem+var(--safe-right))] z-50 md:bottom-[calc(2rem+var(--safe-bottom))] md:right-[calc(2rem+var(--safe-right))] in-data-chat-open:hidden">
          <CreateRecordForm />
        </div>

        {/* ---- Filter Bar + Records Grid ---- */}
        {/* RecordGrid is a client component that handles filtering
            and rendering. The dashboard passes all records down,
            and RecordGrid filters them in the browser. */}
        <RecordGrid records={records} collections={collections} />
      </div>
    </div>
  );
}
