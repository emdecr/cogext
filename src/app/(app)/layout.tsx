// ============================================================================
// (app) LAYOUT
// ============================================================================
//
// Wraps every authenticated page in the (app) route group. Its main job is to
// host the `@modal` parallel route slot used by the record intercepting route
// (src/app/(app)/@modal/(.)records/[id]/...).
//
// How the intercept works:
//   - A <Link href="/records/[id]"> clicked from within (app) (e.g. the
//     dashboard grid) is intercepted by @modal/(.)records/[id], which renders
//     the record detail in a Dialog OVER the current page — the URL updates
//     but the underlying page stays mounted (Instagram-style).
//   - A direct visit / refresh / shared link is NOT intercepted, so it renders
//     the real standalone page at src/app/(app)/records/[id]/page.tsx.
//   - When no modal is active, @modal/default.tsx renders null.
//
// The home screen app's metadata is here, so it's on signed-in pages only.
// Next's app/manifest.ts convention would link the manifest from every page,
// including /nothing-to-see-here, which is meant to give nothing away.
// ============================================================================

import type { Metadata } from "next";

export const metadata: Metadata = {
  manifest: "/app.webmanifest",
  // Added to the iPhone home screen: open full-screen, named "CogExt" under
  // the icon. "default" keeps a readable status bar above the page rather
  // than white text over it, which would vanish on the light theme.
  appleWebApp: {
    capable: true,
    title: "CogExt",
    statusBarStyle: "default",
  },
};

export default function AppLayout({
  children,
  modal,
}: {
  children: React.ReactNode;
  modal: React.ReactNode;
}) {
  return (
    <>
      {/* Keeps pages clear of the notch and home bar in the installed app. The
          pages' own background color, so the padding doesn't show as a band.
          The insets are 0 in a normal browser window. */}
      <div className="bg-gray-50 pt-safe pr-safe pb-safe pl-safe dark:bg-gray-950">
        {children}
      </div>
      {modal}
    </>
  );
}
