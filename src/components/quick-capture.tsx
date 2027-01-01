// ============================================================================
// QUICK CAPTURE
// ============================================================================
//
// The form on /quick: type or paste, save, done. Pasting a bare URL switches
// the type to Link on its own; picking a type by hand always wins.
//
// The one promise here is that a failed save never loses what you typed. Phones
// drop connections and sessions expire, so the draft goes to localStorage on
// every change and is only cleared once the server confirms the save. A photo is
// too big for localStorage, so it only survives while the page stays open.
// ============================================================================

"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { createRecord } from "@/lib/actions/records";
import { fetchUrlMetadata } from "@/lib/actions/url-metadata";
import {
  EMPTY_DRAFT,
  clearSavedDraft,
  loadDraft,
  storeDraft,
  type Draft,
} from "@/lib/quick-draft";
import { IMAGE_ACCEPT, imageProblem } from "@/lib/image-limits";
import {
  QUICK_TYPES,
  guessQuickType,
  linkRecord,
  photoRecord,
  splitLinkText,
  type QuickType,
} from "@/lib/quick-capture";

const inputClass =
  "w-full rounded-md border border-gray-300 bg-white px-3 py-2.5 text-gray-900 placeholder:text-gray-400 focus:border-gray-500 focus:outline-none focus:ring-1 focus:ring-gray-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 dark:placeholder:text-gray-500 dark:focus:border-gray-400 dark:focus:ring-gray-400";

const PLACEHOLDERS: Record<QuickType, string> = {
  note: "What's on your mind?",
  link: "Paste a link. Anything else you type is saved as a note.",
  quote: "The quote",
};

// `path` is set once it's uploaded, so a retry doesn't upload it twice.
type Photo = { file: File; preview: string; path?: string };

