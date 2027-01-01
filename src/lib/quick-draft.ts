// ============================================================================
// QUICK CAPTURE: DRAFT STORAGE
// ============================================================================
//
// The unsaved text on /quick, kept in localStorage so a dropped connection or
// an expired session never loses it. Browser only.
//
// One draft per user: it outlives logout (that's the point, for an expired
// session), so on a shared browser the next person must not be shown it.
//
// localStorage can throw (storage full, or blocked) and can hold anything.
// Losing the backup copy shouldn't stop anyone typing or logging in, so every
// failure here just means "no draft".
// ============================================================================

import { QUICK_TYPES, type QuickType } from "@/lib/quick-capture";

export const draftKey = (userId: string) => `cogext:quick-draft:${userId}`;

export type Draft = {
  text: string;
  author: string;
  // null = not picked by hand, so the type follows the text.
  pickedType: QuickType | null;
};

export const EMPTY_DRAFT: Draft = { text: "", author: "", pickedType: null };

/** Keep the draft, or forget it once there's nothing in it. */
export function storeDraft(userId: string, draft: Draft): void {
  try {
    if (draft.text || draft.author) {
      localStorage.setItem(draftKey(userId), JSON.stringify(draft));
    } else {
      localStorage.removeItem(draftKey(userId));
    }
  } catch {}
}

export function loadDraft(userId: string): Draft | null {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey(userId)) ?? "null");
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

/**
 * Forget a draft that has been saved. Tabs share the storage, so if another tab
 * has written something else since, leave that alone.
 */
export function clearSavedDraft(userId: string, saved: Draft): void {
  const stored = loadDraft(userId);
  if (stored?.text === saved.text && stored.author === saved.author) {
    storeDraft(userId, EMPTY_DRAFT);
  }
}
