// ============================================================================
// QUICK CAPTURE: TEXT RULES
// ============================================================================
//
// The pure parts of quick capture, shared by the /quick page and the Shortcuts
// endpoint (/api/capture): what type is this text, how does a pasted link split
// into a URL and a comment, and what does a saved link or photo contain. No React and no
// I/O, so it's unit-tested directly (quick-capture.test.ts).
// ============================================================================

import type { UrlMetadata } from "@/lib/url-metadata-parse";
import {
  MAX_TEXT_LENGTH,
  type CreateRecordInput,
} from "@/lib/validations/records";

export const QUICK_TYPES = ["note", "link", "quote"] as const;
export type QuickType = (typeof QUICK_TYPES)[number];

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The type to preselect. Only text that is nothing but a URL counts as a link:
 * a thought that happens to mention one is still a note.
 */
export function guessQuickType(text: string): QuickType {
  const trimmed = text.trim();
  return /^https?:\/\/\S+$/i.test(trimmed) && isHttpUrl(trimmed)
    ? "link"
    : "note";
}

/**
 * Where a URL ends inside a sentence. Trailing punctuation belongs to the
 * sentence, and so does a ")" with no "(" in the URL: "(see https://a.com/b)".
 * A balanced one is part of the URL: https://en.wikipedia.org/wiki/A_(b)
 */
function trimSentenceEnd(url: string): string {
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1];
    const kept = url.slice(0, end);
    const unmatched =
      last === ")" && kept.split(")").length > kept.split("(").length;
    if (!unmatched && !/[.,;:!?'"]/.test(last)) break;
    end--;
  }
  return url.slice(0, end);
}

/**
 * Split link text into the URL and whatever else was typed, which becomes the
 * record's note. Other apps often paste "Article title https://…". Returns null
 * if there's no URL.
 */
export function splitLinkText(
  text: string,
): { url: string; comment: string } | null {
  const match = text.match(/https?:\/\/\S+/i);
  if (!match) return null;

  // On its own, the URL is exactly what was pasted, so leave it alone.
  const isWholeText = match[0] === text.trim();
  const url = isWholeText ? match[0] : trimSentenceEnd(match[0]);
  if (!isHttpUrl(url)) return null;

  let before = text.slice(0, match.index);
  let after = text.slice(match.index! + url.length);

  // Close the gap the URL leaves: no empty "()", no space before punctuation,
  // and no punctuation left dangling at the start.
  if (before.endsWith("(") && after.startsWith(")")) {
    before = before.slice(0, -1);
    after = after.slice(1);
  }
  if (!before.trim()) after = after.replace(/^[.,;:!?'"]+/, "");
  else if (/^[.,;:!?)]/.test(after)) before = before.trimEnd();

  const comment = (before + after).replace(/[ \t]+/g, " ").trim();
  return { url, comment };
}

/** The record for a link, from its URL, what the lookup found and a comment. */
export function linkRecord(
  url: string,
  meta: UrlMetadata,
  comment?: string,
): CreateRecordInput {
  return {
    type: "link",
    title: meta.title || undefined,
    // Content is required, so fall back to something that's always there. It
    // also has a maximum, and a page can put anything in its description: cut
    // it rather than fail on text the user never sees.
    content: (meta.description || meta.title || url).slice(0, MAX_TEXT_LENGTH),
    sourceUrl: url,
    note: comment || undefined,
  };
}

/**
 * The record for a photo. The caption goes in the note: an image's content is
 * replaced by the AI description, and "Image" stands in until that arrives.
 */
export function photoRecord(
  imagePath: string,
  caption?: string,
): CreateRecordInput {
  return {
    type: "image",
    content: "Image",
    imagePath,
    note: caption || undefined,
  };
}
