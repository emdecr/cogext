// ============================================================================
// SAVE A RECORD
// ============================================================================
//
// Validates and inserts a record for a given user, then starts the background
// AI work (embedding, tagging, image analysis). Two callers:
//   - createRecord()     the server action behind the forms (session cookie)
//   - POST /api/capture  Apple Shortcuts (device key)
//
// NO AUTH CHECK HERE: it trusts `userId`, so callers must have verified it.
// That's why this is not in src/lib/actions/. Every export of a "use server"
// file can be called from a browser, and there this would let anyone save
// records as any user.
//
// For the same reason, nothing in here may read the session. A Shortcut has
// none, so e.g. addTagToRecord() would fail in the background, after the save
// already reported success.
//
// It doesn't call revalidatePath either; that's the caller's job.
// ============================================================================

import { eq } from "drizzle-orm";
import { db } from "@/db";
import { records } from "@/db/schema";
import { getLLMProvider } from "@/lib/ai";
import { analyzeImage } from "@/lib/ai/analyze-image";
import { embedRecord } from "@/lib/ai/embed-record";
import { logAiOutcome } from "@/lib/ai/usage";
import { logger } from "@/lib/logger";
import { linkTagByName } from "@/lib/tag-link";
import {
  createRecordSchema,
  type CreateRecordInput,
} from "@/lib/validations/records";

export type SaveRecordResult = {
  success: boolean;
  error?: string; // General error message
  fieldErrors?: Record<string, string[]>; // Per-field validation errors
  recordId?: string;
};

export async function saveRecord(
  userId: string,
  input: CreateRecordInput,
): Promise<SaveRecordResult> {
  // Step 1: Validate input
  // safeParse returns { success: true, data } or { success: false, error }
  // instead of throwing. This lets us return structured errors to the form.
  const parsed = createRecordSchema.safeParse(input);

  if (!parsed.success) {
    // .flatten() converts Zod's nested error format into a simpler
    // { fieldErrors: { title: ["Too short"], content: ["Required"] } }
    // shape that's easy to display in a form.
    return {
      success: false,
      error: "Please fix the errors below",
      fieldErrors: parsed.error.flatten().fieldErrors as Record<
        string,
        string[]
      >,
    };
  }

  // Step 2: Insert into database
  // parsed.data is the validated, typed input — safe to use.
  try {
    // .returning() gives us the inserted row back, including the
    // auto-generated ID. We need the ID to link tags to the record.
    const [created] = await db
      .insert(records)
      .values({
        userId,
        type: parsed.data.type,
        title: parsed.data.title || null,
        content: parsed.data.content,
        sourceUrl: parsed.data.sourceUrl || null,
        sourceAuthor: parsed.data.sourceAuthor || null,
        note: parsed.data.note || null,
        imagePath: parsed.data.imagePath || null,
        // Shelf fields — null for every other type. `?? null` (not `||`)
        // so a rating of 0 is preserved rather than coerced to null.
        rating: parsed.data.rating ?? null,
        shelfStatus: parsed.data.shelfStatus || null,
        dateFinished: parsed.data.dateFinished || null,
        releaseYear: parsed.data.releaseYear ?? null,
        subtitle: parsed.data.subtitle || null,
      })
      .returning();

    // Step 3: AI processing (async, non-blocking)
    // We kick off AI enhancement in the background. These run AFTER we
    // return success — the record is already saved and visible to the
    // user immediately. AI features layer on asynchronously.
    //
    // For non-image records: embed + tag run in parallel (independent).
    // For image records: we sequence them — analyze first, THEN embed + tag.
    //
    // WHY the different sequencing for images?
    //   embedRecord() re-fetches the record from the database before embedding.
    //   If we fired analysis and embedding at the same time, the embedding
    //   would grab "Image" (the placeholder) before the description lands.
    //   By awaiting analysis first and writing the description to the DB,
    //   the embedding step will always see the rich description.
    //
    //   Timeline for image records (all background, user sees none of this):
    //     0ms:      Record saved with content = "Image" (or user description)
    //     0ms:      Return success to user ← user sees "Record saved" here
    //     ~1-3s:    Claude Vision analyzes the image → description generated
    //     ~1-3s:    DB updated with rich description
    //     ~1-4s:    Embedding generated from description → stored in DB
    //     ~2-8s:    AI tags generated from description → linked to record
    //
    //   Timeline for other record types (parallel, faster):
    //     0ms:      Return success to user
    //     ~100ms:   Embedding generated
    //     ~1-5s:    AI tags generated

    const isImageRecord =
      parsed.data.type === "image" && !!parsed.data.imagePath;

    if (isImageRecord) {
      // Image path: analyze → update content → embed + tag in sequence
      (async () => {
        try {
          // ---- 1. Analyze the image with Claude Vision ----
          const description = await analyzeImage(parsed.data.imagePath!, userId);

          // ---- 2. Update the record's content with the description ----
          // Only update if we actually got a description back. If analysis
          // failed or was skipped (no API key), keep whatever the user typed.
          if (description) {
            await db
              .update(records)
              .set({ content: description, updatedAt: new Date() })
              .where(eq(records.id, created.id));
          }

          // If image analysis failed, skip embedding and tagging — without a
          // real description the LLM will hallucinate irrelevant tags.
          if (!description) return;

          // ---- 3. Embed the record ----
          // embedRecord() re-fetches the record from DB, so it picks up
          // the description we just wrote. This is intentional — the
          // embedding should represent the AI-generated description.
          await embedRecord(created.id);

          // ---- 4. Generate AI tags ----
          const llm = await getLLMProvider();
          const aiTags = await llm.generateTags(
            description,
            parsed.data.type,
            (outcome) => logAiOutcome({ userId, feature: "tagging" }, outcome),
          );

          await Promise.all(
            aiTags.map((tagName) =>
              linkTagByName(created.id, tagName, true),
            ),
          );
        } catch (err) {
          logger.error("Background image AI processing failed", { feature: "image_analysis", recordId: created.id, error: err });
        }
      })();
    } else {
      // Non-image path: embedding and tagging are independent, run in parallel.
      // Neither depends on the other's result, so no sequencing needed.

      // Generate embedding for semantic search
      embedRecord(created.id).catch((err) =>
        logger.error("Background embed failed", { feature: "embedding", recordId: created.id, error: err }),
      );

      // Generate AI tags
      (async () => {
        try {
          const llm = await getLLMProvider();
          const aiTags = await llm.generateTags(
            parsed.data.content,
            parsed.data.type,
            (outcome) => logAiOutcome({ userId, feature: "tagging" }, outcome),
          );

          await Promise.all(
            aiTags.map((tagName) =>
              linkTagByName(created.id, tagName, true),
            ),
          );
        } catch (err) {
          logger.error("Background AI tagging failed", { feature: "tagging", recordId: created.id, error: err });
        }
      })();
    }

    return { success: true, recordId: created.id };
  } catch (error) {
    logger.error("Failed to create record", { error });
    return {
      success: false,
      error: "Failed to create record. Please try again.",
    };
  }
}
