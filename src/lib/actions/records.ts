// ============================================================================
// RECORD SERVER ACTIONS
// ============================================================================
//
// Server Actions are async functions that run on the server but can be called
// directly from client components. They're Next.js's answer to the question:
// "How do I mutate data without writing an API route?"
//
// The "use server" directive at the top marks EVERY exported function in
// this file as a server action. When a client component imports and calls
// one of these functions, Next.js:
//   1. Serializes the arguments
//   2. Sends them to the server via a POST request (automatic)
//   3. Runs the function on the server
//   4. Serializes the return value
//   5. Sends it back to the client
//
// This means these functions can safely access the database, read cookies,
// and do other server-only things — even though they're called from the
// browser.
//
// IMPORTANT: Because these are callable from the client, we MUST validate
// all input. A malicious user could call these functions directly with
// crafted data (bypassing the form). That's why we use Zod here.
// ============================================================================

"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  eq,
  desc,
  and,
  or,
  ne,
  isNotNull,
  notExists,
  notInArray,
  sql,
} from "drizzle-orm";

import { db } from "@/db";
import { records, recordTags, collectionRecords, recordLinks } from "@/db/schema";
import { getSession } from "@/lib/auth/session";
import { extractRecordRefIds, recordRefPgRegex } from "@/lib/record-ref";
import { embedRecord } from "@/lib/ai/embed-record";
import { logger } from "@/lib/logger";
import { saveRecord } from "@/lib/records/save-record";
import { stripMarkdown } from "@/lib/strip-markdown";
import {
  updateRecordSchema,
  deleteRecordSchema,
  type CreateRecordInput,
  type RelatedRecord,
} from "@/lib/validations/records";

// ============================================================================
// HELPER: Get the current user ID or throw
// ============================================================================
// Every action needs the user's ID. This helper centralizes the auth check
// so we don't repeat it in every function. If there's no session, the user
// shouldn't be able to call these actions at all (middleware blocks the page),
// but we check anyway as defense in depth.

async function requireUserId(): Promise<string> {
  const session = await getSession();
  if (!session) {
    redirect("/login");
  }
  return session.userId;
}

// ============================================================================
// ACTION RESULT TYPE
// ============================================================================
// Server actions return this shape so the UI can handle success and error
// states consistently. We include field-level errors so forms can show
// error messages next to the right input.
//
// Why not just throw errors? Because server actions serialize their return
// value back to the client. Thrown errors become generic "server error"
// messages. By returning a structured result, we keep control over what
// the client sees.

type ActionResult = {
  success: boolean;
  error?: string;                           // General error message
  fieldErrors?: Record<string, string[]>;   // Per-field validation errors
  recordId?: string;                        // ID of created/updated record
};

// ============================================================================
// CREATE RECORD
// ============================================================================
// Called when the user submits the "new record" form.
//
// Flow:
//   1. Verify the user is logged in
//   2. Validate, insert and start the AI work (src/lib/records/save-record.ts)
//   3. Revalidate the dashboard so it shows the new record

export async function createRecord(
  input: CreateRecordInput,
): Promise<ActionResult> {
  const userId = await requireUserId();

  // Validation, insert and background AI work: shared with /api/capture.
  const result = await saveRecord(userId, input);

  // Next.js caches rendered pages. When we add a new record, the cached
  // dashboard is stale. revalidatePath() tells Next.js to re-render
  // the page on the next request so it includes the new record.
  if (result.success) revalidatePath("/dashboard");

  return result;
}

// ============================================================================
// GET RECORDS
// ============================================================================
// Fetches all records for the current user, newest first.
// This is a server action but it's more of a "read" operation.
// We could also do this directly in a server component, but having it
// here keeps all record operations in one place.
//
// Note: This returns the actual data (not an ActionResult) because
// reads don't have the same error UX needs as writes.

export async function getRecords() {
  const userId = await requireUserId();

  // Using the relational query API here instead of .select().from()
  // because we need to include tags through the join table.
  //
  // This generates a query like:
  //   SELECT records.*, record_tags.*, tags.*
  //   FROM records
  //   LEFT JOIN record_tags ON records.id = record_tags.record_id
  //   LEFT JOIN tags ON record_tags.tag_id = tags.id
  //   WHERE records.user_id = ?
  //   ORDER BY records.created_at DESC
  //
  // The `with` option follows the relations we defined in schema.ts,
  // nesting the results automatically.
  const userRecords = await db.query.records.findMany({
    where: eq(records.userId, userId),
    orderBy: desc(records.createdAt),
    with: {
      recordTags: {
        with: {
          tag: true, // follow through join table to the actual tag
        },
      },
    },
  });

  return userRecords;
}

// ============================================================================
// GET SINGLE RECORD
// ============================================================================
// Fetches one record by ID. Used for the detail modal/page.
// We check that the record belongs to the current user — without this,
// a user could guess another user's record ID and see their data.