export default function QuickCapture({ userId }: { userId: string }) {
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<{
    message: string;
    offerLogin?: boolean;
  } | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [photo, setPhoto] = useState<Photo | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  const type = draft.pickedType ?? guessQuickType(draft.text);

  // Bring back an unsaved draft. In an effect because localStorage doesn't
  // exist on the server, and the first render has to match the server's.
  useEffect(() => {
    const saved = loadDraft(userId);
    if (saved) setDraft(saved);
  }, [userId]);

  // Free the preview when the photo changes or the page closes.
  const preview = photo?.preview;
  useEffect(() => {
    if (preview) return () => URL.revokeObjectURL(preview);
  }, [preview]);

  function handlePhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Reset so picking the same photo again still fires onChange.
    e.target.value = "";
    if (!file) return;

    setSavedId(null);
    const problem = imageProblem(file.type, file.size);
    if (problem) {
      setError({ message: problem });
      return;
    }
    setError(null);
    setPhoto({ file, preview: URL.createObjectURL(file) });
  }

  function update(changes: Partial<Draft>) {
    const next = { ...draft, ...changes };
    setDraft(next);
    storeDraft(userId, next);
    setError(null);
    setSavedId(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const text = draft.text.trim();
    if ((!text && !photo) || isSaving) return;

    const link = !photo && type === "link" ? splitLinkText(text) : null;
    if (!photo && type === "link" && !link) {
      setError({ message: "Add a link that starts with http:// or https://" });
      return;
    }

    setError(null);
    setIsSaving(true);
    try {
      let result;
      if (photo) {
        let path = photo.path;
        if (!path) {
          const upload = await uploadPhoto(photo.file);
          if ("error" in upload) {
            setError(upload.error);
            return;
          }
          path = upload.path;
          setPhoto({ ...photo, path });
        }
        result = await createRecord(photoRecord(path, text));
      } else if (link) {
        result = await saveLink(link);
      } else {
        result = await createRecord({
          type,
          content: text,
          sourceAuthor:
            type === "quote" ? draft.author.trim() || undefined : undefined,
        });
      }

      if (!result.success) {
        // "Please fix the errors below" has nothing below it here, so show the
        // field's own message when there is one.
        const fieldError = Object.values(result.fieldErrors ?? {}).flat()[0];
        setError({ message: fieldError || result.error || "Couldn't save." });
        return;
      }

      setPhoto(null);
      setDraft(EMPTY_DRAFT);
      clearSavedDraft(userId, draft);
      setSavedId(result.recordId ?? null);
      textRef.current?.focus();
    } catch {
      // The request itself failed. Offline is easy to name; anything else we
      // can't tell apart, so offer the login link too. An expired session
      // usually doesn't get here: the proxy redirects the POST to
      // /nothing-to-see-here, Next still runs the action there, and with no
      // session the action redirects to /login. The login page then comes back
      // here because a draft is waiting.
      setError(
        navigator.onLine
          ? {
              message: "Couldn't save. Your draft is still here.",
              // Leaving the page would lose a photo. If the session did expire,
              // trying again says so (see uploadPhoto).
              offerLogin: !photo,
            }
          : { message: "You're offline. Your draft is still here." },
      );
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <input
        ref={photoInputRef}
        type="file"
        aria-label="Photo file"
        accept={IMAGE_ACCEPT}
        onChange={handlePhoto}
        disabled={isSaving}
        className="hidden"
      />

      {photo ? (
        <div className="relative">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={photo.preview}
            alt="Photo to save"
            className="max-h-64 w-full rounded-md border border-gray-200 bg-gray-100 object-contain dark:border-gray-700 dark:bg-gray-900"
          />
          <button
            type="button"
            disabled={isSaving}
            onClick={() => {
              setPhoto(null);
              setError(null);
            }}
            className="absolute right-2 top-2 rounded-full bg-black/60 px-4 py-2 text-sm text-white hover:bg-black/80 disabled:opacity-50"
          >
            Remove photo
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Type">
          {QUICK_TYPES.map((t) => (
            <button
              key={t}
              type="button"
              disabled={isSaving}
              aria-pressed={type === t}
              onClick={() => update({ pickedType: t })}
              className={`rounded-full px-4 py-2 text-sm capitalize transition-colors ${
                type === t
                  ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                  : "bg-gray-200 text-gray-600 hover:bg-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
              }`}
            >
              {t}
            </button>
          ))}
          <button
            type="button"
            disabled={isSaving}
            onClick={() => photoInputRef.current?.click()}
            className="rounded-full bg-gray-200 px-4 py-2 text-sm text-gray-600 transition-colors hover:bg-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            Photo
          </button>
        </div>
      )}

      {/* readOnly rather than disabled while saving: disabling a focused field
          closes the phone's keyboard. The height is a min-h class because
          autogrow makes browsers ignore `rows`. */}
      <textarea
        ref={textRef}
        aria-label="Text"
        value={draft.text}
        onChange={(e) => update({ text: e.target.value })}
        readOnly={isSaving}
        placeholder={photo ? "Add a note (optional)" : PLACEHOLDERS[type]}
        className={`${inputClass} autogrow min-h-36 max-h-[50dvh]`}
      />

      {!photo && type === "quote" && (
        <input
          aria-label="Author"
          value={draft.author}
          onChange={(e) => update({ author: e.target.value })}
          readOnly={isSaving}
          placeholder="Who said it? (optional)"
          className={inputClass}
        />
      )}

      {error && (
        <div
          role="alert"
          className="rounded-md bg-red-50 p-3 text-sm text-red-600 dark:bg-red-950 dark:text-red-400"
        >
          {error.message}
          {error.offerLogin && (
            <>
              {" "}
              Try again, or{" "}
              {/* A plain link, so it's a full page load: if you're still logged
                  in, the proxy just sends you back here. */}
              <a href="/login?redirect=/quick" className="underline">
                log in again
              </a>
              .
            </>
          )}
        </div>
      )}

      <div className="flex items-center gap-4">
        <button
          type="submit"
          disabled={isSaving || (!draft.text.trim() && !photo)}
          className="rounded-md bg-gray-900 px-6 py-3 text-sm font-medium text-white hover:bg-gray-700 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-300"
        >
          {isSaving ? "Saving..." : "Save"}
        </button>

        <p role="status" className="text-sm text-gray-600 dark:text-gray-400">
          {savedId && (
            <>
              Saved.{" "}
              <Link href={`/records/${savedId}`} className="underline">
                View it
              </Link>
            </>
          )}
        </p>
      </div>
    </form>
  );
}

async function saveLink({ url, comment }: { url: string; comment: string }) {
  // Best-effort: the lookup returns empty fields when it finds nothing, and a
  // failed request shouldn't stop the link itself from saving.
  const meta = await fetchUrlMetadata(url).catch(() => ({
    title: null,
    description: null,
  }));

  return createRecord(linkRecord(url, meta, comment));
}

async function uploadPhoto(
  file: File,
): Promise<
  { path: string } | { error: { message: string; offerLogin?: boolean } }
> {
  const body = new FormData();
  body.append("file", file);
  // Throws if the connection drops; handleSubmit deals with that.
  const res = await fetch("/api/upload", { method: "POST", body });
  // Not every error is ours or JSON: nginx answers 413 with an HTML page.
  const data = await res.json().catch(() => null);
  if (res.ok && data?.path) return { path: data.path };

  if (res.status === 401) {
    return {
      error: {
        message: "You've been logged out. Your note is kept, but you'll need to pick the photo again.",
        offerLogin: true,
      },
    };
  }
  if (res.status === 413) {
    return { error: { message: "That photo is too big for the server." } };
  }
  return {
    error: { message: data?.error || "Couldn't upload the photo. Try again." },
  };
}
