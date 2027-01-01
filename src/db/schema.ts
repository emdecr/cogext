// ============================================================================
// DATABASE SCHEMA
// ============================================================================
//
// This file defines every table in our database using Drizzle's schema API.
// It serves double duty:
//   1. It's the source of truth for our database structure (used by Drizzle Kit
//      to generate SQL migrations).
//   2. It generates TypeScript types automatically — so when we query a table,
//      TypeScript knows exactly what fields we get back.
//
// When you change this file (add a column, rename a table, etc.), you run
// `npx drizzle-kit generate` and Drizzle creates a SQL migration file
// describing the change. Then `npx drizzle-kit migrate` applies it to
// your actual database.
// ============================================================================

import { relations, sql } from "drizzle-orm";
import {
  pgTable,    // creates a Postgres table definition
  uuid,       // UUID column type (e.g., '550e8400-e29b-41d4-a716-446655440000')
  text,       // variable-length text (no length limit in Postgres)
  boolean,    // true/false
  timestamp,  // date + time
  date,       // date only (no time)
  integer,    // whole number
  real,       // single-precision float (used for book star ratings)
  pgEnum,     // Postgres ENUM type (a column restricted to specific values)
  jsonb,      // JSON stored in binary format (queryable, indexable)
  primaryKey, // composite primary key (for join tables)
  vector,     // pgvector column — stores embeddings as arrays of floats
  index,      // database index for query performance
  uniqueIndex,// unique index (used for the undirected record-link pair)
  check,      // table-level CHECK constraint
} from "drizzle-orm/pg-core";
import type { Recommendation } from "@/lib/ai/recommendations";

// ============================================================================
// ENUMS
// ============================================================================
// Postgres ENUMs are custom types that restrict a column to a set of values.
// Think of them like TypeScript union types, but enforced at the database level.
// If you try to insert "banana" into a recordType column, Postgres will reject it.

// The types of content a user can save.
//
// NOTE on "article": retired from the create UI (link covers it for now) but
// intentionally KEPT in the enum so existing article records still validate,
// render, and edit — and so it's a one-line change to re-offer it later.
// Removing an enum value in Postgres is destructive; don't drop it.
export const recordTypeEnum = pgEnum("record_type", [
  "image",
  "quote",
  "article",
  "link",
  "note",
  "book",
  "movie",
  "show",
  "music",
]);

// Shelf status for "shelf" records (book, movie, show, music). Medium-neutral values;
// each type supplies its own labels (Want to read / Watching / Read …) — see
// SHELF_META in src/lib/validations/records.ts. Nullable on the record — only
// shelf types set it. Replaced the book-only reading_status (0013 added and
// backfilled it; 0014 dropped the legacy columns).
export const shelfStatusEnum = pgEnum("shelf_status", [
  "want",
  "in_progress",
  "done",
]);

// Conversation scope — what subset of records the AI should search.
export const scopeTypeEnum = pgEnum("scope_type", [
  "all",
  "collection",
  "tag",
  "date_range",
]);

// Who sent a message in a conversation.
export const messageRoleEnum = pgEnum("message_role", ["user", "assistant"]);

// Which app feature triggered the AI call.
// This is what gives usage rows context that the API dashboard can't —
// e.g. "how much did reflections cost this month?"
export const aiFeatureEnum = pgEnum("ai_feature", [
  "chat",
  "reflection",
  "profile",
  "recommendation",
  "image_analysis",
  "tagging",
  // Voyage/Ollama embedding calls (record saves, search queries, chat RAG).
  // Added with the AI failure-alerts plan (2026-10-21).
  "embedding",
]);

// Which AI provider handled the request.
export const aiProviderEnum = pgEnum("ai_provider", ["claude", "ollama", "voyage"]);

// Outcome of an AI call. "error" rows carry 0 tokens plus error_kind /
// error_message; "refusal" rows keep their (billed) tokens. See
// src/lib/ai/usage.ts and plans/2026-10-21-ai-failure-alerts.md.
export const aiCallStatusEnum = pgEnum("ai_call_status", ["ok", "error", "refusal"]);