export async function getRecord(id: string) {
  const userId = await requireUserId();

  const record = await db.query.records.findFirst({
    where: and(eq(records.id, id), eq(records.userId, userId)),
    // Include tags so the detail page/modal can render the tag editor,
    // matching the shape getRecords() returns.
    with: {
      recordTags: {
        with: {
          tag: true,
        },
      },
    },
  });

  return record || null;
}

// ============================================================================
// GET RELATED RECORDS (emergent, on-demand)
// ============================================================================
// Phase 4 of plans/2026-07-24-record-urls-and-reflection-refs.md.
//
// Finds the nearest neighbors of a record by embedding cosine similarity —
// the "Related" section on the record page/modal. Computed on-demand at view
// time using the existing pgvector HNSW index (no schema change, no background
// job, always fresh). Mirrors the semantic-search pattern in
// src/lib/actions/search.ts (the `<=>` cosine-distance operator, 1 - distance
// = similarity, userId-scoped, embedding-not-null).
//
// Quality-first (a product decision — see the plan): we apply a similarity
// FLOOR so a niche record shows nothing rather than noise, and de-dupe
// near-identical neighbors (e.g. the same clip saved five times) so the list
// isn't repetitive. Returns at most 5.
//
// Records already shown above Related — manual links and inline-ref mentions
// in either direction (the unified Connections section) — are excluded in SQL, so the list never repeats them and still
// fills up to the limit.

// Cosine-similarity floor below which a neighbor is considered unrelated.
// TUNABLE: calibrated for voyage-4-lite embeddings; adjust after seeing real
// results (or if the embedding model changes). Higher = stricter/emptier.
const RELATED_SIMILARITY_FLOOR = 0.5;
const RELATED_LIMIT = 5;

// RelatedRecord type lives in validations/records.ts (this is a "use server"
// module — only async functions may be exported).

