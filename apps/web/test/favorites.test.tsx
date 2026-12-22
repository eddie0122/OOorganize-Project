// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import {
  listFavorites,
  PageApiError,
  type PageSummary,
  type PageTreeNode,
  setFavorite,
} from "../src/api/pages.js";
import { Breadcrumbs } from "../src/pages/Breadcrumbs.js";
import { buildBreadcrumbs } from "../src/pages/breadcrumbModel.js";
import { FavoriteButton } from "../src/pages/FavoriteButton.js";
import {
  FAVORITES_CHANGED_EVENT,
  favoriteIconEmoji,
  favoriteLabel,
  notifyFavoritesChanged,
} from "../src/pages/favorites.js";
import { PagePage } from "../src/pages/PagePage.js";
import {
  notifyRecentPagesChanged,
  RECENT_PAGES_CHANGED_EVENT,
  RECENT_PAGES_MAX,
  RECENT_PAGES_STORAGE_KEY,
  readRecentPageIds,
  recordRecentPage,
} from "../src/pages/recentPages.js";
import {
  DARK_QUERY,
  FakeEventSource,
  MOBILE_QUERY,
  makePageSummary,
  type StubAppFetch,
  type StubHandler,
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
      Editor for {pageId}
    </p>
  ),
  editorUserFromAuth: () => ({ name: "User", color: "#3e6b8c" }),
}));

const TRASHED_ISO = "2026-12-22T12:00:00.000Z";

function rich(text: string): PageSummary["title"] {
  return text.length === 0 ? [] : [{ type: "text", text: { content: text, link: null } }];
}

function summary(overrides: Partial<PageSummary> = {}): PageSummary {
  return makePageSummary({ id: "p1", title: rich("Page One"), ...overrides });
}

function node(overrides: Partial<PageTreeNode> = {}): PageTreeNode {
  const { children, ...rest } = overrides;
  return { ...summary(rest), children: children ?? [] };
}

function standardError(status: number, code: string, message: string): Response {
  return stubJsonResponse({ object: "error", status, code, message, request_id: "test" }, status);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderApp(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

function renderPage(initialPath = "/p/p1") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/p/:pageId" element={<PagePage />} />
        <Route path="/" element={<p>Home route</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderBreadcrumbs(pageId: string) {
  return render(
    <MemoryRouter>
      <Breadcrumbs pageId={pageId} />
    </MemoryRouter>,
  );
}

function callsFor(stub: StubAppFetch, method: string, path: string) {
  return stub.calls.filter((call) => call.method === method && call.path === path);
}

function treeCalls(stub: StubAppFetch) {
  return callsFor(stub, "GET", "/api/pages/tree");
}

function favoritesCalls(stub: StubAppFetch) {
  return callsFor(stub, "GET", "/api/pages/favorites");
}

const eventCleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of eventCleanups.splice(0)) cleanup();
});

function captureEvents(type: string): Event[] {
  const events: Event[] = [];
  const listener = (event: Event): void => {
    events.push(event);
  };
  window.addEventListener(type, listener);
  eventCleanups.push(() => window.removeEventListener(type, listener));
  return events;
}

beforeEach(() => {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
});

