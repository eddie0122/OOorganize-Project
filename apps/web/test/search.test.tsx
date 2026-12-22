// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes, useParams } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { PageApiError } from "../src/api/pages.js";
import { SearchApiError, searchPages } from "../src/api/search.js";
import { SearchDialog } from "../src/search/SearchDialog.js";
import {
  DARK_QUERY,
  MOBILE_QUERY,
  makePageSummary,
  type StubAppFetch,
  stubAppFetch,
  stubJsonResponse,
  stubMatchMedia,
} from "./support.js";

vi.mock("../src/pages/PrototypeEditorPage.js", () => ({
  default: () => <p>Prototype editor</p>,
}));
vi.mock("../src/pages/PrototypePage.js", () => ({
  default: () => <p>Prototype page</p>,
}));
vi.mock("../src/live/ProductionEditor.js", () => ({
  ProductionEditor: () => <p data-testid="production-editor">Editor</p>,
  editorUserFromAuth: () => ({ name: "User", color: "#3e6b8c" }),
}));

function rich(text: string): ReturnType<typeof makePageSummary>["title"] {
  return text.length === 0 ? [] : [{ type: "text", text: { content: text, link: null } }];
}

function standardError(status: number, code: string, message: string): Response {
  return stubJsonResponse({ object: "error", status, code, message, request_id: "test" }, status);
}

function searchCalls(stub: StubAppFetch) {
  return stub.calls.filter((call) => call.path === "/api/search");
}

function renderApp(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

function PageRouteProbe() {
  const { pageId = "" } = useParams<{ pageId: string }>();
  return <p>Route {pageId}</p>;
}

function DialogHarness({
  onClose,
  initialOpen = true,
}: {
  onClose?: () => void;
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Open dialog
      </button>
      <span data-testid="outside">Outside</span>
      <SearchDialog
        open={open}
        onClose={() => {
          setOpen(false);
          onClose?.();
        }}
      />
      <Routes>
        <Route path="/" element={<p>Home route</p>} />
        <Route path="/p/:pageId" element={<PageRouteProbe />} />
      </Routes>
    </>
  );
}

function renderDialog(initialEntries: string[] = ["/"]) {
  const onClose = vi.fn();
  const view = render(
    <MemoryRouter initialEntries={initialEntries}>
      <DialogHarness onClose={onClose} />
    </MemoryRouter>,
  );
  return { view, onClose };
}

const validResults = [
  {
    page: makePageSummary({ id: "page-1", title: rich("Alpha") }),
    match: { kind: "title", snippet: "Alpha title" },
  },
  {
    page: makePageSummary({ id: "page-2", title: [] }),
    match: { kind: "block", snippet: "Block text", blockId: "block-1" },
  },
  {
    page: makePageSummary({ id: "page-3", title: rich("Gamma") }),
    match: { kind: "property", snippet: "Property text" },
  },
];

async function flushPromises(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) {
      await Promise.resolve();
    }
  });
}

beforeEach(() => {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
});

