// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { DARK_QUERY, MOBILE_QUERY, stubMatchMedia } from "./support.js";

function renderApp(initialEntries: string[]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

describe("routing", () => {
  beforeEach(() => {
    // Desktop viewport, OS asks for a light scheme; the health endpoint
    // answers 200 so the home page settles on "Server connected".
    stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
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

  it("shows the home page at /", async () => {
    renderApp(["/"]);
    expect(screen.getByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(await screen.findByText("Server connected")).toBeDefined();
    // The shell's navigation also offers a Home link.
    expect(screen.getByRole("link", { name: /Home/ })).toBeDefined();
  });

  it("shows the page placeholder at /p/:pageId", () => {
    renderApp(["/p/abc-123"]);
    expect(screen.getByRole("heading", { name: "Page abc-123", level: 1 })).toBeDefined();
    expect(screen.getByText("The editor is not built yet.")).toBeDefined();
  });

  it("renders a malformed percent escape in a page id without crashing", () => {
    renderApp(["/p/100%"]);
    expect(screen.getByRole("heading", { name: "Page 100%", level: 1 })).toBeDefined();
    // The top bar shows the same raw id as the placeholder.
    expect(screen.getByText("100%")).toBeDefined();
  });

  it("matches the page route case-insensitively like the router", () => {
    renderApp(["/P/abc"]);
    expect(screen.getByRole("heading", { name: "Page abc", level: 1 })).toBeDefined();
    expect(screen.getByText("abc")).toBeDefined();
  });

  it("shows the not-found page for unknown paths and links home", () => {
    renderApp(["/does-not-exist"]);
    expect(screen.getByRole("heading", { name: "Page not found", level: 1 })).toBeDefined();
    const homeLink = screen.getByRole("link", { name: "Go to Home" });
    fireEvent.click(homeLink);
    expect(screen.getByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Page not found" })).toBeNull();
  });

  it("keeps the shell around every route", () => {
    renderApp(["/p/abc-123"]);
    expect(screen.getByRole("banner")).toBeDefined();
    expect(screen.getByRole("complementary", { name: "Sidebar" })).toBeDefined();
    expect(screen.getByRole("main")).toBeDefined();
  });
});
