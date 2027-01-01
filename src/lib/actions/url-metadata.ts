// ============================================================================
// URL METADATA SERVER ACTION
// ============================================================================
//
// Looks up the title and description of a pasted URL, to auto-fill the create
// form and name links saved from /quick.
//
// This is NOT CRUD, so per CLAUDE.md it's a server action rather than an API
// route (routes are reserved for auth, uploads, and streaming). The lookup and
// its SSRF guard live in src/lib/url-metadata-fetch.ts; this adds the login
// check.
// ============================================================================

"use server";

import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { lookUpUrlMetadata } from "@/lib/url-metadata-fetch";
import type { UrlMetadata } from "@/lib/url-metadata-parse";

export async function fetchUrlMetadata(rawUrl: string): Promise<UrlMetadata> {
  const session = await getSession();
  if (!session) redirect("/login");

  return lookUpUrlMetadata(rawUrl);
}
