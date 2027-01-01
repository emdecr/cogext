// @vitest-environment node
// ============================================================================
// UNIT TESTS: saving an uploaded image
// ============================================================================
// Real sharp on small generated images; only the storage write is mocked.

import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const mockSaveBuffer = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage", () => ({ saveBuffer: mockSaveBuffer }));

import { MAX_GIF_MB, MAX_IMAGE_MB, imageProblem } from "@/lib/image-limits";
import { detectImageType, saveImage } from "@/lib/storage/save-image";

const MB = 1024 * 1024;
const blank = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "red" } });
const savedSize = async () => {
  const { width, height } = await sharp(mockSaveBuffer.mock.calls[0][0]).metadata();
  return [width, height];
};

beforeEach(() => {
  mockSaveBuffer.mockReset().mockResolvedValue("/uploads/a.webp");
});

describe("saveImage", () => {
  // EXIF orientations 5-8 mean the photo was taken with the phone on its side.
  it.each([
    [1, [400, 200]],
    [3, [400, 200]],
    [6, [200, 400]],
    [8, [200, 400]],
  ])("turns a photo tagged with orientation %i upright", async (orientation, size) => {
    const photo = await blank(400, 200).withMetadata({ orientation }).jpeg().toBuffer();
    expect(await saveImage(photo, "u")).toEqual({ ok: true, path: "/uploads/a.webp" });
    expect(await savedSize()).toEqual(size);
  });

  it("turns the right way, not just sideways", async () => {
    // Left half black, right half white. Orientation 6 = turn 90° clockwise, so
    // the left side ends up on top.
    const photo = await sharp({
      create: { width: 200, height: 100, channels: 3, background: "white" },
    })
      .composite([{ input: await sharp({ create: { width: 100, height: 100, channels: 3, background: "black" } }).png().toBuffer(), left: 0, top: 0 }])
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    await saveImage(photo, "u");
    const { data, info } = await sharp(mockSaveBuffer.mock.calls[0][0])
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([100, 200]);
    expect(data[0]).toBeLessThan(50);
    expect(data[data.length - 1]).toBeGreaterThan(200);
  });

  it("shrinks large photos and drops their metadata", async () => {
    const photo = await blank(3000, 1500).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    await saveImage(photo, "u");
    expect(await savedSize()).toEqual([800, 1600]);
    const meta = await sharp(mockSaveBuffer.mock.calls[0][0]).metadata();
    expect(meta.exif).toBeUndefined();
  });

  it("stores a GIF as it is", async () => {
    const gif = await blank(10, 10).gif().toBuffer();
    await saveImage(gif, "u");
    expect(mockSaveBuffer).toHaveBeenCalledWith(gif, "gif", "image/gif");
  });

  it.each([
    ["text", Buffer.from("not an image"), /isn't a JPEG/],
    ["nothing", Buffer.alloc(0), /isn't a JPEG/],
    ["HEIC", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1"), /Convert it to JPEG/],
    ["a damaged JPEG", Buffer.from("\xff\xd8\xff\xe0junk", "latin1"), /damaged/],
    ["a big GIF", Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(MAX_GIF_MB * MB)]), /GIFs must be under 5MB/],
    ["a big JPEG", Buffer.concat([Buffer.from("\xff\xd8\xff", "latin1"), Buffer.alloc(MAX_IMAGE_MB * MB)]), /Images must be under 10MB/],
  ])("refuses %s", async (_name, buffer, message) => {
    const result = await saveImage(buffer, "u");
    expect(!result.ok && result.message).toMatch(message);
    expect(mockSaveBuffer).not.toHaveBeenCalled();
  });
});

describe("image rules", () => {
  it("knows each type by its first bytes", async () => {
    expect(detectImageType(await blank(5, 5).jpeg().toBuffer())).toBe("image/jpeg");
    expect(detectImageType(await blank(5, 5).png().toBuffer())).toBe("image/png");
    expect(detectImageType(await blank(5, 5).webp().toBuffer())).toBe("image/webp");
  });

  it("allows up to the limit, per type", () => {
    expect(imageProblem("image/jpeg", MAX_IMAGE_MB * MB)).toBeNull();
    expect(imageProblem("image/jpeg", MAX_IMAGE_MB * MB + 1)).toMatch(/10MB/);
    expect(imageProblem("image/gif", MAX_GIF_MB * MB + 1)).toMatch(/5MB/);
    expect(imageProblem("image/heic", 1)).toMatch(/JPEG/);
  });
});