export async function getRelatedRecords(
  recordId: string,
): Promise<RelatedRecord[]> {
  const userId = await requireUserId();

  // Fetch just this record's own embedding (user-scoped). If it isn't embedded
  // yet — e.g. a brand-new record still embedding async, or an old record from
  // before the voyage-4 re-embed — there's nothing to compare against.
  const target = await db.query.records.findFirst({
    where: and(eq(records.id, recordId), eq(records.userId, userId)),
    columns: { embedding: true, content: true, note: true },
  });

  if (!target?.embedding) return [];

  // pgvector wants the vector as a bracketed string literal, same as search.ts.
  const embeddingStr = `[${target.embedding.join(",")}]`;
  const distance = sql`${records.embedding} <=> ${embeddingStr}::vector`;
  const mentionPattern = recordRefPgRegex(recordId);
  // Records this one refs ("Mentioned here", see getOutgoingMentions).
  const outgoingIds = [
    ...extractRecordRefIds(target.content),
    ...extractRecordRefIds(target.note),
  ];

  // Over-fetch a little so the JS de-dupe below still leaves us up to
  // RELATED_LIMIT distinct neighbors.
  const candidates = await db
    .select({
      id: records.id,
      type: records.type,
      title: records.title,
      content: records.content,
      imagePath: records.imagePath,
      sourceAuthor: records.sourceAuthor,
    })
    .from(records)
    .where(
      and(
        eq(records.userId, userId),
        ne(records.id, recordId),
        isNotNull(records.embedding),
        // Not already a manual connection (links are undirected).
        notExists(
          db
            .select({ one: sql`1` })
            .from(recordLinks)
            .where(
              and(
                eq(recordLinks.userId, userId),
                or(
                  and(
                    eq(recordLinks.recordId, recordId),
                    eq(recordLinks.relatedRecordId, records.id),
                  ),
                  and(
                    eq(recordLinks.relatedRecordId, recordId),
                    eq(recordLinks.recordId, records.id),
                  ),
                ),
              ),
            ),
        ),
        // Not already in "Mentioned in" (see record-mentions.ts). coalesce:
        // a NULL note would make the whole NOT(...) NULL and drop the row.
        sql`not coalesce(${records.content} ~* ${mentionPattern} or ${records.note} ~* ${mentionPattern}, false)`,
        // Not one this record refs.
        outgoingIds.length > 0 ? notInArray(records.id, outgoingIds) : undefined,
        // Apply the similarity floor in SQL so we never even rank noise.
        sql`1 - (${distance}) >= ${RELATED_SIMILARITY_FLOOR}`,
      ),
    )
    .orderBy(distance)
    .limit(RELATED_LIMIT * 3);

  // De-dupe near-identical neighbors (the "five versions of the same clip"
  // case). Cheap proxy: collapse by normalized title, or by a content prefix
  // for untitled records. Candidates are distance-ordered, so we keep the
  // closest of each group.
  const seen = new Set<string>();
  const deduped: RelatedRecord[] = [];

  for (const c of candidates) {
    const titleKey = (c.title ?? "").trim().toLowerCase();
    const key = titleKey
      ? `t:${titleKey}`
      : `c:${c.content.slice(0, 100).trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    deduped.push({
      id: c.id,
      type: c.type,
      title: c.title,
      // Truncate here to keep the payload small; the card also CSS-clamps.
      preview: stripMarkdown(c.content).slice(0, 160).trim(),
      imagePath: c.imagePath,
      sourceAuthor: c.sourceAuthor,
    });
    if (deduped.length >= RELATED_LIMIT) break;
  }

  return deduped;
}

// ============================================================================
// UPDATE RECORD
// ============================================================================
// Partial update — only changes the fields that are provided.
//
// Flow:
//   1. Auth check
//   2. Validate input (Zod's partial schema — all fields optional except id)
//   3. Verify the record exists AND belongs to this user
//   4. Update only the provided fields
//   5. Revalidate the dashboard
//   6. Re-embed in the background, so edited text reaches semantic search

export async function updateRecord(
  input: Record<string, unknown>,
): Promise<ActionResult> {
  const userId = await requireUserId();

  const parsed = updateRecordSchema.safeParse(input);

  if (!parsed.success) {
    return {
      success: false,
      error: "Please fix the errors below",
      fieldErrors: parsed.error.flatten().fieldErrors as Record<
        string,
        string[]
      >,
    };
  }

  // Extract the id separately from the fields to update.
  // We don't want to accidentally set id as a column value.
  const { id, ...updates } = parsed.data;

  try {
    // Verify ownership: the WHERE clause includes BOTH the record ID
    // and the user ID. If the record doesn't belong to this user,
    // the update affects 0 rows (silently does nothing).
    // This is the same pattern as getRecord — always scope by userId.
    const result = await db
      .update(records)
      .set({
        ...updates,
        // Convert empty strings to null for optional fields
        sourceUrl: updates.sourceUrl || null,
        sourceAuthor: updates.sourceAuthor || null,
        note: updates.note || null,
        title: updates.title || null,
        // Shelf fields. The edit form sends these from state for shelf
        // records; for other types they're absent → normalized to null (which
        // they already are). `?? null` keeps a 0 rating intact.
        rating: updates.rating ?? null,
        shelfStatus: updates.shelfStatus || null,
        dateFinished: updates.dateFinished || null,
        releaseYear: updates.releaseYear ?? null,
        subtitle: updates.subtitle || null,
        // Cover image: ONLY touch it when the client actually sent imagePath
        // (a book cover add/replace/remove). "" clears it, a path sets it, and
        // absence leaves it untouched — otherwise a metadata-only edit would
        // wipe an image record's or book's existing cover.
        ...("imagePath" in updates
          ? { imagePath: (updates.imagePath as string) || null }
          : {}),
        // Manually set updatedAt since Postgres doesn't auto-update it
        updatedAt: new Date(),
      })
      .where(and(eq(records.id, id), eq(records.userId, userId)))
      .returning();

    if (result.length === 0) {
      return {
        success: false,
        error: "Record not found",
      };
    }
  } catch (error) {
    logger.error("Failed to update record", { error });
    return {
      success: false,
      error: "Failed to update record. Please try again.",
    };
  }

  revalidatePath("/dashboard");

  // Re-embed so edits to the title, subtitle, content or note reach semantic
  // search; the stored vector otherwise keeps the text from creation.
  // Fire-and-forget like createRecord: embedRecord re-fetches the saved row
  // and never calls revalidatePath. One embedding call per successful edit.
  embedRecord(id).catch((err) =>
    logger.error("Background embed failed", { feature: "embedding", recordId: id, error: err }),
  );

  return { success: true };
}

// ============================================================================
// DELETE RECORD
// ============================================================================
// Permanently deletes a record. Like update, we scope by userId so
// users can only delete their own records.

export async function deleteRecord(id: string): Promise<ActionResult> {
  const userId = await requireUserId();

  const parsed = deleteRecordSchema.safeParse({ id });

  if (!parsed.success) {
    return { success: false, error: "Invalid record ID" };
  }

  try {
    // Delete join table rows first — Postgres enforces foreign keys,
    // so we can't delete the record while record_tags or
    // collection_records still reference it.
    await db
      .delete(recordTags)
      .where(eq(recordTags.recordId, parsed.data.id));
    await db
      .delete(collectionRecords)
      .where(eq(collectionRecords.recordId, parsed.data.id));
    // Manual connections (Phase 5) reference the record from EITHER column,
    // so clear both directions before deleting.
    await db
      .delete(recordLinks)
      .where(
        or(
          eq(recordLinks.recordId, parsed.data.id),
          eq(recordLinks.relatedRecordId, parsed.data.id),
        ),
      );

    const result = await db
      .delete(records)
      .where(and(eq(records.id, parsed.data.id), eq(records.userId, userId)))
      .returning();

    if (result.length === 0) {
      return { success: false, error: "Record not found" };
    }
  } catch (error) {
    logger.error("Failed to delete record", { error });
    return {
      success: false,
      error: "Failed to delete record. Please try again.",
    };
  }

  revalidatePath("/dashboard");

  return { success: true };
}