describe("search API client", () => {
  it("encodes queries, sends same-origin GETs and validates results", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/search": () => stubJsonResponse({ results: validResults }),
      },
    });

    const results = await searchPages("  hello world/한글?&  ", { limit: 5 });
    expect(results).toHaveLength(3);
    expect(results[0]?.page.id).toBe("page-1");
    expect(results[0]?.match).toEqual({ kind: "title", snippet: "Alpha title" });
    expect(results[1]?.match).toEqual({
      kind: "block",
      snippet: "Block text",
      blockId: "block-1",
    });
    expect(results[2]?.match).toEqual({ kind: "property", snippet: "Property text" });

    const calls = searchCalls(stub);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.method).toBe("GET");
    expect(call?.credentials).toBe("same-origin");
    expect(call?.headers.accept).toBe("application/json");
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.headers["content-type"]).toBeUndefined();
    const params = new URLSearchParams(call?.search ?? "");
    expect(params.get("q")).toBe("hello world/한글?&");
    expect(params.get("limit")).toBe("5");
    expect(call?.url).toContain("/api/search?q=");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");

    const second = stubAppFetch({
      overrides: {
        "GET /api/search": () => stubJsonResponse({ results: [] }),
      },
    });
    await searchPages("plain");
    const plainCall = searchCalls(second)[0];
    expect(new URLSearchParams(plainCall?.search ?? "").has("limit")).toBe(false);
  });

  it("returns no fetch result for empty or whitespace queries", async () => {
    const stub = stubAppFetch();
    expect(await searchPages("")).toEqual([]);
    expect(await searchPages("   \t  ")).toEqual([]);
    expect(searchCalls(stub)).toHaveLength(0);
  });

  it("rejects malformed result, page and match bodies safely", async () => {
    const cases: unknown[] = [
      { results: "not-an-array" },
      { results: [{ page: { id: "bad" }, match: { kind: "title", snippet: "x" } }] },
      {
        results: [{ page: makePageSummary(), match: { kind: "other", snippet: "x" } }],
      },
      {
        results: [{ page: makePageSummary(), match: { kind: "block", snippet: "x" } }],
      },
      {
        results: [{ page: makePageSummary(), match: { kind: "block", snippet: "x", blockId: "" } }],
      },
      {
        results: [
          {
            page: makePageSummary(),
            match: { kind: "title", snippet: "x", blockId: "block-1" },
          },
        ],
      },
      {
        results: [
          {
            page: makePageSummary(),
            match: { kind: "property", snippet: "x", blockId: "block-1" },
          },
        ],
      },
    ];
    for (const body of cases) {
      const stub = stubAppFetch({
        overrides: { "GET /api/search": () => stubJsonResponse(body) },
      });
      await expect(searchPages("x")).rejects.toMatchObject({
        kind: "invalid-response",
        message: "The server returned an unexpected response.",
      });
      expect(searchCalls(stub).length).toBe(1);
    }
  });

  it("maps HTTP, fallback, network and malformed failures to safe SearchApiError", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/search": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    await expect(searchPages("x")).rejects.toMatchObject({
      name: "SearchApiError",
      kind: "http",
      status: 403,
      code: "restricted_resource",
      message: "You do not have permission.",
      requestId: "test",
    });
    try {
      await searchPages("x");
    } catch (error) {
      expect(error).toBeInstanceOf(SearchApiError);
      expect(error).toBeInstanceOf(PageApiError);
    }

    stubAppFetch({
      overrides: {
        "GET /api/search": () => new Response("boom", { status: 502 }),
      },
    });
    await expect(searchPages("x")).rejects.toMatchObject({
      kind: "http",
      status: 502,
      code: "http_error",
      message: "The request failed with status 502.",
    });

    stubAppFetch({
      overrides: {
        "GET /api/search": () => {
          throw new TypeError("raw secret socket detail");
        },
      },
    });
    await expect(searchPages("x")).rejects.toMatchObject({
      kind: "network",
      status: null,
      message: "Could not reach the server. Check your connection and try again.",
    });

    stubAppFetch({
      overrides: {
        "GET /api/search": () => new Response("not json", { status: 200 }),
      },
    });
    await expect(searchPages("x")).rejects.toMatchObject({
      kind: "invalid-response",
      status: 200,
    });
  });
});