// Auth/audit events — what happened on the authentication surface. Kept as an
// enum for validation; adding a new event type is a one-line change here plus a
// migration.
export const authEventTypeEnum = pgEnum("auth_event_type", [
  "login_success",
  "login_failure",
  "register",
  "register_blocked",
  "logout",
  // Apple Shortcuts (see device_keys)
  "device_key_created",
  "device_key_revoked",
  "capture_rejected", // /api/capture called with a missing, wrong or revoked key
]);

// ============================================================================
// USERS
// ============================================================================
// The users table. Every other table references back to this via user_id.

export const users = pgTable("users", {
  // uuid() creates a UUID column. .primaryKey() makes it the table's PK.
  // .defaultRandom() tells Postgres to auto-generate a UUID if we don't
  // provide one on insert — using gen_random_uuid() under the hood.
  id: uuid("id").primaryKey().defaultRandom(),

  // .notNull() means this column MUST have a value — inserts without it
  // will fail. .unique() adds a unique constraint — no two users can have
  // the same email.
  email: text("email").notNull().unique(),

  // The bcrypt hash of the user's password. We NEVER store raw passwords.
  passwordHash: text("password_hash").notNull(),

  // .defaultNow() sets the value to the current timestamp on insert.
  // We use "with time zone" (timestamptz) so Postgres stores the UTC offset.
  // Without it, Postgres assumes the server's timezone, which is fragile.
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ============================================================================
// RECORDS
// ============================================================================
// The core table — everything a user saves (images, quotes, articles, etc.).

export const records = pgTable("records", {
  id: uuid("id").primaryKey().defaultRandom(),

  // Foreign key: links this record to a user.
  // .notNull() means every record MUST belong to a user.
  // .references() creates a FK constraint — Postgres will reject inserts
  // if the user_id doesn't exist in the users table.
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),

  // Uses our enum. Drizzle maps this to the Postgres ENUM type we defined above.
  type: recordTypeEnum("type").notNull(),

  // Nullable by default (no .notNull()) — title can be AI-generated later.
  title: text("title"),

  // The main body: quote text, article excerpt, note body, etc.
  content: text("content").notNull(),

  // Where the content came from (e.g., a URL). Nullable because not
  // everything has a source (like a note you type yourself).
  sourceUrl: text("source_url"),

  // Who created the original content. Useful for:
  //   - Quotes: "Marcus Aurelius", "Maya Angelou"
  //   - Articles: "Jane Smith", "The New York Times"
  //   - Links: the author of the page
  // Nullable because notes and images typically don't have an author.
  sourceAuthor: text("source_author"),

  // Path to the image in object storage (local filesystem or S3/MinIO).
  // Nullable because only image-type records have this.
  imagePath: text("image_path"),

  // User's personal annotation on the record (separate from content).
  note: text("note"),

  // ---- Shelf fields (book, movie, show, music) ----
  // All nullable — only shelf records populate these; every other record type
  // leaves them null.

  // Star rating on a 0–5 scale, stored as a real so half/decimal ratings from
  // imported data survive (e.g. site data was /10 → normalized to /5).
  rating: real("rating"),

  // Where the record sits on the shelf: want / in_progress / done.
  shelfStatus: shelfStatusEnum("shelf_status"),

  // Date finished (read / watched). `date` (no time) — a log only cares about
  // the day.
  dateFinished: date("date_finished"),

  // Release / publication year. Disambiguates remakes ("Dune" 1984 vs 2021).
  releaseYear: integer("release_year"),

  // Subtitle ("A Novel", "The Making of the Atomic Bomb"). Only the book form
  // shows it today (SHELF_META.hasSubtitle), but the column is type-neutral so
  // turning it on for another medium needs no migration.
  subtitle: text("subtitle"),

  // The embedding vector — 1024 floats representing the "meaning" of this
  // record's content. Generated by Voyage AI (voyage-4-lite).
  // Used by pgvector for semantic search (cosine similarity).
  //
  // Nullable because:
  //   1. Embedding happens async after record creation
  //   2. The embedding API might be down — we don't want to block saving
  //   3. Old records created before embeddings existed won't have one yet
  embedding: vector("embedding", { dimensions: 1024 }),

  // Which model generated the embedding above. Stored so we know:
  //   1. Whether a record needs re-embedding after a model switch
  //   2. Which records are comparable (same model = same vector space)
  //
  // Example values: "voyage-4-lite", "text-embedding-3-small"
  // When switching models, a migration script can query:
  //   SELECT id FROM records WHERE embedding_model != 'new-model-name'
  //   → those are the records that need re-embedding
  embeddingModel: text("embedding_model"),

  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),

  // updatedAt doesn't auto-update in Postgres (unlike MySQL).
  // We'll need to set this manually in our app code on updates,
  // or add a database trigger later.
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}, (table) => [
  // HNSW index for fast cosine similarity search on embeddings.
  //
  // Without an index, pgvector scans EVERY row and computes distance —
  // fine for hundreds of records, slow for thousands+.
  //
  // HNSW (Hierarchical Navigable Small World) is a graph-based index
  // that trades a bit of accuracy for much faster search. It finds
  // approximate nearest neighbors, which is good enough for search
  // (we don't need the mathematically perfect top-10, just good results).
  //
  // vector_cosine_ops tells pgvector to use cosine distance, which
  // measures angle between vectors (ignoring magnitude). This is the
  // standard for text embeddings.
  index("records_embedding_idx")
    .using("hnsw", table.embedding.op("vector_cosine_ops")),
]);

