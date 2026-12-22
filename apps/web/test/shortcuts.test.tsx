// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import {
  DARK_QUERY,
  MOBILE_QUERY,
  makePageSummary,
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
  ProductionEditor: ({ pageId }: { pageId: string }) => (
    <p data-testid="production-editor" data-page-id={pageId}>
      Editor {pageId}
    </p>
  ),
  editorUserFromAuth: () => ({ name: "User", color: "#3e6b8c" }),
}));

function renderApp(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

function dispatchKey(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

async function flushEffects(): Promise<void> {
  await act(async () => {});
}

function createCalls(stub: ReturnType<typeof stubAppFetch>) {
  return stub.calls.filter((call) => call.method === "POST" && call.path === "/api/pages");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
});

describe("Ctrl/Cmd+P quick open", () => {
  it("opens and focuses SearchDialog with Ctrl+P and Cmd+P while keeping Ctrl/Cmd+K", async () => {
    stubAppFetch();
    renderApp(["/"]);
    await screen.findByRole("button", { name: "Search" });
    await flushEffects();

    const ctrlP = dispatchKey({ key: "p", code: "KeyP", ctrlKey: true });
    expect(ctrlP.defaultPrevented).toBe(true);
    expect(screen.getByRole("dialog", { name: "Search pages" })).toBeDefined();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Search pages" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search pages" }), {
      key: "Escape",
    });

    const metaP = dispatchKey({ key: "P", metaKey: true });
    expect(metaP.defaultPrevented).toBe(true);
    expect(screen.getByRole("dialog")).toBeDefined();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search pages" }), {
      key: "Escape",
    });

    const metaK = dispatchKey({ key: "k", metaKey: true });
    expect(metaK.defaultPrevented).toBe(true);
    expect(screen.getByRole("dialog")).toBeDefined();
  });

  it("ignores composing, repeat, Alt, shifted P and unmodified keys", async () => {
    stubAppFetch();
    renderApp(["/"]);
    await screen.findByRole("button", { name: "Search" });
    await flushEffects();

    const ignored = [
      { key: "p", ctrlKey: true, isComposing: true },
      { key: "p", ctrlKey: true, repeat: true },
      { key: "p", ctrlKey: true, altKey: true },
      { key: "P", ctrlKey: true, shiftKey: true },
      { key: "p" },
      { key: "k" },
    ];
    for (const init of ignored) {
      const event = dispatchKey(init);
      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByRole("dialog")).toBeNull();
    }
  });

  it("does nothing when signed out", async () => {
    stubAppFetch({ setupRequired: false, session: null });
    renderApp(["/prototype/editor"]);
    await screen.findByText("Prototype editor");
    await flushEffects();
    const event = dispatchKey({ key: "p", ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Ctrl/Cmd+Shift+N new page", () => {
  it("creates a root page, navigates to it and advertises accessible hints", async () => {
    const stub = stubAppFetch({
      overrides: {
        "POST /api/pages": () =>
          stubJsonResponse({ page: makePageSummary({ id: "new-1", title: [] }) }, 201),
      },
    });
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    await flushEffects();
    const button = screen.getByRole("button", { name: "New page" });
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+N Meta+Shift+N");
    expect(button.getAttribute("title")).toBe("New page (Ctrl+Shift+N)");

    const event = dispatchKey({ key: "n", code: "KeyN", ctrlKey: true, shiftKey: true });
    expect(event.defaultPrevented).toBe(true);
    const editor = await screen.findByTestId("production-editor");
    expect(editor.getAttribute("data-page-id")).toBe("new-1");
    const calls = createCalls(stub);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ parentType: "workspace", title: "" });
  });

  it("supports Cmd+Shift+N", async () => {
    const stub = stubAppFetch({
      overrides: {
        "POST /api/pages": () =>
          stubJsonResponse({ page: makePageSummary({ id: "new-2", title: [] }) }, 201),
      },
    });
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    await flushEffects();
    const event = dispatchKey({ key: "N", code: "KeyN", metaKey: true, shiftKey: true });
    expect(event.defaultPrevented).toBe(true);
    await screen.findByTestId("production-editor");
    expect(createCalls(stub)).toHaveLength(1);
  });

  it("ignores composing, repeat, Alt, missing shift and unmodified keys", async () => {
    const stub = stubAppFetch();
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    await flushEffects();

    const ignored = [
      { key: "n", ctrlKey: true, shiftKey: true, isComposing: true },
      { key: "n", ctrlKey: true, shiftKey: true, repeat: true },
      { key: "n", ctrlKey: true, shiftKey: true, altKey: true },
      { key: "n", ctrlKey: true },
      { key: "n" },
    ];
    for (const init of ignored) {
      const event = dispatchKey(init);
      expect(event.defaultPrevented).toBe(false);
      expect(createCalls(stub)).toHaveLength(0);
    }
  });

  it("avoids duplicate creates while the request is pending", async () => {
    const pending = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "POST /api/pages": () => pending.promise,
      },
    });
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    await flushEffects();

    const first = dispatchKey({ key: "n", ctrlKey: true, shiftKey: true });
    const second = dispatchKey({ key: "n", ctrlKey: true, shiftKey: true });
    expect(first.defaultPrevented).toBe(true);
    expect(second.defaultPrevented).toBe(true);
    await waitFor(() => expect(createCalls(stub)).toHaveLength(1));

    await act(async () => {
      pending.resolve(stubJsonResponse({ page: makePageSummary({ id: "new-3", title: [] }) }, 201));
    });
    await screen.findByTestId("production-editor");
    expect(createCalls(stub)).toHaveLength(1);
  });

  it("does nothing when signed out", async () => {
    const stub = stubAppFetch({ setupRequired: false, session: null });
    renderApp(["/prototype/editor"]);
    await screen.findByText("Prototype editor");
    await flushEffects();
    const event = dispatchKey({ key: "n", ctrlKey: true, shiftKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(createCalls(stub)).toHaveLength(0);
  });
});
