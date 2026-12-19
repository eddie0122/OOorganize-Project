// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { DARK_QUERY, MOBILE_QUERY, stubMatchMedia } from "./support.js";

function renderApp(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

function desktop(): void {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
}

function mobile(): void {
  stubMatchMedia({ [MOBILE_QUERY]: true, [DARK_QUERY]: false });
}

beforeEach(() => {
  // The home page probes /api/health; keep the answer deterministic.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ status: "ok", database: "ok", version: "0.0.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
});

function sidebarVisible(): boolean {
  return screen.queryByRole("complementary", { name: "Sidebar" }) !== null;
}

function toggleButton(): HTMLElement {
  return screen.getByRole("button", { name: /Open sidebar|Close sidebar/ });
}

/** The mobile overlay backdrop is the only aria-hidden div in the shell. */
function backdrop(container: HTMLElement): HTMLElement | null {
  return container.querySelector("div[aria-hidden='true']");
}

describe("desktop sidebar", () => {
  it("starts open with the remembered-default state", () => {
    desktop();
    renderApp();
    expect(sidebarVisible()).toBe(true);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("true");
    expect(toggleButton().getAttribute("aria-label")).toBe("Close sidebar");
    // The sidebar content required by the plan.
    expect(screen.getByText("OOorganize")).toBeDefined();
    expect(screen.getByRole("link", { name: /Home/ })).toBeDefined();
    expect(screen.getByRole("heading", { name: "Pages", level: 2 })).toBeDefined();
    expect(screen.getByText("No pages yet")).toBeDefined();
  });

  it("the toggle button collapses and re-expands, and remembers the state", () => {
    desktop();
    renderApp();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(false);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
    expect(toggleButton().getAttribute("aria-label")).toBe("Open sidebar");
    expect(localStorage.getItem("oo.sidebar")).toBe("collapsed");
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    expect(localStorage.getItem("oo.sidebar")).toBe("expanded");
  });

  it("the Ctrl+Backslash shortcut toggles the sidebar", () => {
    desktop();
    renderApp();
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", ctrlKey: true });
    expect(sidebarVisible()).toBe(false);
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", metaKey: true });
    expect(sidebarVisible()).toBe(true);
  });

  it("the shortcut works through event.key when event.code differs", () => {
    desktop();
    renderApp();
    // A layout where the key types something else: only event.key is set.
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(sidebarVisible()).toBe(false);
    fireEvent.keyDown(window, { key: "\\", metaKey: true });
    expect(sidebarVisible()).toBe(true);
  });

  it("the shortcut ignores plain presses, AltGr, key repeat and IME composition", () => {
    desktop();
    renderApp();
    fireEvent.keyDown(window, { code: "Backslash", key: "\\" });
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", ctrlKey: true, altKey: true });
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", ctrlKey: true, repeat: true });
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", ctrlKey: true, isComposing: true });
    expect(sidebarVisible()).toBe(true);
  });

  it("the state survives a remount", () => {
    desktop();
    const first = renderApp();
    fireEvent.click(toggleButton());
    expect(localStorage.getItem("oo.sidebar")).toBe("collapsed");
    first.unmount();
    renderApp();
    expect(sidebarVisible()).toBe(false);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("a remembered collapsed state applies on mount", () => {
    desktop();
    localStorage.setItem("oo.sidebar", "collapsed");
    renderApp();
    expect(sidebarVisible()).toBe(false);
  });

  it("garbage storage falls back to the expanded default", () => {
    desktop();
    localStorage.setItem("oo.sidebar", "banana");
    renderApp();
    expect(sidebarVisible()).toBe(true);
  });
});

describe("mobile sidebar", () => {
  it("starts closed below 768 px", () => {
    mobile();
    renderApp();
    expect(sidebarVisible()).toBe(false);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("the toggle button opens an overlay with a backdrop", () => {
    mobile();
    const { container } = renderApp();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("true");
    expect(toggleButton().getAttribute("aria-label")).toBe("Close sidebar");
    expect(backdrop(container)).not.toBeNull();
  });

  it("Escape closes the overlay", () => {
    mobile();
    const { container } = renderApp();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sidebarVisible()).toBe(false);
    expect(backdrop(container)).toBeNull();
  });

  it("a backdrop click closes the overlay", () => {
    mobile();
    const { container } = renderApp();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    const overlay = backdrop(container);
    expect(overlay).not.toBeNull();
    fireEvent.click(overlay as HTMLElement);
    expect(sidebarVisible()).toBe(false);
    expect(backdrop(container)).toBeNull();
  });

  it("navigating closes the overlay", () => {
    mobile();
    const { container } = renderApp(["/does-not-exist"]);
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: "Go to Home" }));
    expect(screen.getByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(sidebarVisible()).toBe(false);
    expect(backdrop(container)).toBeNull();
  });

  it("tapping the link for the current page also closes the overlay", () => {
    mobile();
    renderApp();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: /Home/ }));
    expect(sidebarVisible()).toBe(false);
  });

  it("leaves the remembered desktop state alone", () => {
    // A collapsed desktop state, remembered before going to a small viewport.
    desktop();
    const first = renderApp();
    fireEvent.click(toggleButton());
    expect(localStorage.getItem("oo.sidebar")).toBe("collapsed");
    first.unmount();

    mobile();
    const second = renderApp();
    expect(sidebarVisible()).toBe(false);
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sidebarVisible()).toBe(false);
    // The desktop preference was not touched by any of the mobile interactions.
    expect(localStorage.getItem("oo.sidebar")).toBe("collapsed");
    second.unmount();

    desktop();
    renderApp();
    expect(sidebarVisible()).toBe(false);
  });
});
