import { describe, expect, it } from "vitest";
import { guessQuickType, splitLinkText } from "@/lib/quick-capture";

describe("guessQuickType", () => {
  it.each([
    ["https://example.com/a", "link"],
    ["  http://example.com  ", "link"],
    ["a thought", "note"],
    ["read https://example.com later", "note"],
    ["https://", "note"],
    ["ftp://example.com", "note"],
    ["", "note"],
  ])("%j is a %s", (text, expected) => {
    expect(guessQuickType(text)).toBe(expected);
  });
});

describe("splitLinkText", () => {
  it("returns a bare URL exactly as pasted", () => {
    expect(splitLinkText(" https://example.com/a. ")).toEqual({
      url: "https://example.com/a.",
      comment: "",
    });
  });

  it("keeps the other text as the comment", () => {
    expect(splitLinkText("Good title\nhttps://example.com/a")).toEqual({
      url: "https://example.com/a",
      comment: "Good title",
    });
  });

  it("leaves a sentence's punctuation out of the URL", () => {
    expect(splitLinkText("See https://example.com/a, it's good")?.url).toBe(
      "https://example.com/a",
    );
  });

  it("keeps parentheses, which some URLs end with", () => {
    expect(splitLinkText("see https://en.wikipedia.org/wiki/A_(b)")?.url).toBe(
      "https://en.wikipedia.org/wiki/A_(b)",
    );
  });

  it.each([
    ["Read (https://example.com/a)", "https://example.com/a", "Read"],
    ["Read (https://example.com/a).", "https://example.com/a", "Read."],
    ["(see https://example.com/a) soon", "https://example.com/a", "(see) soon"],
    ["(https://x.org/A_(b))", "https://x.org/A_(b)", ""],
    [
      "See https://example.com/a. Next sentence.",
      "https://example.com/a",
      "See. Next sentence.",
    ],
    ["https://example.com/a, great read", "https://example.com/a", "great read"],
    ["foo() https://example.com/a", "https://example.com/a", "foo()"],
  ])("splits %j", (text, url, comment) => {
    expect(splitLinkText(text)).toEqual({ url, comment });
  });

  it("returns null without a usable URL", () => {
    expect(splitLinkText("no link here")).toBeNull();
    expect(splitLinkText("https://")).toBeNull();
  });
});
