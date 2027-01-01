// ============================================================================
// CAPTURE REQUEST (POST /api/capture)
// ============================================================================
//
// Turns what a Shortcut sends into what to save. Pure, so it's unit-tested
// directly (capture.test.ts); the route does the key check and the saving.
//
//   { "text": "…", "url": "…", "type": "note|link|quote",
//     "author": "…", "note": "…" }
//
// Everything is optional except that there must be text or a url. Shortcuts
// send empty strings for blanks and "Note" from a menu, so both are accepted.
// Without a type: a URL (in either field) makes a link, anything else a note.
//
// Error messages are shown or spoken by the Shortcut, so they're sentences.
// ============================================================================

import { z } from "zod";
import {
  QUICK_TYPES,
  guessQuickType,
  splitLinkText,
} from "@/lib/quick-capture";
import type { CreateRecordInput } from "@/lib/validations/records";

export type Capture =
  // A link still needs its title looked up; see linkRecord().
  | { kind: "link"; url: string; comment: string; author?: string }
  | { kind: "record"; record: CreateRecordInput };

export type CaptureResult =
  | { ok: true; capture: Capture }
  | { ok: false; message: string };

const field = z
  .string()
  .trim()
  .optional()
  .transform((value) => value || undefined);

const bodySchema = z.object({
  text: field,
  url: field,
  type: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((value) => value || undefined)
    .pipe(z.enum(QUICK_TYPES).optional()),
  author: field,
  note: field,
});

const fail = (message: string): CaptureResult => ({ ok: false, message });

export function parseCapture(body: unknown): CaptureResult {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    const name = parsed.error.issues[0].path[0];
    if (name === undefined) return fail("Send a JSON dictionary with text or a url.");
    return fail(
      name === "type"
        ? "The type must be note, link or quote."
        : `"${String(name)}" must be text.`,
    );
  }

  const { text, url, author, note } = parsed.data;
  if (!text && !url) return fail("There was nothing to save.");

  const type = parsed.data.type ?? (url ? "link" : guessQuickType(text!));

  if (type === "link") {
    // The URL can be in its own field or somewhere in the text, like on /quick.
    const found = splitLinkText(url ?? text!);
    const link = found && url ? { ...found, comment: text ?? "" } : found;
    if (!link) return fail("That needs a link starting with http:// or https://.");
    return {
      ok: true,
      capture: {
        kind: "link",
        url: link.url,
        comment: [link.comment, note].filter(Boolean).join("\n\n"),
        author,
      },
    };
  }

  return {
    ok: true,
    capture: {
      kind: "record",
      record: {
        type,
        content: text ?? url!,
        sourceUrl: url,
        sourceAuthor: author,
        note,
      },
    },
  };
}
