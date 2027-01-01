// ============================================================================
// QUICK CAPTURE: TEXT RULES
// ============================================================================
//
// The pure parts of the /quick page: what type is this text, and how does a
// pasted link split into a URL and a comment. No React and no I/O, so it's
// unit-tested directly (quick-capture.test.ts).
// ============================================================================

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
 * Split link text into the URL and whatever else was typed, which becomes the
 * record's note. Other apps often paste "Article title https://…". Returns null
 * if there's no URL.
 */
export function splitLinkText(
  text: string,
): { url: string; comment: string } | null {
  const match = text.match(/https?:\/\/\S+/i);
  if (!match) return null;

  const isWholeText = match[0] === text.trim();
  // In a sentence, trailing punctuation belongs to the sentence. On its own,
  // the URL is exactly what was pasted, so leave it alone.
  const url = isWholeText ? match[0] : match[0].replace(/[.,;:!?'"]+$/, "");
  if (!isHttpUrl(url)) return null;

  const comment = text.replace(match[0], " ").replace(/[ \t]+/g, " ").trim();
  return { url, comment };
}
