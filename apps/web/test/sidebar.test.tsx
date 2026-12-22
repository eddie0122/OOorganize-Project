// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { DARK_QUERY, MOBILE_QUERY, stubAppFetch, stubMatchMedia } from "./support.js";

function renderApp(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

/** Renders the app and waits until the auth-guarded shell has resolved. */
async function renderShell(initialEntries: string[] = ["/"]) {
  const view = renderApp(initialEntries);
  await screen.findByRole("button", { name: /Open sidebar|Close sidebar/ });
  return view;
}

function desktop(): void {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
}

function mobile(): void {
  stubMatchMedia({ [MOBILE_QUERY]: true, [DARK_QUERY]: false });
}

beforeEach(() => {
  // Deterministic server: healthy `/api/health` and a signed-in owner session.
  stubAppFetch();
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
  it("starts open with the remembered-default state", async () => {
    desktop();
    await renderShell();
    expect(sidebarVisible()).toBe(true);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("true");
    expect(toggleButton().getAttribute("aria-label")).toBe("Close sidebar");
    // The sidebar content required by the plan.
    expect(screen.getByText("OOorganize")).toBeDefined();
    expect(screen.getByRole("link", { name: /Home/ })).toBeDefined();
    expect(screen.getByRole("heading", { name: "Pages", level: 2 })).toBeDefined();
    expect(await screen.findByText("No pages yet")).toBeDefined();
  });

  it("the toggle button collapses and re-expands, and remembers the state", async () => {
    desktop();
    await renderShell();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(false);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
    expect(toggleButton().getAttribute("aria-label")).toBe("Open sidebar");
    expect(localStorage.getItem("oo.sidebar")).toBe("collapsed");
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    expect(localStorage.getItem("oo.sidebar")).toBe("expanded");
  });

  it("the Ctrl+Backslash shortcut toggles the sidebar", async () => {
    desktop();
    await renderShell();
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", ctrlKey: true });
    expect(sidebarVisible()).toBe(false);
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", metaKey: true });
    expect(sidebarVisible()).toBe(true);
  });

  it("shows a Trash link to /trash", async () => {
    desktop();
    await renderShell();
    const trashLink = screen.getByRole("link", { name: "Trash" });
    expect(trashLink.getAttribute("href")).toBe("/trash");
  });

  it("the shortcut works through event.key when event.code differs", async () => {
    desktop();
    await renderShell();
    // A layout where the key types something else: only event.key is set.
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(sidebarVisible()).toBe(false);
    fireEvent.keyDown(window, { key: "\\", metaKey: true });
    expect(sidebarVisible()).toBe(true);
  });

  it("the shortcut ignores plain presses, AltGr, key repeat and IME composition", async () => {
    desktop();
    await renderShell();
    fireEvent.keyDown(window, { code: "Backslash", key: "\\" });
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", ctrlKey: true, altKey: true });
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", ctrlKey: true, repeat: true });
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { code: "Backslash", key: "\\", ctrlKey: true, isComposing: true });
    expect(sidebarVisible()).toBe(true);
  });

  it("the state survives a remount", async () => {
    desktop();
    const first = await renderShell();
    fireEvent.click(toggleButton());
    expect(localStorage.getItem("oo.sidebar")).toBe("collapsed");
    first.unmount();
    const second = renderApp();
    await screen.findByRole("button", { name: /Open sidebar|Close sidebar/ });
    expect(sidebarVisible()).toBe(false);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
    second.unmount();
  });

  it("a remembered collapsed state applies on mount", async () => {
    desktop();
    localStorage.setItem("oo.sidebar", "collapsed");
    await renderShell();
    expect(sidebarVisible()).toBe(false);
  });

  it("garbage storage falls back to the expanded default", async () => {
    desktop();
    localStorage.setItem("oo.sidebar", "banana");
    await renderShell();
    expect(sidebarVisible()).toBe(true);
  });
});

describe("mobile sidebar", () => {
  it("starts closed below 768 px", async () => {
    mobile();
    await renderShell();
    expect(sidebarVisible()).toBe(false);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("the toggle button opens an overlay with a backdrop", async () => {
    mobile();
    const { container } = await renderShell();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    expect(toggleButton().getAttribute("aria-expanded")).toBe("true");
    expect(toggleButton().getAttribute("aria-label")).toBe("Close sidebar");
    expect(backdrop(container)).not.toBeNull();
  });

  it("Escape closes the overlay", async () => {
    mobile();
    const { container } = await renderShell();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sidebarVisible()).toBe(false);
    expect(backdrop(container)).toBeNull();
  });

  it("a backdrop click closes the overlay", async () => {
    mobile();
    const { container } = await renderShell();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    const overlay = backdrop(container);
    expect(overlay).not.toBeNull();
    fireEvent.click(overlay as HTMLElement);
    expect(sidebarVisible()).toBe(false);
    expect(backdrop(container)).toBeNull();
  });

  it("navigating closes the overlay", async () => {
    mobile();
    const { container } = await renderShell(["/does-not-exist"]);
    expect(await screen.findByRole("heading", { name: "Page not found", level: 1 })).toBeDefined();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: "Go to Home" }));
    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(sidebarVisible()).toBe(false);
    expect(backdrop(container)).toBeNull();
  });

  it("tapping the link for the current page also closes the overlay", async () => {
    mobile();
    await renderShell();
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: /Home/ }));
    expect(sidebarVisible()).toBe(false);
  });

  it("leaves the remembered desktop state alone", async () => {
    // A collapsed desktop state, remembered before going to a small viewport.
    desktop();
    const first = await renderShell();
    fireEvent.click(toggleButton());
    expect(localStorage.getItem("oo.sidebar")).toBe("collapsed");
    first.unmount();

    mobile();
    const second = await renderShell();
    expect(sidebarVisible()).toBe(false);
    fireEvent.click(toggleButton());
    expect(sidebarVisible()).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sidebarVisible()).toBe(false);
    // The desktop preference was not touched by any of the mobile interactions.
    expect(localStorage.getItem("oo.sidebar")).toBe("collapsed");
    second.unmount();

    desktop();
    await renderShell();
    expect(sidebarVisible()).toBe(false);
  });
});
