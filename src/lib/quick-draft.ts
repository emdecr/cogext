// ============================================================================
// QUICK CAPTURE: DRAFT STORAGE
// ============================================================================
//
// The unsaved text on /quick, kept in localStorage so a dropped connection or
// an expired session never loses it. Browser only.
//
// localStorage can throw (storage full, or blocked) and can hold anything.
// Losing the backup copy shouldn't stop anyone typing or logging in, so every
// failure here just means "no draft".
// ============================================================================

import { QUICK_TYPES, type QuickType } from "@/lib/quick-capture";

export const DRAFT_KEY = "cogext:quick-draft";

export type Draft = {
  text: string;
  author: string;
  // null = not picked by hand, so the type follows the text.
  pickedType: QuickType | null;
};

export const EMPTY_DRAFT: Draft = { text: "", author: "", pickedType: null };

/** Keep the draft, or forget it once there's nothing in it. */
export function storeDraft(draft: Draft): void {
  try {
    if (draft.text || draft.author) {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } else {
      localStorage.removeItem(DRAFT_KEY);
    }
  } catch {}
}

export function loadDraft(): Draft | null {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "null");
    if (typeof saved?.text !== "string") return null;
    return {
      text: saved.text,
      author: typeof saved.author === "string" ? saved.author : "",
      pickedType: QUICK_TYPES.includes(saved.pickedType)
        ? saved.pickedType
        : null,
    };
  } catch {
    return null;
  }
}