// ============================================================================
// TAGS
// ============================================================================
// Tags can be user-created ("recipes") or AI-generated ("contains-code").
// They're shared across all users — the connection to records happens
// through the record_tags join table below.

export const tags = pgTable("tags", {
  id: uuid("id").primaryKey().defaultRandom(),

  name: text("name").notNull().unique(),

  // Distinguishes AI-suggested tags from user-created ones.
  // Useful for UI (show AI tags differently) and for letting users
  // delete AI tags without affecting their manually created ones.
  isAi: boolean("is_ai").notNull().default(false),

  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ============================================================================
// RECORD_TAGS (Join Table)
// ============================================================================
// A "join table" (also called a "junction table" or "bridge table") connects
// two tables in a many-to-many relationship:
//   - One record can have many tags
//   - One tag can belong to many records
//
// Without this table, you'd have to either:
//   - Put a tag_id on records (but then a record can only have ONE tag)
//   - Put a record_id on tags (but then a tag can only belong to ONE record)
//
// The join table solves this by storing pairs of (record_id, tag_id).

export const recordTags = pgTable(
  "record_tags",
  {
    recordId: uuid("record_id")
      .notNull()
      .references(() => records.id),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id),
  },
  // This table has a COMPOSITE primary key — the combination of both columns
  // is the PK. This means the same tag can't be applied to the same record
  // twice, but the same tag CAN appear in multiple rows (for different records).
  (table) => [primaryKey({ columns: [table.recordId, table.tagId] })],
);

// ============================================================================
// RECORD LINKS (manual, user-authored connections)
// ============================================================================
// Phase 5 of plans/2026-07-24-record-urls-and-reflection-refs.md. A deliberate
// connection the user draws between two of their records, with an optional
// free-text `note` explaining WHY they connect (the point of the feature).
//
// Stored as a single DIRECTED row (recordId = the record it was added from),
// but displayed UNDIRECTED — queries look at both columns so a backlink shows
// on both records without a second row. The unique index below is on the
// unordered pair so (A→B) and a later (B→A) collide rather than duplicating.
export const recordLinks = pgTable(
  "record_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    recordId: uuid("record_id")
      .notNull()
      .references(() => records.id),
    relatedRecordId: uuid("related_record_id")
      .notNull()
      .references(() => records.id),
    // Why these two connect. Nullable — a link without a note is still valid.
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // A record can't link to itself.
    check("record_links_no_self", sql`${t.recordId} <> ${t.relatedRecordId}`),
    // Undirected uniqueness: index the unordered pair (least, greatest) so the
    // same connection can't be stored twice in either direction.
    uniqueIndex("record_links_pair_uniq").on(
      sql`least(${t.recordId}, ${t.relatedRecordId})`,
      sql`greatest(${t.recordId}, ${t.relatedRecordId})`,
    ),
  ],
);

