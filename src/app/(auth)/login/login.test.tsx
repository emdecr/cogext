// Where the login form sends you afterwards. The path rules themselves are in
// safe-redirect.test.ts; this checks the page uses them, and that an unsaved
// /quick draft is honored.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { draftKey } from "@/lib/quick-draft";

const nav = vi.hoisted(() => ({ push: vi.fn(), search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));

import LoginPage from "@/app/(auth)/login/page";

async function logIn(search: string) {
  nav.search = search;
  render(<LoginPage />);
  await userEvent.type(screen.getByLabelText("Email"), "me@example.com");
  await userEvent.type(screen.getByLabelText("Password"), "test-password");
  await userEvent.click(screen.getByRole("button", { name: "Log in" }));
  await waitFor(() => expect(nav.push).toHaveBeenCalled());
  return nav.push.mock.calls[0][0];
}

beforeEach(() => {
  nav.push.mockReset();
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ user: { id: "user-1" } })));
});

afterEach(() => vi.unstubAllGlobals());

const saveDraft = (userId = "user-1") =>
  localStorage.setItem(
    draftKey(userId),
    JSON.stringify({ text: "unsaved", author: "", pickedType: null }),
  );

describe("after logging in", () => {
  it("goes to the dashboard by default", async () => {
    expect(await logIn("")).toBe("/dashboard");
  });

  it("goes to the redirect path", async () => {
    expect(await logIn("redirect=/quick")).toBe("/quick");
  });

  it("never leaves the site", async () => {
    expect(await logIn("redirect=https://evil.example")).toBe("/dashboard");
  });

  it("returns to /quick when a draft is waiting", async () => {
    saveDraft();
    expect(await logIn("")).toBe("/quick");
  });

  it("ignores a draft another user left on this browser", async () => {
    saveDraft("user-2");
    expect(await logIn("")).toBe("/dashboard");
  });

  it("prefers an explicit redirect over the draft", async () => {
    saveDraft();
    expect(await logIn("redirect=/collections")).toBe("/collections");
  });
});