describe("favorites API client", () => {
  it("lists favorites with a same-origin GET and parses strict summaries", async () => {
    const second = summary({ id: "p2", title: rich("Second") });
    const first = summary({ id: "p1", title: rich("First") });
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [second, first] }),
      },
    });

    expect(await listFavorites()).toEqual([second, first]);
    const call = favoritesCalls(stub)[0];
    expect(call).toBeDefined();
    expect(call?.credentials).toBe("same-origin");
    expect(call?.body).toBeUndefined();
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.headers["content-type"]).toBeUndefined();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");
  });

  it("rejects malformed favorites bodies with safe invalid-response errors", async () => {
    const bodies: unknown[] = [
      [],
      { pages: "nope" },
      { pages: [{ id: "bad" }] },
      { pages: [summary(), { id: "p2" }] },
    ];
    for (const body of bodies) {
      stubAppFetch({
        overrides: {
          "GET /api/pages/favorites": () => stubJsonResponse(body),
        },
      });
      await expect(listFavorites()).rejects.toMatchObject({
        kind: "invalid-response",
        code: "invalid_response",
        status: 200,
        message: "The server returned an unexpected response.",
      });
    }
  });

  it("maps favorites HTTP, network and fallback errors without raw details", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/favorites": () =>
          standardError(401, "unauthorized", "Authentication required."),
      },
    });
    await expect(listFavorites()).rejects.toMatchObject({
      kind: "http",
      status: 401,
      code: "unauthorized",
      message: "Authentication required.",
      requestId: "test",
    });

    stubAppFetch({
      overrides: {
        "GET /api/pages/favorites": () => {
          throw new TypeError("raw network secret");
        },
      },
    });
    try {
      await listFavorites();
      throw new Error("expected listFavorites to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(PageApiError);
      expect((error as PageApiError).kind).toBe("network");
      expect((error as Error).message).not.toContain("raw network secret");
    }

    stubAppFetch({
      overrides: {
        "GET /api/pages/favorites": () => new Response("boom", { status: 500 }),
      },
    });
    await expect(listFavorites()).rejects.toMatchObject({
      kind: "http",
      status: 500,
      code: "http_error",
      message: "The request failed with status 500.",
    });
  });

  it("posts exact favorite bodies to the encoded page route and parses state", async () => {
    const stub = stubAppFetch({
      overrides: {
        "POST /api/pages/root%2F1/favorite": (call) =>
          stubJsonResponse({
            pageId: "root/1",
            favorite: (call.body as { favorite?: boolean }).favorite === true,
          }),
      },
    });

    expect(await setFavorite("root/1", true)).toEqual({ pageId: "root/1", favorite: true });
    expect(await setFavorite("root/1", false)).toEqual({ pageId: "root/1", favorite: false });

    const calls = callsFor(stub, "POST", "/api/pages/root%2F1/favorite");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body).toEqual({ favorite: true });
    expect(calls[1]?.body).toEqual({ favorite: false });
    for (const call of calls) {
      expect(call.credentials).toBe("same-origin");
      expect(call.headers["content-type"]).toBe("application/json");
      expect(call.headers.accept).toBe("application/json");
      expect(call.headers.authorization).toBeUndefined();
    }
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");
  });

  it("rejects mismatched or malformed favorite responses and maps HTTP errors", async () => {
    stubAppFetch({
      overrides: {
        "POST /api/pages/p1/favorite": () => stubJsonResponse({ pageId: "p2", favorite: true }),
      },
    });
    await expect(setFavorite("p1", true)).rejects.toMatchObject({ kind: "invalid-response" });

    stubAppFetch({
      overrides: {
        "POST /api/pages/p1/favorite": () => stubJsonResponse({ pageId: "p1", favorite: "yes" }),
      },
    });
    await expect(setFavorite("p1", true)).rejects.toMatchObject({ kind: "invalid-response" });

    stubAppFetch({
      overrides: {
        "POST /api/pages/p1/favorite": () => stubJsonResponse([]),
      },
    });
    await expect(setFavorite("p1", true)).rejects.toMatchObject({ kind: "invalid-response" });

    stubAppFetch({
      overrides: {
        "POST /api/pages/p1/favorite": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    await expect(setFavorite("p1", true)).rejects.toMatchObject({
      kind: "http",
      status: 403,
      code: "restricted_resource",
      message: "You do not have permission.",
    });
  });
});

describe("recent page storage helpers", () => {
  it("reads defensively, filters invalid ids, dedupes and caps at the limit", () => {
    expect(readRecentPageIds()).toEqual([]);
    localStorage.setItem(RECENT_PAGES_STORAGE_KEY, "{not json");
    expect(readRecentPageIds()).toEqual([]);
    localStorage.setItem(RECENT_PAGES_STORAGE_KEY, JSON.stringify({ ids: ["p1"] }));
    expect(readRecentPageIds()).toEqual([]);

    const invalidId = `bad\u0000id`;
    const tooLong = "x".repeat(201);
    const stored = [
      "p1",
      "  ",
      42,
      null,
      " p2 ",
      "p1",
      invalidId,
      tooLong,
      "p3",
      "p4",
      "p5",
      "p6",
      "p7",
      "p8",
      "p9",
      "p10",
      "p11",
    ];
    localStorage.setItem(RECENT_PAGES_STORAGE_KEY, JSON.stringify(stored));
    expect(readRecentPageIds()).toEqual([
      "p1",
      "p2",
      "p3",
      "p4",
      "p5",
      "p6",
      "p7",
      "p8",
      "p9",
      "p10",
    ]);
    expect(readRecentPageIds()).toHaveLength(RECENT_PAGES_MAX);
  });

  it("records newest-first per id and ignores invalid ids", () => {
    expect(recordRecentPage("p1")).toEqual(["p1"]);
    expect(JSON.parse(localStorage.getItem(RECENT_PAGES_STORAGE_KEY) ?? "null")).toEqual(["p1"]);
    expect(recordRecentPage("p2")).toEqual(["p2", "p1"]);
    expect(recordRecentPage("p1")).toEqual(["p1", "p2"]);
    expect(recordRecentPage("  ")).toEqual(["p1", "p2"]);
    expect(recordRecentPage("bad\u0007id")).toEqual(["p1", "p2"]);
    expect(recordRecentPage("x".repeat(201))).toEqual(["p1", "p2"]);
    for (let index = 3; index <= 12; index += 1) {
      recordRecentPage(`p${index}`);
    }
    const stored = JSON.parse(localStorage.getItem(RECENT_PAGES_STORAGE_KEY) ?? "null") as string[];
    expect(stored).toHaveLength(RECENT_PAGES_MAX);
    expect(stored[0]).toBe("p12");
    expect(stored[9]).toBe("p3");
  });

  it("swallows unavailable or throwing storage and dispatches change notifications", () => {
    const throwStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    vi.stubGlobal("localStorage", throwStorage);
    expect(readRecentPageIds()).toEqual([]);
    expect(recordRecentPage("p1")).toEqual(["p1"]);
    expect(() => notifyRecentPagesChanged()).not.toThrow();

    const events = captureEvents(RECENT_PAGES_CHANGED_EVENT);
    notifyRecentPagesChanged();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe(RECENT_PAGES_CHANGED_EVENT);
  });
});

describe("favorite helper functions", () => {
  it("accepts canonical emoji icons and rejects unsafe or legacy shapes", () => {
    expect(favoriteIconEmoji({ type: "emoji", emoji: "📄" })).toBe("📄");
    expect(favoriteIconEmoji({ type: "emoji", emoji: "  📄  " })).toBe("📄");
    expect(favoriteIconEmoji({ type: "emoji", emoji: "\u0001📄\u007f" })).toBe("📄");
    expect(favoriteIconEmoji({ type: "emoji", emoji: "" })).toBeNull();
    expect(favoriteIconEmoji({ type: "emoji", emoji: "   " })).toBeNull();
    expect(favoriteIconEmoji({ type: "emoji", emoji: "x".repeat(33) })).toBeNull();
    expect(favoriteIconEmoji("📄")).toBeNull();
    expect(favoriteIconEmoji(["📄"])).toBeNull();
    expect(favoriteIconEmoji({ emoji: "📄" })).toBeNull();
    expect(favoriteIconEmoji({ type: "page", emoji: "📄" })).toBeNull();
    expect(favoriteIconEmoji({ type: "emoji", emoji: 123 })).toBeNull();
    expect(
      favoriteIconEmoji(Object.assign(Object.create({ type: "emoji" }), { emoji: "📄" })),
    ).toBeNull();
    expect(favoriteIconEmoji(null)).toBeNull();
  });

  it("derives safe labels and dispatches change notifications", () => {
    expect(favoriteLabel({ title: rich("Renamed page") })).toBe("Renamed page");
    expect(favoriteLabel({ title: [] })).toBe("Untitled");
    expect(favoriteLabel({ title: "not-a-title" as unknown as PageSummary["title"] })).toBe(
      "Untitled",
    );

    const events = captureEvents(FAVORITES_CHANGED_EVENT);
    expect(() => notifyFavoritesChanged()).not.toThrow();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe(FAVORITES_CHANGED_EVENT);
  });
});

describe("breadcrumb builder and component", () => {
  it("builds root-to-current chains and handles missing, malformed and cyclic trees", () => {
    const tree = [
      node({
        id: "r1",
        title: rich("Root One"),
        children: [
          node({
            id: "c1",
            parentType: "page",
            parentId: "r1",
            title: rich("Child One"),
            children: [
              node({
                id: "g1",
                parentType: "page",
                parentId: "c1",
                title: rich("Grandchild"),
              }),
            ],
          }),
        ],
      }),
      node({ id: "r2", title: [] }),
    ];

    expect(buildBreadcrumbs(tree, "g1")).toEqual([
      { id: "r1", title: "Root One" },
      { id: "c1", title: "Child One" },
      { id: "g1", title: "Grandchild" },
    ]);
    expect(buildBreadcrumbs(tree, "r1")).toEqual([{ id: "r1", title: "Root One" }]);
    expect(buildBreadcrumbs(tree, "r2")).toEqual([{ id: "r2", title: "" }]);
    expect(buildBreadcrumbs(tree, "missing")).toEqual([]);
    expect(buildBreadcrumbs(tree, "")).toEqual([]);
    expect(buildBreadcrumbs([null, "bad", { id: 1 }] as unknown as PageTreeNode[], "g1")).toEqual(
      [],
    );

    const cyclic: Record<string, unknown> = { id: "a", title: rich("A"), children: [] };
    (cyclic.children as unknown[]).push(cyclic);
    expect(
      buildBreadcrumbs([cyclic as unknown as PageTreeNode], "a").map((item) => item.id),
    ).toEqual(["a"]);
  });

  it("renders ancestor links, aria-hidden separators and the current page", async () => {
    const tree = [
      node({
        id: "r1",
        title: rich("Root One"),
        children: [
          node({
            id: "c1",
            parentType: "page",
            parentId: "r1",
            position: "a0",
            title: rich("Child One"),
          }),
        ],
      }),
    ];
    const stub = stubAppFetch({
      overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages: tree }) },
    });

    renderBreadcrumbs("c1");
    const nav = await screen.findByRole("navigation", { name: "Breadcrumbs" });
    const rootLink = within(nav).getByRole("link", { name: "Root One" });
    expect(rootLink.getAttribute("href")).toBe("/p/r1");
    const separator = within(nav).getByText("/");
    expect(separator.getAttribute("aria-hidden")).toBe("true");
    const current = within(nav).getByText("Child One");
    expect(current.getAttribute("aria-current")).toBe("page");
    expect(current.tagName).toBe("SPAN");
    expect(treeCalls(stub)).toHaveLength(1);
  });

  it("renders nothing for root, missing, error and stale tree responses", async () => {
    const tree = [node({ id: "r1", title: rich("Root One") })];
    const rootStub = stubAppFetch({
      overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages: tree }) },
    });
    const rootView = renderBreadcrumbs("r1");
    await waitFor(() => expect(treeCalls(rootStub)).toHaveLength(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
    rootView.unmount();

    const missingStub = stubAppFetch({
      overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages: tree }) },
    });
    const missingView = renderBreadcrumbs("ghost");
    await waitFor(() => expect(treeCalls(missingStub)).toHaveLength(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    missingView.unmount();

    const errorStub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => standardError(500, "internal_error", "Server failed."),
      },
    });
    renderBreadcrumbs("c1");
    await waitFor(() => expect(treeCalls(errorStub)).toHaveLength(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores stale tree responses after the page id changes", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    let call = 0;
    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          call += 1;
          return call === 1 ? first.promise : second.promise;
        },
      },
    });

    const view = render(
      <MemoryRouter>
        <Breadcrumbs pageId="c1" />
      </MemoryRouter>,
    );
    view.rerender(
      <MemoryRouter>
        <Breadcrumbs pageId="c2" />
      </MemoryRouter>,
    );

    const staleTree = [
      node({
        id: "r1",
        title: rich("Root One"),
        children: [
          node({
            id: "c1",
            parentType: "page",
            parentId: "r1",
            title: rich("Stale Child"),
          }),
        ],
      }),
    ];
    const freshTree = [
      node({
        id: "r2",
        title: rich("Root Two"),
        children: [
          node({
            id: "c2",
            parentType: "page",
            parentId: "r2",
            title: rich("Fresh Child"),
          }),
        ],
      }),
    ];

    await act(async () => {
      first.resolve(stubJsonResponse({ pages: staleTree }));
      await first.promise;
    });
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();

    await act(async () => {
      second.resolve(stubJsonResponse({ pages: freshTree }));
      await second.promise;
    });
    const nav = await screen.findByRole("navigation", { name: "Breadcrumbs" });
    expect(within(nav).getByRole("link", { name: "Root Two" }).getAttribute("href")).toBe("/p/r2");
    expect(within(nav).queryByText("Stale Child")).toBeNull();
  });
});

