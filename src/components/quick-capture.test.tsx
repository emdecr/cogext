// ============================================================================
// COMPONENT TESTS: QuickCapture
// ============================================================================
// The logic worth protecting: the type follows what you paste until you pick
// one, and a failed save never loses the draft. Server Actions are mocked; see
// create-record-form.test.tsx for how that works.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockCreateRecord, resetActionMocks } from "@/test/mocks/actions";

vi.mock("@/lib/actions/records", () => ({ createRecord: mockCreateRecord }));

const mockFetchUrlMetadata = vi.hoisted(() => vi.fn());
vi.mock("@/lib/actions/url-metadata", () => ({
  fetchUrlMetadata: mockFetchUrlMetadata,
}));

import QuickCapture from "@/components/quick-capture";
import { DRAFT_KEY } from "@/lib/quick-draft";

const textBox = () => screen.getByLabelText("Text");
const typeButton = (name: string) => screen.getByRole("button", { name });
const save = () => userEvent.click(screen.getByRole("button", { name: "Save" }));

beforeEach(() => {
  resetActionMocks();
  localStorage.clear();
  mockFetchUrlMetadata.mockReset();
  mockFetchUrlMetadata.mockResolvedValue({ title: null, description: null });
});

afterEach(() => vi.restoreAllMocks());

describe("QuickCapture", () => {
  it("saves a note, then clears the box and links to the record", async () => {
    render(<QuickCapture />);
    await userEvent.type(textBox(), "a thought");
    await save();

    expect(mockCreateRecord).toHaveBeenCalledWith(
      expect.objectContaining({ type: "note", content: "a thought" }),
    );
    expect(await screen.findByRole("link", { name: "View it" })).toHaveAttribute(
      "href",
      "/records/test-record-id",
    );
    expect(textBox()).toHaveValue("");
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it("switches to Link for a bare URL and saves what the lookup found", async () => {
    mockFetchUrlMetadata.mockResolvedValue({ title: "Title", description: "About" });
    render(<QuickCapture />);
    await userEvent.click(textBox());
    await userEvent.paste("https://example.com/a");
    expect(typeButton("link")).toHaveAttribute("aria-pressed", "true");

    await save();
    expect(mockCreateRecord).toHaveBeenCalledWith({
      type: "link",
      title: "Title",
      content: "About",
      sourceUrl: "https://example.com/a",
      note: undefined,
    });
  });

  it("still saves a link when the lookup fails, using the URL as content", async () => {
    mockFetchUrlMetadata.mockRejectedValue(new Error("network"));
    render(<QuickCapture />);
    await userEvent.click(textBox());
    await userEvent.paste("https://example.com/a");
    await save();
    expect(mockCreateRecord).toHaveBeenCalledWith(
      expect.objectContaining({ content: "https://example.com/a" }),
    );
  });

  it("keeps a type picked by hand", async () => {
    render(<QuickCapture />);
    await userEvent.click(typeButton("note"));
    await userEvent.click(textBox());
    await userEvent.paste("https://example.com/a");
    expect(typeButton("note")).toHaveAttribute("aria-pressed", "true");
  });

  it("asks for a URL when Link is picked without one", async () => {
    render(<QuickCapture />);
    await userEvent.click(typeButton("link"));
    await userEvent.type(textBox(), "example");
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent(/https:\/\//);
    expect(mockCreateRecord).not.toHaveBeenCalled();
  });

  it("sends the author with a quote", async () => {
    render(<QuickCapture />);
    await userEvent.click(typeButton("quote"));
    await userEvent.type(textBox(), "Words");
    await userEvent.type(screen.getByLabelText("Author"), "Someone");
    await save();
    expect(mockCreateRecord).toHaveBeenCalledWith({
      type: "quote",
      content: "Words",
      sourceAuthor: "Someone",
    });
  });

  it("keeps the draft and offers login when the request fails", async () => {
    mockCreateRecord.mockRejectedValueOnce(new Error("unexpected response"));
    render(<QuickCapture />);
    await userEvent.type(textBox(), "keep me");
    await save();

    expect(await screen.findByRole("link", { name: "log in again" })).toHaveAttribute(
      "href",
      "/login?redirect=/quick",
    );
    expect(textBox()).toHaveValue("keep me");
    expect(localStorage.getItem(DRAFT_KEY)).toContain("keep me");
  });

  it("says so when offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    mockCreateRecord.mockRejectedValueOnce(new Error("Failed to fetch"));
    render(<QuickCapture />);
    await userEvent.type(textBox(), "keep me");
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent(/offline/);
    expect(textBox()).toHaveValue("keep me");
  });

  it("shows the field's message when the server rejects the text", async () => {
    mockCreateRecord.mockResolvedValueOnce({
      success: false,
      error: "Please fix the errors below",
      fieldErrors: { content: ["Content is too long"] },
    });
    render(<QuickCapture />);
    await userEvent.type(textBox(), "x");
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent("Content is too long");
  });

  it("brings back an unsaved draft, and ignores a corrupt one", async () => {
    localStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({ text: "earlier", author: "", pickedType: "quote" }),
    );
    const { unmount } = render(<QuickCapture />);
    await waitFor(() => expect(textBox()).toHaveValue("earlier"));
    expect(typeButton("quote")).toHaveAttribute("aria-pressed", "true");
    unmount();

    localStorage.setItem(DRAFT_KEY, "{not json");
    render(<QuickCapture />);
    expect(textBox()).toHaveValue("");
  });
});
