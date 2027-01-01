// ============================================================================
// IMAGE LIMITS
// ============================================================================
// Which images can be uploaded, and how big. The one place for these, used by
// the forms and the server (src/lib/storage/save-image.ts). Safe to import in
// client components.
//
// nginx has its own limit (client_max_body_size), which must be higher than
// MAX_IMAGE_MB. See DEPLOY.md.
// ============================================================================

export const IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

// For <input type="file" accept>. On an iPhone, leaving HEIC out of this list
// makes iOS convert the photo to JPEG when it's picked.
export const IMAGE_ACCEPT = IMAGE_TYPES.join(",");

// Stored files are much smaller: uploads are resized and converted to WebP.
export const MAX_IMAGE_MB = 10;
// GIFs are the exception. They're stored exactly as uploaded.
export const MAX_GIF_MB = 5;

/** What's wrong with an image, as a sentence, or null if it's fine. */
export function imageProblem(type: string, bytes: number): string | null {
  if (!(IMAGE_TYPES as readonly string[]).includes(type)) {
    return "Please select a JPEG, PNG, GIF, or WebP image";
  }
  const isGif = type === "image/gif";
  const maxMb = isGif ? MAX_GIF_MB : MAX_IMAGE_MB;
  if (bytes > maxMb * 1024 * 1024) {
    return `${isGif ? "GIFs" : "Images"} must be under ${maxMb}MB`;
  }
  return null;
}