describe("FavoriteButton and page integration", () => {
  it("reflects the initial favorite state from the favorites list", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: summary({ id: "p1" }) }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [summary({ id: "p1" })] }),
      },
    });
    renderPage("/p/p1");
    const favoriteButton = await screen.findByRole("button", {
      name: "Remove from favorites",
    });
    expect(favoriteButton.getAttribute("aria-pressed")).toBe("true");
    expect(favoriteButton.hasAttribute("disabled")).toBe(false);
  });

  it("starts unfavorited and sends the toggle POST body while updating labels and events", async () => {
    const favoritesChanged = captureEvents(FAVORITES_CHANGED_EVENT);
    const toggle: StubHandler = (call) =>
      stubJsonResponse({
        pageId: "p1",
        favorite: (call.body as { favorite?: boolean }).favorite === true,
      });
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: summary({ id: "p1" }) }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [] }),
        "POST /api/pages/p1/favorite": toggle,
      },
    });
    renderPage("/p/p1");
    const addButton = await screen.findByRole("button", { name: "Add to favorites" });
    await waitFor(() => expect(addButton.hasAttribute("disabled")).toBe(false));
    expect(addButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(addButton);
    const removeButton = await screen.findByRole("button", { name: "Remove from favorites" });
    expect(removeButton.getAttribute("aria-pressed")).toBe("true");
    expect(favoritesChanged).toHaveLength(1);
    expect(favoritesChanged[0]?.type).toBe(FAVORITES_CHANGED_EVENT);

    fireEvent.click(removeButton);
    const restored = await screen.findByRole("button", { name: "Add to favorites" });
    expect(restored.getAttribute("aria-pressed")).toBe("false");
    expect(favoritesChanged).toHaveLength(2);

    const posts = callsFor(stub, "POST", "/api/pages/p1/favorite");
    expect(posts).toHaveLength(2);
    expect(posts[0]?.body).toEqual({ favorite: true });
    expect(posts[1]?.body).toEqual({ favorite: false });
    expect(posts[0]?.credentials).toBe("same-origin");
    expect(posts[0]?.headers["content-type"]).toBe("application/json");
    expect(posts[0]?.headers.authorization).toBeUndefined();
  });

  it("keeps state, shows a safe alert and re-enables after a toggle failure", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: summary({ id: "p1" }) }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [] }),
        "POST /api/pages/p1/favorite": () => {
          throw new TypeError("raw secret failure");
        },
      },
    });
    renderPage("/p/p1");
    const button = await screen.findByRole("button", { name: "Add to favorites" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));

    fireEvent.click(button);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Could not reach the server. Check your connection and try again.",
    );
    expect(alert.textContent).not.toContain("raw secret");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    expect(screen.getByRole("textbox", { name: "Page title" })).toBeDefined();
  });

  it("disables while pending and ignores double clicks", async () => {
    const pendingPost = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: summary({ id: "p1" }) }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [] }),
        "POST /api/pages/p1/favorite": () => pendingPost.promise,
      },
    });
    renderPage("/p/p1");
    const button = await screen.findByRole("button", { name: "Add to favorites" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));

    fireEvent.click(button);
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(callsFor(stub, "POST", "/api/pages/p1/favorite")).toHaveLength(1);

    await act(async () => {
      pendingPost.resolve(stubJsonResponse({ pageId: "p1", favorite: true }));
      await pendingPost.promise;
    });
    const removeButton = await screen.findByRole("button", { name: "Remove from favorites" });
    expect(removeButton.hasAttribute("disabled")).toBe(false);
  });

  it("ignores stale favorite loads after page change and stale toggles after unmount", async () => {
    const firstLoad = deferred<Response>();
    const secondLoad = deferred<Response>();
    let loadCalls = 0;
    stubAppFetch({
      overrides: {
        "GET /api/pages/favorites": () => {
          loadCalls += 1;
          return loadCalls === 1 ? firstLoad.promise : secondLoad.promise;
        },
      },
    });

    const view = render(<FavoriteButton pageId="p1" />);
    view.rerender(<FavoriteButton pageId="p2" />);
    await act(async () => {
      secondLoad.resolve(stubJsonResponse({ pages: [summary({ id: "p2" })] }));
      await secondLoad.promise;
    });
    expect(await screen.findByRole("button", { name: "Remove from favorites" })).toBeDefined();
    await act(async () => {
      firstLoad.resolve(stubJsonResponse({ pages: [summary({ id: "p1" })] }));
      await firstLoad.promise;
    });
    expect(screen.getByRole("button", { name: "Remove from favorites" })).toBeDefined();
    view.unmount();

    const pendingToggle = deferred<Response>();
    const events = captureEvents(FAVORITES_CHANGED_EVENT);
    stubAppFetch({
      overrides: {
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [] }),
        "POST /api/pages/p1/favorite": () => pendingToggle.promise,
      },
    });
    const toggleView = render(<FavoriteButton pageId="p1" />);
    const button = await screen.findByRole("button", { name: "Add to favorites" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    toggleView.unmount();
    await act(async () => {
      pendingToggle.resolve(stubJsonResponse({ pageId: "p1", favorite: true }));
      await pendingToggle.promise;
    });
    expect(events).toHaveLength(0);
  });

  it("renders breadcrumbs for nested pages and hides favorite controls on trashed pages", async () => {
    const tree = [
      node({
        id: "r1",
        title: rich("Root One"),
        children: [
          node({
            id: "p1",
            parentType: "page",
            parentId: "r1",
            position: "a0",
            title: rich("Child One"),
          }),
        ],
      }),
    ];
    const activeStub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: summary({ id: "p1" }) }),
        "GET /api/pages/tree": () => stubJsonResponse({ pages: tree }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [] }),
      },
    });
    const activeView = renderPage("/p/p1");
    const nav = await screen.findByRole("navigation", { name: "Breadcrumbs" });
    expect(within(nav).getByRole("link", { name: "Root One" }).getAttribute("href")).toBe("/p/r1");
    expect(within(nav).getByText("Child One").getAttribute("aria-current")).toBe("page");
    expect(favoritesCalls(activeStub)).toHaveLength(1);
    activeView.unmount();

    const trashedStub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () =>
          stubJsonResponse({
            page: summary({
              id: "p1",
              inTrash: true,
              trashedAt: TRASHED_ISO,
            }),
          }),
      },
    });
    renderPage("/p/p1");
    await screen.findByRole("textbox", { name: "Page title" });
    expect(screen.queryByRole("button", { name: /favorites/ })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
    expect(favoritesCalls(trashedStub)).toHaveLength(0);
    expect(treeCalls(trashedStub)).toHaveLength(0);
  });

  it("renders no breadcrumb or alert for a root page or failed tree fetch", async () => {
    const rootStub = stubAppFetch({
      overrides: {
        "GET /api/pages/r1": () =>
          stubJsonResponse({ page: summary({ id: "r1", title: rich("Root One") }) }),
        "GET /api/pages/tree": () =>
          stubJsonResponse({ pages: [node({ id: "r1", title: rich("Root One") })] }),
      },
    });
    const rootView = renderPage("/p/r1");
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() => expect(treeCalls(rootStub)).toHaveLength(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    rootView.unmount();

    const failingStub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: summary({ id: "p1" }) }),
        "GET /api/pages/tree": () => new Response("boom", { status: 500 }),
        "GET /api/pages/favorites": () => new Response("boom", { status: 500 }),
      },
    });
    renderPage("/p/p1");
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() => {
      expect(treeCalls(failingStub)).toHaveLength(1);
      expect(favoritesCalls(failingStub)).toHaveLength(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("recent page recording", () => {
  it("records active page visits in oo.recent and notifies without storing secrets", async () => {
    const events = captureEvents(RECENT_PAGES_CHANGED_EVENT);
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: summary({ id: "p1" }) }),
        "GET /api/pages/tree": () =>
          stubJsonResponse({ pages: [node({ id: "p1", title: rich("Page One") })] }),
      },
    });
    renderPage("/p/p1");
    await screen.findByRole("textbox", { name: "Page title" });
    expect(JSON.parse(localStorage.getItem(RECENT_PAGES_STORAGE_KEY) ?? "null")).toEqual(["p1"]);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]?.type).toBe(RECENT_PAGES_CHANGED_EVENT);
    expect(treeCalls(stub)).toHaveLength(1);

    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
    expect(keys).toEqual([RECENT_PAGES_STORAGE_KEY]);
    expect(localStorage.getItem(RECENT_PAGES_STORAGE_KEY)).not.toContain("token");
    expect(localStorage.getItem(RECENT_PAGES_STORAGE_KEY)).not.toContain("secret");
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");
  });

  it("does not record trashed page visits", async () => {
    const events = captureEvents(RECENT_PAGES_CHANGED_EVENT);
    stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () =>
          stubJsonResponse({
            page: summary({ id: "p1", inTrash: true, trashedAt: TRASHED_ISO }),
          }),
      },
    });
    renderPage("/p/p1");
    await screen.findByRole("textbox", { name: "Page title" });
    expect(localStorage.getItem(RECENT_PAGES_STORAGE_KEY)).toBeNull();
    expect(events).toHaveLength(0);
  });
});

