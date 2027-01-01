// ============================================================================
// RECORD VALIDATION SCHEMAS
// ============================================================================
//
// Zod schemas for validating record data at the boundary — when user input
// arrives before it touches the database. Each schema defines:
//   1. The shape of valid data (which fields, what types)
//   2. Constraints (min length, required vs optional, allowed values)
//   3. Error messages (what to show the user when validation fails)
//
// We also export TypeScript types inferred from these schemas using
// z.infer<>. This means we define the shape ONCE and get both runtime
// validation AND compile-time type safety.
// ============================================================================

import { z } from "zod";

// Upper bound for long-form text fields (content, note). Generous enough for
// real long-form prose (~16k words) while bounding request payload size — the
// rate limiter and DB are single-instance (see CLAUDE.md), so an unbounded
// body is a real DoS lever. Not a product limit anyone should hit in practice.
export const MAX_TEXT_LENGTH = 100_000;

// The allowed record types — must match our Postgres ENUM in schema.ts.
// This is the CANONICAL set used for validation and the shared RecordType.
// It includes "article" even though we no longer offer it in the create UI
// (see CREATABLE_RECORD_TYPES) so existing article records still validate on
// edit and it's trivial to re-enable later.
export const RECORD_TYPES = [
  "image",
  "quote",
  "article",
  "link",
  "note",
  "book",
  "movie",
  "show",
  "music",
] as const;

// The single source of truth for a record's type across the app. Import this
// instead of re-declaring the union inline in components.
export type RecordType = (typeof RECORD_TYPES)[number];

// The subset a user can actually CREATE from the UI (type pills, filter bar).
// "article" is retired for now — link covers it. Add it back here to re-offer.
export const CREATABLE_RECORD_TYPES = [
  "note",
  "quote",
  "link",
  "image",
  "book",
  "movie",
  "show",
  "music",
] as const satisfies readonly RecordType[];

// ---- Shelf records (book, movie, show, music) ----
// "Shelf" types share rating / status / date finished / release year and an
// optional cover or poster. Behavior is shared; only the wording differs, and
// that lives in SHELF_META. Add a medium (podcast, game…) by adding it here,
// to RECORD_TYPES, and to SHELF_META.
export const SHELF_TYPES = ["book", "movie", "show", "music"] as const satisfies readonly RecordType[];
export type ShelfType = (typeof SHELF_TYPES)[number];

export function isShelfType(type: string | null | undefined): type is ShelfType {
  return (SHELF_TYPES as readonly string[]).includes(type ?? "");
}

// Medium-neutral shelf status — must match shelfStatusEnum in schema.ts.
export const SHELF_STATUSES = ["want", "in_progress", "done"] as const;
export type ShelfStatus = (typeof SHELF_STATUSES)[number];

export type ShelfMeta = {
  statusLabels: Record<ShelfStatus, string>;
  // Form/detail label for dateFinished.
  dateLabel: string;
  // Card prefix before the date: "Read 3/4/2026", "Watched 3/4/2026".
  doneVerb: string;
  // Label for sourceAuthor.
  creatorLabel: string;
  creatorPlaceholder: string;
  // What the optional image is called.
  imageLabel: string;
  // Whether the forms offer a Subtitle field (the column exists for all types).
  hasSubtitle: boolean;
};

const WATCH_STATUS_LABELS: Record<ShelfStatus, string> = {
  want: "Want to watch",
  in_progress: "Watching",
  done: "Watched",
};

export const SHELF_META: Record<ShelfType, ShelfMeta> = {
  book: {
    statusLabels: {
      want: "Want to read",
      in_progress: "Currently reading",
      done: "Read",
    },
    dateLabel: "Date read",
    doneVerb: "Read",
    creatorLabel: "Author",
    creatorPlaceholder: "Who wrote this?",
    imageLabel: "Cover",
    hasSubtitle: true,
  },
  movie: {
    statusLabels: WATCH_STATUS_LABELS,
    dateLabel: "Date watched",
    doneVerb: "Watched",
    creatorLabel: "Director",
    creatorPlaceholder: "Who directed it?",
    imageLabel: "Poster",
    hasSubtitle: false,
  },
  show: {
    statusLabels: WATCH_STATUS_LABELS,
    dateLabel: "Date finished",
    doneVerb: "Finished",
    creatorLabel: "Creator",
    creatorPlaceholder: "Who created it?",
    imageLabel: "Poster",
    hasSubtitle: false,
  },
  // One record per release: album, EP or single. Tracks go in the note.
  // The shelf tracks owning the release (a record collection), not listening:
  // in_progress is a placed order or pre-order, done is in hand.
  music: {
    statusLabels: {
      want: "Want to own",
      in_progress: "On order",
      done: "Owned",
    },
    dateLabel: "Date acquired",
    doneVerb: "Acquired",
    creatorLabel: "Artist",
    creatorPlaceholder: "Who made it?",
    imageLabel: "Cover",
    hasSubtitle: false,
  },
};

// Compact DTO for the emergent "Related" list (Phase 4). Lives here rather than
// in the records server-actions module because that file is "use server" (only
// async functions may be exported) and this type is imported by client
// components. Produced by getRelatedRecords().
export type RelatedRecord = {
  id: string;
  type: string;
  title: string | null;
  // Plain-text (markdown-stripped), truncated content — shown on non-image
  // cards. Image records render the image alone, so this is ignored for them.
  preview: string;
  imagePath: string | null;
  sourceAuthor: string | null;
};

// A manual, user-authored connection (Phase 5) as seen from one record: the
// "other" record it links to, plus the link id and the optional "why" note.
// Reuses RelatedRecord for the other record so the same card renders both the
// emergent "Related" list and the manual "Connections" list.
export type RecordConnection = {
  linkId: string;
  note: string | null;
  record: RelatedRecord;
};