// ============================================================================
// COLLECTIONS
// ============================================================================
// User-created groups of records (like folders or albums).
// e.g., "Design Inspiration", "Recipes to Try", "Work Research"

export const collections = pgTable("collections", {
  id: uuid("id").primaryKey().defaultRandom(),

  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),

  name: text("name").notNull(),

  description: text("description"),

  // Path to a cover image in object storage.
  coverImage: text("cover_image"),

  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ============================================================================
// COLLECTION_RECORDS (Join Table)
// ============================================================================
// Another many-to-many: a collection has many records, a record can be in
// many collections. The `position` column lets users manually order records
// within a collection (drag-and-drop reordering).

export const collectionRecords = pgTable(
  "collection_records",
  {
    collectionId: uuid("collection_id")
      .notNull()
      .references(() => collections.id),
    recordId: uuid("record_id")
      .notNull()
      .references(() => records.id),

    // For manual ordering within a collection. Lower = first.
    // We use integers with gaps (10, 20, 30...) so inserting between
    // two items doesn't require renumbering everything.
    position: integer("position").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.collectionId, table.recordId] })],
);

// ============================================================================
// AI_PROFILE
// ============================================================================
// Stores the AI's learned understanding of the user — interests, patterns,
// recurring themes. This is built up over time as the user saves records
// and has conversations. Used to personalize AI responses and reflections.