describe("sidebar Favorites and Recent collections", () => {
  it("hides both sections when empty and preserves the existing pages section", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({ pages: [node({ id: "r1", title: rich("Root One") })] }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [] }),
      },
    });
    renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Recent" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Pages", level: 2 })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(1);
    expect(stub.eventSources).toHaveLength(1);
  });

  it("renders favorites with the current tree title and icon once the tree is ready", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({
            pages: [
              node({
                id: "r1",
                title: rich("Root One"),
                icon: { type: "emoji", emoji: "📄" },
              }),
            ],
          }),
        "GET /api/pages/favorites": () =>
          stubJsonResponse({
            pages: [
              summary({
                id: "r1",
                title: rich("Old Favorite Title"),
                icon: { type: "emoji", emoji: "⭐" },
              }),
            ],
          }),
      },
    });
    renderApp(["/"]);
    await waitFor(() => {
      const region = screen.getByRole("region", { name: "Favorites" });
      expect(within(region).getByRole("link", { name: "Root One" })).toBeDefined();
    });
    const favorites = screen.getByRole("region", { name: "Favorites" });
    const link = within(favorites).getByRole("link", { name: "Root One" });
    expect(link.getAttribute("href")).toBe("/p/r1");
    const icon = within(favorites).getByText("📄");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(within(favorites).queryByText("Old Favorite Title")).toBeNull();
    expect(within(favorites).queryByText("⭐")).toBeNull();
    expect(treeCalls(stub)).toHaveLength(1);
    expect(stub.eventSources).toHaveLength(1);
  });

  it("shows server favorites while the tree loads or fails, then hides absent pages", async () => {
    const pendingTree = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => pendingTree.promise,
        "GET /api/pages/favorites": () =>
          stubJsonResponse({
            pages: [summary({ id: "ghost", title: rich("Ghost Favorite") })],
          }),
      },
    });
    const view = renderApp(["/"]);
    const loadingFavorites = await screen.findByRole("region", { name: "Favorites" });
    expect(within(loadingFavorites).getByRole("link", { name: "Ghost Favorite" })).toBeDefined();
    await act(async () => {
      pendingTree.resolve(
        stubJsonResponse({ pages: [node({ id: "r1", title: rich("Root One") })] }),
      );
      await pendingTree.promise;
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull());
    expect(treeCalls(stub)).toHaveLength(1);
    expect(stub.eventSources).toHaveLength(1);
    view.unmount();

    const errorStub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => standardError(500, "internal_error", "Server failed."),
        "GET /api/pages/favorites": () =>
          stubJsonResponse({
            pages: [summary({ id: "ghost", title: rich("Ghost Favorite") })],
          }),
      },
    });
    renderApp(["/"]);
    const errorFavorites = await screen.findByRole("region", { name: "Favorites" });
    expect(within(errorFavorites).getByRole("link", { name: "Ghost Favorite" })).toBeDefined();
    expect(treeCalls(errorStub)).toHaveLength(1);
    expect(errorStub.eventSources).toHaveLength(1);
  });

  it("refetches favorites on oo:favorites-changed without extra tree or event subscriptions", async () => {
    let favoritePages: PageSummary[] = [];
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({ pages: [node({ id: "r1", title: rich("Root One") })] }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: favoritePages }),
      },
    });
    renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    await waitFor(() => expect(favoritesCalls(stub)).toHaveLength(1));
    expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull();

    favoritePages = [summary({ id: "r1", title: rich("Root One") })];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(FAVORITES_CHANGED_EVENT));
    });
    const favorites = await screen.findByRole("region", { name: "Favorites" });
    expect(within(favorites).getByRole("link", { name: "Root One" }).getAttribute("href")).toBe(
      "/p/r1",
    );
    expect(favoritesCalls(stub)).toHaveLength(2);
    expect(treeCalls(stub)).toHaveLength(1);
    expect(stub.eventSources).toHaveLength(1);
  });

  it("updates Favorites on page.trashed and page.deleted SSE without extra tree fetches", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({
            pages: [
              node({ id: "r1", title: rich("Root One") }),
              node({ id: "r2", title: rich("Root Two") }),
            ],
          }),
        "GET /api/pages/favorites": () =>
          stubJsonResponse({
            pages: [summary({ id: "r1" }), summary({ id: "r2" })],
          }),
      },
    });
    renderApp(["/"]);
    const favorites = await screen.findByRole("region", { name: "Favorites" });
    await waitFor(() =>
      expect(within(favorites).getByRole("link", { name: "Root Two" })).toBeDefined(),
    );
    expect(within(favorites).getByRole("link", { name: "Root One" })).toBeDefined();
    const source = stub.eventSources[0];
    expect(source).toBeInstanceOf(FakeEventSource);
    if (source === undefined) throw new Error("EventSource missing");

    const trashedPage = summary({
      id: "r1",
      title: rich("Root One"),
      inTrash: true,
      trashedAt: TRASHED_ISO,
    });
    act(() => {
      source.dispatch("page.trashed", JSON.stringify({ type: "page.trashed", page: trashedPage }));
    });
    await waitFor(() =>
      expect(within(favorites).queryByRole("link", { name: "Root One" })).toBeNull(),
    );
    expect(within(favorites).getByRole("link", { name: "Root Two" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(1);

    const deletedPage = summary({ id: "r2", title: rich("Root Two") });
    act(() => {
      source.dispatch("page.deleted", JSON.stringify({ type: "page.deleted", page: deletedPage }));
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull());
    expect(treeCalls(stub)).toHaveLength(1);
    expect(stub.eventSources).toHaveLength(1);
  });

  it("shows resolved recent pages from storage with titles, icons and the display limit", async () => {
    const tree = [
      node({
        id: "r1",
        title: rich("Root One"),
        icon: { type: "emoji", emoji: "📄" },
        children: [
          node({
            id: "c1",
            parentType: "page",
            parentId: "r1",
            position: "a0",
            title: rich("Child One"),
            icon: { type: "emoji", emoji: "⭐" },
          }),
          node({
            id: "c2",
            parentType: "page",
            parentId: "r1",
            position: "a1",
            title: rich("Child Two"),
            icon: "📄" as unknown as PageSummary["icon"],
          }),
          node({
            id: "c3",
            parentType: "page",
            parentId: "r1",
            position: "a2",
            title: rich("Child Three"),
          }),
          node({
            id: "c4",
            parentType: "page",
            parentId: "r1",
            position: "a3",
            title: rich("Child Four"),
          }),
          node({
            id: "c5",
            parentType: "page",
            parentId: "r1",
            position: "a4",
            title: rich("Child Five"),
          }),
          node({
            id: "c6",
            parentType: "page",
            parentId: "r1",
            position: "a5",
            title: rich("Child Six"),
          }),
        ],
      }),
    ];
    localStorage.setItem(
      RECENT_PAGES_STORAGE_KEY,
      JSON.stringify(["c1", "missing", "c2", "c3", "c4", "c5", "c6", "c1", "bad\u0000id", 42, ""]),
    );
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => stubJsonResponse({ pages: tree }),
      },
    });
    renderApp(["/"]);
    const recent = await screen.findByRole("region", { name: "Recent" });
    expect(within(recent).getByRole("heading", { name: "Recent" })).toBeDefined();
    expect(within(recent).getByRole("link", { name: "Child One" }).getAttribute("href")).toBe(
      "/p/c1",
    );
    expect(within(recent).getByRole("link", { name: "Child Two" }).getAttribute("href")).toBe(
      "/p/c2",
    );
    expect(within(recent).getByRole("link", { name: "Child Five" })).toBeDefined();
    expect(within(recent).queryByRole("link", { name: "Child Six" })).toBeNull();
    expect(within(recent).queryByText("Child Six")).toBeNull();
    const icon = within(recent).getByText("⭐");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(within(recent).queryByText("📄")).toBeNull();
    expect(within(recent).queryByText("[object Object]")).toBeNull();
    expect(treeCalls(stub)).toHaveLength(1);
    expect(stub.eventSources).toHaveLength(1);
  });

  it("hides Recent for empty or garbage storage", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({ pages: [node({ id: "r1", title: rich("Root One") })] }),
      },
    });
    localStorage.setItem(RECENT_PAGES_STORAGE_KEY, "{not json");
    renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    expect(screen.queryByRole("region", { name: "Recent" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull();
    expect(treeCalls(stub)).toHaveLength(1);
  });

  it("refreshes Recent on oo:recent-changed and matching storage events", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({
            pages: [
              node({ id: "r1", title: rich("Root One") }),
              node({ id: "r2", title: rich("Root Two") }),
            ],
          }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [] }),
      },
    });
    renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    expect(screen.queryByRole("region", { name: "Recent" })).toBeNull();

    localStorage.setItem(RECENT_PAGES_STORAGE_KEY, JSON.stringify(["r1"]));
    await act(async () => {
      window.dispatchEvent(new CustomEvent(RECENT_PAGES_CHANGED_EVENT));
    });
    let recent = await screen.findByRole("region", { name: "Recent" });
    expect(within(recent).getByRole("link", { name: "Root One" })).toBeDefined();

    localStorage.setItem(RECENT_PAGES_STORAGE_KEY, JSON.stringify(["r2"]));
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "oo.sidebar" }));
    });
    expect(within(recent).getByRole("link", { name: "Root One" })).toBeDefined();

    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: RECENT_PAGES_STORAGE_KEY }));
    });
    await waitFor(() =>
      expect(within(recent).getByRole("link", { name: "Root Two" })).toBeDefined(),
    );
    expect(within(recent).queryByRole("link", { name: "Root One" })).toBeNull();

    localStorage.setItem(RECENT_PAGES_STORAGE_KEY, JSON.stringify(["r1"]));
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    recent = await screen.findByRole("region", { name: "Recent" });
    await waitFor(() =>
      expect(within(recent).getByRole("link", { name: "Root One" })).toBeDefined(),
    );
    expect(treeCalls(stub)).toHaveLength(1);
    expect(favoritesCalls(stub)).toHaveLength(1);
    expect(stub.eventSources).toHaveLength(1);
  });

  it("surfaces a newly visited page in Recent without extra tree fetch or EventSource", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: summary({ id: "p1" }) }),
        "GET /api/pages/tree": () =>
          stubJsonResponse({ pages: [node({ id: "p1", title: rich("Visited Page") })] }),
        "GET /api/pages/favorites": () => stubJsonResponse({ pages: [] }),
      },
    });
    renderApp(["/p/p1"]);
    const recent = await screen.findByRole("region", { name: "Recent" });
    expect(within(recent).getByRole("link", { name: "Visited Page" }).getAttribute("href")).toBe(
      "/p/p1",
    );
    expect(JSON.parse(localStorage.getItem(RECENT_PAGES_STORAGE_KEY) ?? "null")).toContain("p1");
    // Sidebar tree plus the breadcrumb tree fetch; no extra tree loads.
    expect(treeCalls(stub)).toHaveLength(2);
    // The sidebar tree controller and the existing page shell each keep one
    // EventSource; SidebarCollections adds none.
    expect(stub.eventSources).toHaveLength(2);
    expect(localStorage.getItem(RECENT_PAGES_STORAGE_KEY)).not.toContain("token");
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");
  });
});