describe("search dialog and shortcut", () => {
  it("opens from the signed-in Search button, focuses the input and restores focus on Escape", async () => {
    stubAppFetch();
    renderApp(["/"]);
    const trigger = await screen.findByRole("button", { name: "Search" });
    expect(trigger.getAttribute("aria-keyshortcuts")).toBe("Control+K Meta+K Control+P Meta+P");
    expect(trigger.getAttribute("title")).toBe("Search (Ctrl+K or Ctrl+P)");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Search pages" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const input = screen.getByRole("textbox", { name: "Search pages" }) as HTMLInputElement;
    expect(input.placeholder).toBe("Search pages…");
    expect(document.activeElement).toBe(input);
    expect(screen.getByText("Type to search pages.")).toBeDefined();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("closes on backdrop click but not when clicking inside the dialog", async () => {
    stubAppFetch();
    renderApp(["/"]);
    fireEvent.click(await screen.findByRole("button", { name: "Search" }));
    const dialog = screen.getByRole("dialog", { name: "Search pages" });
    fireEvent.click(dialog);
    expect(screen.getByRole("dialog")).toBeDefined();
    const backdrop = dialog.parentElement;
    if (backdrop === null) throw new Error("Backdrop missing");
    fireEvent.click(backdrop);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens with Ctrl+K and Cmd+K, prevents default, and ignores modified keys", async () => {
    stubAppFetch();
    renderApp(["/"]);
    await screen.findByRole("button", { name: "Search" });
    await act(async () => {});

    const ctrlEvent = new KeyboardEvent("keydown", {
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(ctrlEvent);
    });
    expect(ctrlEvent.defaultPrevented).toBe(true);
    expect(screen.getByRole("dialog", { name: "Search pages" })).toBeDefined();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search pages" }), {
      key: "Escape",
    });

    const metaEvent = new KeyboardEvent("keydown", {
      key: "K",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(metaEvent);
    });
    expect(metaEvent.defaultPrevented).toBe(true);
    expect(screen.getByRole("dialog")).toBeDefined();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search pages" }), {
      key: "Escape",
    });

    const ignoredEvents = [
      new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true }),
      new KeyboardEvent("keydown", {
        key: "k",
        ctrlKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
      new KeyboardEvent("keydown", {
        key: "k",
        ctrlKey: true,
        repeat: true,
        bubbles: true,
        cancelable: true,
      }),
      new KeyboardEvent("keydown", {
        key: "k",
        ctrlKey: true,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    ];
    for (const event of ignoredEvents) {
      act(() => {
        window.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByRole("dialog")).toBeNull();
    }
  });

  it("shows no trigger or shortcut for signed-out prototype visitors", async () => {
    stubAppFetch({ setupRequired: false, session: null });
    renderApp(["/prototype/editor"]);
    expect(await screen.findByText("Prototype editor")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    const event = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps an empty query idle with zero fetches", async () => {
    const stub = stubAppFetch();
    renderDialog();
    const input = screen.getByRole("textbox", { name: "Search pages" });
    expect(screen.getByText("Type to search pages.")).toBeDefined();
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByText("Type to search pages.")).toBeDefined();
    expect(searchCalls(stub)).toHaveLength(0);
  });

  it("debounces rapid typing for 200 ms and can abort pending work on unmount", async () => {
    vi.useFakeTimers();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/search": () => stubJsonResponse({ results: validResults }),
      },
    });
    const { view } = renderDialog();
    const input = screen.getByRole("textbox", { name: "Search pages" });
    fireEvent.change(input, { target: { value: "a" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(searchCalls(stub)).toHaveLength(0);
    fireEvent.change(input, { target: { value: "ab" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(199);
    });
    expect(searchCalls(stub)).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await flushPromises();
    expect(searchCalls(stub)).toHaveLength(1);
    expect(new URLSearchParams(searchCalls(stub)[0]?.search ?? "").get("q")).toBe("ab");
    expect(screen.getByText("Alpha title")).toBeDefined();

    fireEvent.change(input, { target: { value: "pending" } });
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(searchCalls(stub)).toHaveLength(1);
  });

  it("aborts the previous request and ignores stale responses", async () => {
    vi.useFakeTimers();
    const responses: Array<{
      resolve: (value: Response) => void;
      signal: AbortSignal | null | undefined;
    }> = [];
    const stub = stubAppFetch({
      overrides: {
        "GET /api/search": (call) => {
          return new Promise<Response>((resolve) => {
            responses.push({ resolve, signal: call.signal });
          });
        },
      },
    });
    renderDialog();
    const input = screen.getByRole("textbox", { name: "Search pages" });
    fireEvent.change(input, { target: { value: "first" } });
    expect(screen.getByText("Searching…")).toBeDefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(searchCalls(stub)).toHaveLength(1);
    const first = responses[0];
    if (first === undefined) throw new Error("First request missing");
    expect(first.signal?.aborted).toBe(false);

    fireEvent.change(input, { target: { value: "second" } });
    expect(first.signal?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(searchCalls(stub)).toHaveLength(2);
    const second = responses[1];
    if (second === undefined) throw new Error("Second request missing");
    await act(async () => {
      second.resolve(
        stubJsonResponse({
          results: [
            {
              page: makePageSummary({ id: "second", title: rich("Second") }),
              match: { kind: "title", snippet: "Second snippet" },
            },
          ],
        }),
      );
    });
    await flushPromises();
    expect(screen.getByText("Second snippet")).toBeDefined();

    await act(async () => {
      first.resolve(
        stubJsonResponse({
          results: [
            {
              page: makePageSummary({ id: "first", title: rich("First") }),
              match: { kind: "title", snippet: "First snippet" },
            },
          ],
        }),
      );
    });
    await flushPromises();
    expect(screen.queryByText("First snippet")).toBeNull();
    expect(screen.getByText("Second snippet")).toBeDefined();
  });

  it("renders results as plain text and supports wrapped arrow navigation and Enter", async () => {
    vi.useFakeTimers();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/search": () =>
          stubJsonResponse({
            results: [
              {
                page: makePageSummary({ id: "page-1", title: rich("Alpha") }),
                match: { kind: "title", snippet: "<script>alert(1)</script>" },
              },
              {
                page: makePageSummary({ id: "page-2", title: [] }),
                match: { kind: "block", snippet: "Beta block", blockId: "b1" },
              },
            ],
          }),
      },
    });
    const { onClose } = renderDialog();
    const input = screen.getByRole("textbox", { name: "Search pages" });
    fireEvent.change(input, { target: { value: "query" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await flushPromises();
    const listbox = screen.getByRole("listbox", { name: "Search results" });
    expect(listbox).toBeDefined();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain("Alpha");
    expect(options[0]?.textContent).toContain("Title");
    expect(options[0]?.textContent).toContain("<script>alert(1)</script>");
    expect(options[1]?.textContent).toContain("Untitled");
    expect(options[1]?.textContent).toContain("Block");
    expect(screen.getByText("<script>alert(1)</script>")).toBeDefined();
    expect(document.querySelector("script")).toBeNull();

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await flushPromises();
    expect(screen.getByText("Route page-1")).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(searchCalls(stub)).toHaveLength(1);
  });

  it("navigates on click, encodes page ids and closes", async () => {
    vi.useFakeTimers();
    stubAppFetch({
      overrides: {
        "GET /api/search": () =>
          stubJsonResponse({
            results: [
              {
                page: makePageSummary({ id: "page/2", title: rich("Slash") }),
                match: { kind: "property", snippet: "Prop snippet" },
              },
            ],
          }),
      },
    });
    const { onClose } = renderDialog();
    const input = screen.getByRole("textbox", { name: "Search pages" });
    fireEvent.change(input, { target: { value: "slash" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await flushPromises();
    const option = screen.getByRole("option");
    fireEvent.click(option);
    expect(onClose).toHaveBeenCalledTimes(1);
    await flushPromises();
    expect(screen.getByText("Route page/2")).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows no-results and safe error states", async () => {
    vi.useFakeTimers();
    stubAppFetch({
      overrides: {
        "GET /api/search": () => stubJsonResponse({ results: [] }),
      },
    });
    const first = renderDialog();
    const input = screen.getByRole("textbox", { name: "Search pages" });
    fireEvent.change(input, { target: { value: "nothing" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await flushPromises();
    expect(screen.getByText("No pages match your search.")).toBeDefined();
    first.view.unmount();

    stubAppFetch({
      overrides: {
        "GET /api/search": () =>
          standardError(500, "internal_server_error", "Safe server message."),
      },
    });
    const second = renderDialog();
    fireEvent.change(screen.getByRole("textbox", { name: "Search pages" }), {
      target: { value: "boom" },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await flushPromises();
    expect(screen.getByRole("alert").textContent).toBe("Safe server message.");
    second.view.unmount();

    stubAppFetch({
      overrides: {
        "GET /api/search": () => {
          throw new TypeError("raw secret");
        },
      },
    });
    const third = renderDialog();
    fireEvent.change(screen.getByRole("textbox", { name: "Search pages" }), {
      target: { value: "fail" },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await flushPromises();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Could not reach the server.");
    expect(alert.textContent).not.toContain("raw secret");
    third.view.unmount();
  });
});
