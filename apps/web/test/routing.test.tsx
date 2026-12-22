// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import {
  DARK_QUERY,
  MOBILE_QUERY,
  makePageSummary,
  stubAppFetch,
  stubJsonResponse,
  stubMatchMedia,
} from "./support.js";

function renderApp(initialEntries: string[]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

function rich(text: string): ReturnType<typeof makePageSummary>["title"] {
  return text.length === 0 ? [] : [{ type: "text", text: { content: text, link: null } }];
}

function pageNotFound(): Response {
  return stubJsonResponse(
    {
      object: "error",
      status: 404,
      code: "object_not_found",
      message: "Page not found.",
      request_id: "test",
    },
    404,
  );
}

describe("routing", () => {
  beforeEach(() => {
    // Desktop viewport, OS asks for a light scheme; the server defaults to a
    // signed-in owner session and a healthy `/api/health`.
    stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
    stubAppFetch();
  });

  it("shows the home page at /", async () => {
    renderApp(["/"]);
    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(await screen.findByText("Server connected")).toBeDefined();
    // The shell's navigation also offers a Home link.
    expect(screen.getByRole("link", { name: /Home/ })).toBeDefined();
  });

  it("shows the production page shell at /p/:pageId", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          stubJsonResponse({
            page: makePageSummary({ id: "abc-123", title: rich("Hello page") }),
          }),
      },
    });
    renderApp(["/p/abc-123"]);
    const titleField = await screen.findByRole("textbox", { name: "Page title" });
    expect((titleField as HTMLInputElement).value).toBe("Hello page");
    expect(screen.getByTestId("page-editor-slot")).toBeDefined();
  });

  it("renders a malformed percent escape in a page id without crashing", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/100%25": () => pageNotFound(),
      },
    });
    renderApp(["/p/100%"]);
    expect(await screen.findByRole("heading", { name: "Page not found", level: 1 })).toBeDefined();
    // The top bar shows the same raw id while the page load goes through the server.
    expect(screen.getByText("100%")).toBeDefined();
    expect(
      stub.calls.some((call) => call.method === "GET" && call.path === "/api/pages/100%25"),
    ).toBe(true);
  });

  it("matches the page route case-insensitively like the router", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc": () =>
          stubJsonResponse({
            page: makePageSummary({ id: "abc", title: rich("Case page") }),
          }),
      },
    });
    renderApp(["/P/abc"]);
    const titleField = await screen.findByRole("textbox", { name: "Page title" });
    expect((titleField as HTMLInputElement).value).toBe("Case page");
    expect(screen.getByText("abc")).toBeDefined();
  });

  it("shows the not-found page for unknown paths and links home", async () => {
    renderApp(["/does-not-exist"]);
    expect(await screen.findByRole("heading", { name: "Page not found", level: 1 })).toBeDefined();
    const homeLink = screen.getByRole("link", { name: "Go to Home" });
    fireEvent.click(homeLink);
    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Page not found" })).toBeNull();
  });

  it("keeps the shell around every route", async () => {
    renderApp(["/p/abc-123"]);
    await screen.findByRole("textbox", { name: "Page title" });
    expect(screen.getByRole("banner")).toBeDefined();
    expect(screen.getByRole("complementary", { name: "Sidebar" })).toBeDefined();
    expect(screen.getByRole("main")).toBeDefined();
  });

  it("shows the trash page at /trash", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () => stubJsonResponse({ pages: [] }),
      },
    });
    renderApp(["/trash"]);
    expect(await screen.findByRole("heading", { name: "Trash", level: 1 })).toBeDefined();
    expect(await screen.findByText("Trash is empty")).toBeDefined();
  });
});
