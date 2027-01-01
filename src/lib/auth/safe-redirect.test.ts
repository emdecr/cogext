import { describe, expect, it } from "vitest";
import { safeRedirectPath } from "@/lib/auth/safe-redirect";

describe("safeRedirectPath", () => {
  it.each([
    ["/quick", "/quick"],
    ["/records/abc?tab=1#note", "/records/abc?tab=1#note"],
  ])("allows a path on this site: %s", (raw, expected) => {
    expect(safeRedirectPath(raw)).toBe(expected);
  });

  it.each([
    ["nothing", null],
    ["empty", ""],
    ["absolute URL", "https://evil.example"],
    ["javascript: URL", "javascript:alert(1)"],
    ["no leading slash", "quick"],
    ["protocol-relative", "//evil.example"],
    ["backslash", "/\\evil.example"],
    ["tab the URL parser strips", "/\t/evil.example"],
    ["path that normalizes to //host", "/.//evil.example"],
    ["dot-dot path that normalizes to //host", "/a/..//evil.example"],
    ["login (would loop)", "/login"],
    ["login with its own redirect", "/login?redirect=/login"],
    ["register", "/register"],
    ["the dead end", "/nothing-to-see-here"],
  ])("falls back to the dashboard for %s", (_name, raw) => {
    expect(safeRedirectPath(raw)).toBe("/dashboard");
  });
});
