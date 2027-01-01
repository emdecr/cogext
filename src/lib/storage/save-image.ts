// ============================================================================
// SAVE AN UPLOADED IMAGE
// ============================================================================
//
// Checks, compresses and stores an image. Used by POST /api/upload (the forms)
// and POST /api/capture (Apple Shortcuts). No auth check here; both callers do
// their own first.
//
// The type comes from the file's first bytes, never from what the client says
// it is. A claimed type is just a label: renaming malware.exe to image.jpg
// makes a browser send "image/jpeg", and Shortcuts may not send one at all.
// ============================================================================

import { imageProblem, type ImageType } from "@/lib/image-limits";
import { logger } from "@/lib/logger";
import { saveBuffer } from "@/lib/storage";
import { compressImage, type CompressedImage } from "@/lib/storage/compress";

/**
 * The image type from the file's signature ("magic bytes"), or null.
 *   JPEG: FF D8 FF
 *   PNG:  89 then "PNG"
 *   GIF:  "GIF87a" or "GIF89a"
 *   WebP: "RIFF" at 0 and "WEBP" at 8
 *   HEIC: "ftyp" at 4, then a brand (not supported, but worth naming)
 */
export function detectImageType(
  buffer: Buffer,
): ImageType | "image/heic" | null {
  const text = (start: number, end: number) =>
    buffer.toString("latin1", start, end);

  if (text(0, 3) === "\xff\xd8\xff") return "image/jpeg";
  if (text(0, 4) === "\x89PNG") return "image/png";
  if (text(0, 6) === "GIF87a" || text(0, 6) === "GIF89a") return "image/gif";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "image/webp";
  if (
    text(4, 8) === "ftyp" &&
    ["heic", "heix", "hevc", "mif1", "msf1"].includes(text(8, 12))
  ) {
    return "image/heic";
  }
  return null;
}

export type SaveImageResult =
  | { ok: true; path: string }
  // The image itself is the problem. Storage failures throw instead.
  | { ok: false; message: string };

export async function saveImage(
  buffer: Buffer,
  userId: string,
): Promise<SaveImageResult> {
  const type = detectImageType(buffer);
  if (type === "image/heic") {
    return {
      ok: false,
      message: "HEIC photos aren't supported. Convert it to JPEG first",
    };
  }
  if (!type) {
    return { ok: false, message: "That file isn't a JPEG, PNG, GIF, or WebP image" };
  }
  const problem = imageProblem(type, buffer.byteLength);
  if (problem) return { ok: false, message: problem };

  let image: CompressedImage;
  try {
    image = await compressImage(buffer, type);
  } catch (error) {
    // The right first bytes, but not a readable image: cut off or corrupt.
    logger.warn("Image could not be read", { userId, type, error });
    return { ok: false, message: "That image looks damaged and can't be read" };
  }

  logger.info("Image compressed", {
    userId,
    originalSize: buffer.byteLength,
    compressedSize: image.data.byteLength,
    format: image.ext,
  });

  return { ok: true, path: await saveBuffer(image.data, image.ext, image.mime) };
}