export const aiProfile = pgTable("ai_profile", {
  id: uuid("id").primaryKey().defaultRandom(),

  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),

  // JSONB stores arbitrary JSON. Unlike a regular JSON column, JSONB is
  // stored in a binary format that Postgres can index and query into.
  // We use it here because the profile structure will evolve over time —
  // we don't want to add a new column every time we track a new pattern.
  profileData: jsonb("profile_data").notNull().default({}),

  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ============================================================================
// CONVERSATIONS
// ============================================================================
// A conversation is a chat session between the user and the AI.
// Each conversation can be scoped to a subset of records (e.g., "only
// search within my 'Design' collection" or "only look at records
// tagged 'architecture'").

export const conversations = pgTable("conversations", {
  id: uuid("id").primaryKey().defaultRandom(),

  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),

  title: text("title").notNull(),

  // What subset of records the AI should search for context.
  scope: scopeTypeEnum("scope_type").notNull().default("all"),

  // The value that goes with the scope. For "collection" scope, this is
  // the collection ID. For "tag", it's the tag name. For "all", it's null.
  scopeValue: text("scope_value"),

  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ============================================================================
// MESSAGES
// ============================================================================
// Individual messages within a conversation. Stored in order so we can
// reconstruct the conversation history for the AI context window.

export const messages = pgTable("messages", {
  id: uuid("id").primaryKey().defaultRandom(),

  conversationId: uuid("conversation_id")
    .notNull()
    .references(() => conversations.id),

  // "user" or "assistant" — maps to the standard LLM message format.
  role: messageRoleEnum("role").notNull(),

  content: text("content").notNull(),

  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ============================================================================
// REFLECTIONS
// ============================================================================
// AI-generated weekly reflections — summaries of what the user saved,
// patterns noticed, connections between records, etc.

export const reflections = pgTable("reflections", {
  id: uuid("id").primaryKey().defaultRandom(),

  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),

  // The reflection content (markdown).
  content: text("content").notNull(),

  // Structured media recommendations that pair with the reflection.
  //
  // We use JSONB here because recommendations are naturally nested data:
  // an array of small objects with a few fields each. A separate table would
  // make sense if we needed to query recommendations independently, but for
  // now they behave like part of the reflection document.
  //
  // Nullable on purpose: old reflections were created before this feature
  // existed. The app normalizes null -> [] so older rows still behave like
  // "a reflection with no recommendations".
  recommendations: jsonb("recommendations").$type<Recommendation[]>(),

  // The time period this reflection covers.
  periodStart: date("period_start").notNull(),
  periodEnd: date("period_end").notNull(),

  // Has the user seen this reflection?
  isRead: boolean("is_read").notNull().default(false),

  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ============================================================================
// AI USAGE
// ============================================================================
// Tracks token consumption per AI call. Every time the app talks to Claude
// or Ollama, a row lands here with:
//   - which feature triggered the call (chat, reflection, etc.)
//   - which provider + model handled it
//   - how many input/output tokens were used
//   - an optional FK to the conversation or reflection that owns the call
//
// This gives you cost visibility that the Anthropic dashboard can't:
// "my reflections used 45k tokens this month" or "conversation X is my
// most expensive conversation."

export const aiUsage = pgTable(
  "ai_usage",
  {
  id: uuid("id").primaryKey().defaultRandom(),

  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),

  feature: aiFeatureEnum("feature").notNull(),
  provider: aiProviderEnum("provider").notNull(),

  // The specific model used, e.g. "claude-sonnet-5-5", "llama3.2:1b".
  // Stored as text (not an enum) because models change frequently — you
  // don't want a migration every time Anthropic ships a new model.
  model: text("model").notNull(),

  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),

  // Success or failure of the call. Existing rows backfill as "ok".
  status: aiCallStatusEnum("status").notNull().default("ok"),

  // For status "error": a normalized category from classifyAiError()
  // (auth, rate_limit, timeout, ...) — never raw provider text.
  errorKind: text("error_kind"),

  // For status "error": the provider's error text, truncated to 300 chars.
  // Never prompt or record content.
  errorMessage: text("error_message"),

  // Optional links to the domain object that triggered this call.
  // Only chat and reflections have a natural parent; for other features
  // (profile, image_analysis, tagging) these stay null and the feature
  // label alone provides enough context.
  conversationId: uuid("conversation_id").references(() => conversations.id),
  reflectionId: uuid("reflection_id").references(() => reflections.id),

  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  },
  (table) => [
    // Every read is time-windowed: AI spend (7d/30d), the alert check
    // (last N hours), the System tab's last-used lookup.
    index("ai_usage_created_at_idx").on(table.createdAt),
  ]
);

// ============================================================================
// AUTH EVENTS (audit log)
// ============================================================================
// Append-only log of authentication activity — logins (success + failure),
// registrations, blocked-registration attempts, and logouts. Powers
// admin/observability: "did anyone sign up?", "is someone brute-forcing a
// login?". Failed logins are the security-valuable rows, and they persist
// across restarts (unlike the in-memory rate limiter).
//
// No FK on user_id on purpose: the audit trail should survive even if the user
// row is later deleted, and failed logins reference emails with no user at all.
export const authEvents = pgTable(
  "auth_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    eventType: authEventTypeEnum("event_type").notNull(),

    // The email involved. For login_failure this is the ATTEMPTED email, which
    // may not correspond to any user — stored separately from userId.
    email: text("email"),

    // The user, when known. Null for failed logins against a non-existent
    // email and for register_blocked.
    userId: uuid("user_id"),

    // Request context, for spotting patterns (scanning, brute force).
    ip: text("ip"),
    userAgent: text("user_agent"),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // Reads are "most recent events" and "events of type X" — index both.
    index("auth_events_created_at_idx").on(table.createdAt),
    index("auth_events_event_type_idx").on(table.eventType),
  ]
);

// ============================================================================
// DEVICE KEYS
// ============================================================================
// Keys that let an Apple Shortcut save records through POST /api/capture, which
// can't use the session cookie. A key belongs to one user and can only add.
//
// Only a hash is stored; the key itself is shown once, when it's made. Revoked
// rows are kept, so the Devices page can still say what had access and when.
// scripts/backup.sh leaves this table's rows out, so restoring an old backup
// can't bring a revoked key back to life.
export const deviceKeys = pgTable(
  "device_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),

    // What the user calls it, e.g. "iPhone".
    name: text("name").notNull(),

    // SHA-256 of the key. A fast hash is fine here (unlike for passwords): the
    // key is 32 random bytes, so there's nothing to guess.
    keyHash: text("key_hash").notNull().unique(),

    // Last 4 characters, to tell keys apart on the Devices page.
    hint: text("hint").notNull(),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [index("device_keys_user_id_idx").on(table.userId)]
);

// ============================================================================
// RELATIONS
// ============================================================================
// Drizzle relations don't change the database — they're a TypeScript-only
// concept that tells Drizzle how tables connect. This enables the
// "relational query" API where you can do things like:
//
//   db.query.users.findFirst({
//     with: { records: true }  // auto-joins and returns nested records
//   })
//
// Without relations defined, you'd have to write manual joins every time.

export const usersRelations = relations(users, ({ many }) => ({
  // A user has many records, collections, conversations, and reflections.
  records: many(records),
  collections: many(collections),
  conversations: many(conversations),
  reflections: many(reflections),
}));

export const recordsRelations = relations(records, ({ one, many }) => ({
  // Each record belongs to one user. We specify the field/reference pair
  // so Drizzle knows which columns to join on.
  user: one(users, {
    fields: [records.userId],
    references: [users.id],
  }),
  // A record can have many tags (through the join table).
  recordTags: many(recordTags),
  // A record can be in many collections (through the join table).
  collectionRecords: many(collectionRecords),
}));

export const tagsRelations = relations(tags, ({ many }) => ({
  recordTags: many(recordTags),
}));

export const recordTagsRelations = relations(recordTags, ({ one }) => ({
  // Each row in the join table points to exactly one record and one tag.
  record: one(records, {
    fields: [recordTags.recordId],
    references: [records.id],
  }),
  tag: one(tags, {
    fields: [recordTags.tagId],
    references: [tags.id],
  }),
}));

export const recordLinksRelations = relations(recordLinks, ({ one }) => ({
  user: one(users, {
    fields: [recordLinks.userId],
    references: [users.id],
  }),
  // Two FKs to records — disambiguated by relationName so Drizzle can tell the
  // "from" side apart from the "to" side.
  record: one(records, {
    fields: [recordLinks.recordId],
    references: [records.id],
    relationName: "recordLinkSource",
  }),
  relatedRecord: one(records, {
    fields: [recordLinks.relatedRecordId],
    references: [records.id],
    relationName: "recordLinkTarget",
  }),
}));

export const collectionsRelations = relations(collections, ({ one, many }) => ({
  user: one(users, {
    fields: [collections.userId],
    references: [users.id],
  }),
  collectionRecords: many(collectionRecords),
}));

export const collectionRecordsRelations = relations(
  collectionRecords,
  ({ one }) => ({
    collection: one(collections, {
      fields: [collectionRecords.collectionId],
      references: [collections.id],
    }),
    record: one(records, {
      fields: [collectionRecords.recordId],
      references: [records.id],
    }),
  }),
);

export const conversationsRelations = relations(
  conversations,
  ({ one, many }) => ({
    user: one(users, {
      fields: [conversations.userId],
      references: [users.id],
    }),
    messages: many(messages),
  }),
);

export const messagesRelations = relations(messages, ({ one }) => ({
  conversation: one(conversations, {
    fields: [messages.conversationId],
    references: [conversations.id],
  }),
}));

export const reflectionsRelations = relations(reflections, ({ one }) => ({
  user: one(users, {
    fields: [reflections.userId],
    references: [users.id],
  }),
}));

export const aiUsageRelations = relations(aiUsage, ({ one }) => ({
  user: one(users, {
    fields: [aiUsage.userId],
    references: [users.id],
  }),
  conversation: one(conversations, {
    fields: [aiUsage.conversationId],
    references: [conversations.id],
  }),
  reflection: one(reflections, {
    fields: [aiUsage.reflectionId],
    references: [reflections.id],
  }),
}));
