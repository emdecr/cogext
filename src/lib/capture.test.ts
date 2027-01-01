import { describe, expect, it } from "vitest";
import { parseCapture, parsePhotoFields } from "@/lib/capture";

const URL_A = "https://example.com/a";

function capture(body: unknown) {
  const result = parseCapture(body);
  if (!result.ok) throw new Error(result.message);
  return result.capture;
}

describe("parseCapture", () => {
  it("makes text a note", () => {
    expect(capture({ text: " a thought " })).toMatchObject({
      kind: "record",
      record: { type: "note", content: "a thought" },
    });
  });

  it.each([
    ["a URL as the text", { text: URL_A }, ""],
    ["a URL field", { url: URL_A }, ""],
    ["a URL field with text", { url: URL_A, text: "why" }, "why"],
    ["text with a URL, when asked for a link", { type: "link", text: `Title ${URL_A}` }, "Title"],
    ["text and a note", { url: URL_A, text: "one", note: "two" }, "one\n\ntwo"],
  ])("makes a link from %s", (_name, body, comment) => {
    expect(capture(body)).toMatchObject({ kind: "link", url: URL_A, comment });
  });

  it("keeps a quote's author and source", () => {
    expect(
      capture({ type: "quote", text: "Words", author: "Someone", url: URL_A }),
    ).toEqual({
      kind: "record",
      record: {
        type: "quote",
        content: "Words",
        sourceAuthor: "Someone",
        sourceUrl: URL_A,
        note: undefined,
      },
    });
  });

  it("accepts what Shortcuts send: blanks and a capitalized type", () => {
    expect(
      capture({ text: "x", url: "", type: "Note", author: "", note: " " }),
    ).toMatchObject({ record: { type: "note", content: "x", note: undefined } });
    expect(capture({ text: "x", type: "" })).toMatchObject({
      record: { type: "note" },
    });
  });

  it.each([
    ["nothing", {}, /nothing to save/],
    ["only blanks", { text: " ", url: "" }, /nothing to save/],
    ["an unknown type", { text: "x", type: "book" }, /note, link or quote/],
    ["a link without a URL", { text: "x", type: "link" }, /https:/],
    ["a URL field that isn't one", { url: "example" }, /https:/],
    ["a field that isn't text", { text: 5 }, /"text" must be text/],
    ["a list", [], /JSON dictionary/],
    ["null", null, /JSON dictionary/],
  ])("explains what's wrong with %s", (_name, body, message) => {
    const result = parseCapture(body);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toMatch(message);
  });
});

describe("parsePhotoFields", () => {
  it("makes text and note the caption, and ignores the type", () => {
    expect(
      parsePhotoFields({ text: "one", note: "two", type: "photo", author: "A" }),
    ).toEqual({ ok: true, caption: "one\n\ntwo", author: "A", url: undefined });
    expect(parsePhotoFields({})).toMatchObject({ ok: true, caption: "" });
  });
});