// A row in the editor's `[[` record picker (lookupRecords). `label` is the
// title, or a content excerpt for untitled records — it becomes the chip text.
export type RecordLookupResult = {
  id: string;
  type: RecordType;
  label: string;
  sourceAuthor: string | null;
  imagePath: string | null;
};

// ============================================================================
// CREATE RECORD
// ============================================================================
// Used when a user saves a new record. Different record types have
// different required fields:
//   - A "note" needs content but not a sourceUrl
//   - A "link" needs a sourceUrl
//   - An "image" needs imagePath (handled separately via file upload)
//   - A "quote" needs content (the quote text)
//
// The shared field shape. Kept as a plain object (no cross-field refinement)
// so updateRecordSchema can still call .partial() on it — a .refine() turns
// the schema into a ZodEffects, which has no .partial(). The link rule below
// is layered on top for both create and update.

const recordFieldsSchema = z.object({
  // z.enum() restricts the value to the exact strings in the array.
  // Anything else (like "banana") will fail validation.
  type: z.enum(RECORD_TYPES, {
    // Custom error message when an invalid type is provided.
    error: "Please select a valid record type",
  }),

  // .trim() removes leading/trailing whitespace before validation.
  // .optional() means the field can be undefined (not provided at all).
  // This is different from .nullable() which allows null.
  // We use optional because the form might not include a title field,
  // and the AI can auto-generate titles later.
  title: z.string().trim().optional(),

  // Content is required and must be at least 1 character after trimming.
  // .min(1) after .trim() effectively means "not empty or only whitespace."
  content: z
    .string()
    .trim()
    .min(1, "Content is required")
    .max(MAX_TEXT_LENGTH, "Content is too long"),

  // URL validation: .url() checks that it's a valid URL format.
  // .optional() because not all record types have a source URL.
  // The empty string check with .or() handles the case where the form
  // sends an empty string for an unfilled URL field — we transform
  // that to undefined so it becomes null in the database.
  sourceUrl: z
    .url("Please enter a valid URL")
    .optional()
    .or(z.literal("")),

  // Who created the original content (quote author, article writer, etc.)
  sourceAuthor: z.string().trim().optional(),

  // User's personal note/annotation on the record.
  note: z.string().trim().max(MAX_TEXT_LENGTH, "Note is too long").optional(),

  // Path to uploaded image in storage (e.g., "/uploads/abc-123.jpg").
  // Set by the upload API route, not by the user directly.
  // Optional because only image-type records have this.
  imagePath: z.string().optional(),

  // ---- Shelf fields (book, movie, show, music) ----
  // All optional; only shelf records send them. Validation stays permissive
  // for other types (they simply omit these).

  // Star rating, 0–5 (decimal allowed, e.g. 4.5).
  rating: z
    .number()
    .min(0, "Rating must be between 0 and 5")
    .max(5, "Rating must be between 0 and 5")
    .optional(),

  // Shelf status (want / in_progress / done).
  shelfStatus: z.enum(SHELF_STATUSES).optional(),

  // Date finished — read or watched (ISO "YYYY-MM-DD"). Empty string from an
  // unfilled form field is allowed and normalized to null in the action.
  dateFinished: z.iso.date().optional().or(z.literal("")),

  // Release / publication year.
  releaseYear: z
    .number()
    .int("Year must be a whole number")
    .min(1, "Year must be between 1 and 9999")
    .max(9999, "Year must be between 1 and 9999")
    .optional(),

  // Subtitle (books today; see SHELF_META.hasSubtitle).
  subtitle: z.string().trim().max(500, "Subtitle is too long").optional(),
});

// Cross-field rule: a link record must carry a Source URL — the URL is the
// whole point of a link. Enforced on both create and update; the error is
// attached to the `sourceUrl` field so forms show it in the right place.
// (Other types keep sourceUrl optional.)
function linkRequiresSourceUrl(data: {
  type?: string;
  sourceUrl?: string;
}): boolean {
  return !(data.type === "link" && !data.sourceUrl?.trim());
}
const linkSourceUrlIssue = {
  path: ["sourceUrl"],
  message: "Source URL is required for links",
};

export const createRecordSchema = recordFieldsSchema.refine(
  linkRequiresSourceUrl,
  linkSourceUrlIssue,
);

// Infer the TypeScript type from the schema.
// This is equivalent to writing the type manually, but stays in sync
// automatically if we change the schema.
export type CreateRecordInput = z.infer<typeof createRecordSchema>;

// ============================================================================
// UPDATE RECORD
// ============================================================================
// .partial() makes ALL fields optional — you only need to send the
// fields you want to change. This is how PATCH-style updates work:
// send { title: "New Title" } and only the title changes.
//
// We extend it with a required `id` field since you need to know
// WHICH record to update.

// The link rule applies to updates too. It only triggers when `type` is
// present in the payload — so the edit form sends `type` for link records to
// keep the rule enforceable when clearing the URL.
export const updateRecordSchema = recordFieldsSchema
  .partial()
  .extend({
    id: z.uuid("Invalid record ID"),
  })
  .refine(linkRequiresSourceUrl, linkSourceUrlIssue);

export type UpdateRecordInput = z.infer<typeof updateRecordSchema>;

// ============================================================================
// DELETE RECORD
// ============================================================================
// Simple — just need the ID.

export const deleteRecordSchema = z.object({
  id: z.uuid("Invalid record ID"),
});

export type DeleteRecordInput = z.infer<typeof deleteRecordSchema>;
