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
import { draftKey } from "@/lib/quick-draft";
import { MAX_TEXT_LENGTH } from "@/lib/validations/records";

const DRAFT_KEY = draftKey("user-1");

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
    render(<QuickCapture userId="user-1" />);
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
    render(<QuickCapture userId="user-1" />);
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
    render(<QuickCapture userId="user-1" />);
    await userEvent.click(textBox());
    await userEvent.paste("https://example.com/a");
    await save();
    expect(mockCreateRecord).toHaveBeenCalledWith(
      expect.objectContaining({ content: "https://example.com/a" }),
    );
  });

  it("cuts a fetched description that's over the content limit", async () => {
    mockFetchUrlMetadata.mockResolvedValue({
      title: "Title",
      description: "x".repeat(MAX_TEXT_LENGTH + 1),
    });
    render(<QuickCapture userId="user-1" />);
    await userEvent.click(textBox());
    await userEvent.paste("https://example.com/a");
    await save();
    expect(mockCreateRecord.mock.calls[0][0].content).toHaveLength(MAX_TEXT_LENGTH);
  });

  it("doesn't clear a draft another tab wrote during the save", async () => {
    const other = JSON.stringify({ text: "other tab", author: "", pickedType: null });
    mockCreateRecord.mockImplementationOnce(async () => {
      localStorage.setItem(DRAFT_KEY, other);
      return { success: true, recordId: "r" };
    });
    render(<QuickCapture userId="user-1" />);
    await userEvent.type(textBox(), "this tab");
    await save();
    await screen.findByRole("link", { name: "View it" });
    expect(textBox()).toHaveValue("");
    expect(localStorage.getItem(DRAFT_KEY)).toBe(other);
  });

  it("doesn't show a draft another user left on this browser", () => {
    localStorage.setItem(
      draftKey("user-2"),
      JSON.stringify({ text: "private", author: "", pickedType: null }),
    );
    render(<QuickCapture userId="user-1" />);
    expect(textBox()).toHaveValue("");
  });

  it("keeps a type picked by hand", async () => {
    render(<QuickCapture userId="user-1" />);
    await userEvent.click(typeButton("note"));
    await userEvent.click(textBox());
    await userEvent.paste("https://example.com/a");
    expect(typeButton("note")).toHaveAttribute("aria-pressed", "true");
  });

  it("asks for a URL when Link is picked without one", async () => {
    render(<QuickCapture userId="user-1" />);
    await userEvent.click(typeButton("link"));
    await userEvent.type(textBox(), "example");
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent(/https:\/\//);
    expect(mockCreateRecord).not.toHaveBeenCalled();
  });

  it("sends the author with a quote", async () => {
    render(<QuickCapture userId="user-1" />);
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
    render(<QuickCapture userId="user-1" />);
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
    render(<QuickCapture userId="user-1" />);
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
    render(<QuickCapture userId="user-1" />);
    await userEvent.type(textBox(), "x");
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent("Content is too long");
  });

  it("brings back an unsaved draft, and ignores a corrupt one", async () => {
    localStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({ text: "earlier", author: "", pickedType: "quote" }),
    );
    const { unmount } = render(<QuickCapture userId="user-1" />);
    await waitFor(() => expect(textBox()).toHaveValue("earlier"));
    expect(typeButton("quote")).toHaveAttribute("aria-pressed", "true");
    unmount();

    localStorage.setItem(DRAFT_KEY, "{not json");
    render(<QuickCapture userId="user-1" />);
    expect(textBox()).toHaveValue("");
  });
});

describe("QuickCapture photos", () => {
  const mockFetch = vi.fn();
  const jpeg = (name = "a.jpg") => new File(["x"], name, { type: "image/jpeg" });
  const pick = (file: File) =>
    userEvent.upload(screen.getByLabelText("Photo file"), file, { applyAccept: false });
  const respond = (status: number, body: string) =>
    mockFetch.mockResolvedValueOnce(new Response(body, { status }));

  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal("fetch", mockFetch);
    URL.createObjectURL = vi.fn(() => "blob:preview");
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("uploads the photo and saves the text as its note", async () => {
    respond(200, JSON.stringify({ path: "/uploads/a.webp" }));
    render(<QuickCapture userId="user-1" />);
    await pick(jpeg());
    await userEvent.type(textBox(), "the garden");
    await save();

    expect(mockFetch).toHaveBeenCalledWith("/api/upload", expect.objectContaining({ method: "POST" }));
    expect(mockCreateRecord).toHaveBeenCalledWith({
      type: "image",
      content: "Image",
      imagePath: "/uploads/a.webp",
      note: "the garden",
    });
    expect(await screen.findByRole("link", { name: "View it" })).toBeInTheDocument();
    expect(screen.queryByAltText("Photo to save")).not.toBeInTheDocument();
  });

  it("saves a photo with no text", async () => {
    respond(200, JSON.stringify({ path: "/uploads/a.webp" }));
    render(<QuickCapture userId="user-1" />);
    await pick(jpeg());
    await save();
    expect(mockCreateRecord).toHaveBeenCalledWith(
      expect.objectContaining({ type: "image", note: undefined }),
    );
  });

  it("keeps the photo after a failed save and doesn't upload it twice", async () => {
    respond(200, JSON.stringify({ path: "/uploads/a.webp" }));
    mockCreateRecord.mockRejectedValueOnce(new Error("network"));
    render(<QuickCapture userId="user-1" />);
    await pick(jpeg());
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent("still here");
    expect(screen.queryByText("log in again")).not.toBeInTheDocument();
    expect(screen.getByAltText("Photo to save")).toBeInTheDocument();

    await save();
    expect(mockCreateRecord).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, "{}", "logged out"],
    [413, "<html>Request Entity Too Large</html>", "too big for the server"],
    [400, JSON.stringify({ error: "That image looks damaged" }), "looks damaged"],
    [502, "<html></html>", "Couldn't upload"],
  ])("explains a %i from the upload", async (status, body, message) => {
    respond(status, body);
    render(<QuickCapture userId="user-1" />);
    await pick(jpeg());
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(mockCreateRecord).not.toHaveBeenCalled();
  });

  it("refuses a file it can't use, and can remove a photo", async () => {
    render(<QuickCapture userId="user-1" />);
    await pick(new File(["x"], "a.heic", { type: "image/heic" }));
    expect(screen.getByRole("alert")).toHaveTextContent("JPEG");

    await pick(jpeg());
    await userEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    expect(typeButton("note")).toHaveAttribute("aria-pressed", "true");
  });
});
