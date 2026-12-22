// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import {
  createPage,
  fetchPageTree,
  getPage,
  movePage,
  PageApiError,
  type PageSummary,
  type PageTreeNode,
  pageTitleText,
  parsePageEvent,
  updatePage,
} from "../src/api/pages.js";
import {
  applyPageSummary,
  compareSiblings,
  computeDropMode,
  findPageNode,
  isDescendant,
  removePageSubtree,
  resolveDropRequest,
  sortSiblings,
} from "../src/tree/treeModel.js";
import {
  DARK_QUERY,
  FakeEventSource,
  MOBILE_QUERY,
  type StubAppFetch,
  type StubHandler,
  stubAppFetch,
  stubJsonResponse,
  stubMatchMedia,
  TEST_OWNER_SESSION,
} from "./support.js";

vi.mock("../src/pages/PrototypeEditorPage.js", () => ({
  default: () => <p>Prototype editor</p>,
}));
vi.mock("../src/pages/PrototypePage.js", () => ({
  default: () => <p>Prototype page</p>,
}));

vi.mock("../src/live/ProductionEditor.js", () => ({
  ProductionEditor: ({
    pageId,
    user,
  }: {
    pageId: string;
    user: { name: string; color: string };
  }) => (
    <p
      data-testid="production-editor"
      data-page-id={pageId}
      data-user-name={user.name}
      data-user-color={user.color}
    >
      Editor for {pageId}
    </p>
  ),
  editorUserFromAuth: (user: { name?: string | null; email?: string; id?: string } | null) => ({
    name: user?.name?.trim() || user?.email?.trim() || "User",
    color: "#3e6b8c",
  }),
}));

const ISO = "2026-12-23T00:00:00.000Z";

function rich(text: string): PageSummary["title"] {
  return text.length === 0 ? [] : [{ type: "text", text: { content: text, link: null } }];
}

function summary(overrides: Partial<PageSummary> = {}): PageSummary {
  return {
    id: "page-1",
    workspaceId: "workspace-test",
    parentType: "workspace",
    parentId: null,
    position: "a0",
    title: rich("Page One"),
    icon: null,
    cover: null,
    properties: {},
    inTrash: false,
    trashedAt: null,
    createdBy: "user-owner",
    lastEditedBy: "user-owner",
    createdAt: ISO,
    lastEditedAt: ISO,
    ...overrides,
  };
}

function node(overrides: Partial<PageTreeNode> = {}): PageTreeNode {
  const { children, ...rest } = overrides;
  return { ...summary(rest), children: children ?? [] };
}

function renderApp(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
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

function treeCalls(stub: StubAppFetch) {
  return stub.calls.filter((call) => call.path === "/api/pages/tree");
}

function moveCalls(stub: StubAppFetch) {
  return stub.calls.filter((call) => call.method === "POST" && call.path.endsWith("/move"));
}

function item(container: HTMLElement, id: string): HTMLElement {
  const element = container.querySelector(`[data-page-id="${id}"]`);
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Item ${id} was not rendered.`);
  }
  return element;
}

function row(container: HTMLElement, id: string): HTMLElement {
  const element = container.querySelector(`[data-page-id="${id}"] > [data-page-row]`);
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Row ${id} was not rendered.`);
  }
  return element;
}

function pagesRegion(): HTMLElement {
  return screen.getByRole("region", { name: "Pages" });
}

function rootDropZone(container: HTMLElement): HTMLElement {
  const element = container.querySelector("[data-drop-root]");
  if (!(element instanceof HTMLElement)) {
    throw new Error("Root drop zone was not rendered.");
  }
  return element;
}

function mockRect(element: HTMLElement, top = 100, height = 40): void {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: top,
    top,
    left: 0,
    right: 200,
    bottom: top + height,
    width: 200,
    height,
    toJSON: () => ({}),
  } as DOMRect);
}

function mockRowRect(element: HTMLElement, top = 100, height = 40): void {
  mockRect(element, top, height);
}

interface FakeDataTransfer {
  effectAllowed: string;
  dropEffect: string;
  setData(type: string, value: string): void;
  getData(type: string): string;
}

function fakeDataTransfer(): FakeDataTransfer {
  const store = new Map<string, string>();
  return {
    effectAllowed: "none",
    dropEffect: "none",
    setData: (type, value) => {
      store.set(type, value);
    },
    getData: (type) => store.get(type) ?? "",
  };
}

// happy-dom's DragEvent does not carry clientY, so pointer-positioned drag
// events use a MouseEvent with the drag event name.
function fireDragOverAt(element: HTMLElement, clientY: number): boolean {
  const event = new MouseEvent("dragover", { bubbles: true, cancelable: true, clientY });
  return fireEvent(element, event);
}

function fireDropAt(element: HTMLElement, clientY: number): boolean {
  const event = new MouseEvent("drop", { bubbles: true, cancelable: true, clientY });
  return fireEvent(element, event);
}

function standardError(status: number, code: string, message: string): Response {
  return stubJsonResponse({ object: "error", status, code, message, request_id: "test" }, status);
}

beforeEach(() => {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("page title and event helpers", () => {
  it("concatenates rich title text and ignores malformed entries", () => {
    expect(
      pageTitleText([
        { type: "text", text: { content: "Hello ", link: null } },
        { type: "text", text: { content: "world", link: null } },
      ]),
    ).toBe("Hello world");
    expect(pageTitleText([])).toBe("");
    expect(pageTitleText(null)).toBe("");
    expect(pageTitleText("plain")).toBe("");
    expect(
      pageTitleText([
        { type: "mention", text: { content: "ignored", link: null } },
        { type: "text", text: { content: 42, link: null } },
        null,
        { type: "text", text: { content: "kept", link: null } },
      ]),
    ).toBe("kept");
  });

  it("parses valid SSE envelopes and rejects malformed ones", () => {
    const page = summary({ id: "p1" });
    for (const type of ["page.created", "page.updated", "page.moved"] as const) {
      const parsed = parsePageEvent(type, JSON.stringify({ type, page }));
      expect(parsed).not.toBeNull();
      expect(parsed?.type).toBe(type);
      expect(parsed?.page.id).toBe("p1");
    }
    expect(parsePageEvent("page.deleted", JSON.stringify({ type: "page.created", page }))).toBe(
      null,
    );
    expect(parsePageEvent("page.created", "{not json")).toBeNull();
    expect(parsePageEvent("page.created", JSON.stringify({ type: "page.updated", page }))).toBe(
      null,
    );
    expect(
      parsePageEvent("page.created", JSON.stringify({ type: "page.created", page: { id: "p1" } })),
    ).toBeNull();
    expect(parsePageEvent("page.created", 123)).toBeNull();
  });

  it("parses trash lifecycle SSE events and removes page subtrees immutably", () => {
    const page = summary({ id: "p1", inTrash: true, trashedAt: ISO });
    for (const type of ["page.trashed", "page.restored", "page.deleted"] as const) {
      const parsed = parsePageEvent(type, JSON.stringify({ type, page }));
      expect(parsed?.type).toBe(type);
      expect(parsePageEvent(type, JSON.stringify({ type: "page.created", page }))).toBeNull();
      expect(parsePageEvent(type, "{not json")).toBeNull();
    }
    const pages: PageTreeNode[] = [
      node({ id: "r1", position: "a0" }),
      node({
        id: "r2",
        position: "a1",
        children: [node({ id: "c1", parentType: "page", parentId: "r2" })],
      }),
      node({ id: "r3", position: "a2" }),
    ];
    const snapshot = JSON.stringify(pages);
    const removed = removePageSubtree(pages, "r2");
    expect(removed.map((item) => item.id)).toEqual(["r1", "r3"]);
    expect(findPageNode(removed, "c1")).toBeNull();
    expect(JSON.stringify(pages)).toBe(snapshot);
    const missing = removePageSubtree(pages, "missing");
    expect(missing.map((item) => item.id)).toEqual(["r1", "r2", "r3"]);
    expect(missing).not.toBe(pages);
  });
});

describe("pages API client", () => {
  it("sends same-origin JSON requests with validated bodies and parses nested trees", async () => {
    const child = node({
      id: "child-1",
      parentType: "page",
      parentId: "root-1",
      position: "a0",
      title: rich("Child"),
    });
    const root = node({ id: "root-1", position: "a0", children: [child] });
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => stubJsonResponse({ pages: [root] }),
        "GET /api/pages/root%2F1": () => stubJsonResponse({ page: root }),
        "POST /api/pages": () => stubJsonResponse({ page: root }, 201),
        "PATCH /api/pages/root%2F1": () => stubJsonResponse({ page: root }),
        "POST /api/pages/root%2F1/move": () => stubJsonResponse({ page: root }),
      },
    });

    const tree = await fetchPageTree();
    expect(tree[0]?.id).toBe("root-1");
    expect(tree[0]?.children[0]?.id).toBe("child-1");
    expect(tree[0]?.createdAt).toBe(ISO);

    const page = await getPage("root/1");
    expect(page.id).toBe("root-1");

    await createPage();
    await createPage({ parentType: "workspace", title: "" });
    await createPage({ parentId: null });
    await updatePage("root/1", { title: "New", icon: null, cover: null });
    await updatePage("root/1", { properties: { a: 1 } });
    await movePage("root/1", { parentType: "workspace", parentId: null });
    await movePage("root/1", { parentType: "page", parentId: "p2", beforeId: "c1" });

    expect(stub.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /api/pages/tree",
      "GET /api/pages/root%2F1",
      "POST /api/pages",
      "POST /api/pages",
      "POST /api/pages",
      "PATCH /api/pages/root%2F1",
      "PATCH /api/pages/root%2F1",
      "POST /api/pages/root%2F1/move",
      "POST /api/pages/root%2F1/move",
    ]);
    for (const call of stub.calls) {
      expect(call.credentials).toBe("same-origin");
      expect(call.headers.authorization).toBeUndefined();
      expect(call.headers.accept).toBe("application/json");
      if (call.method !== "GET") {
        expect(call.headers["content-type"]).toBe("application/json");
      }
    }
    const writes = stub.calls.filter((call) => call.method !== "GET");
    expect(writes[0]?.body).toEqual({});
    expect(writes[1]?.body).toEqual({ parentType: "workspace", title: "" });
    expect(writes[2]?.body).toEqual({ parentId: null });
    expect(writes[3]?.body).toEqual({ title: "New", icon: null, cover: null });
    expect(writes[4]?.body).toEqual({ properties: { a: 1 } });
    expect(writes[5]?.body).toEqual({ parentType: "workspace", parentId: null });
    expect(writes[6]?.body).toEqual({ parentType: "page", parentId: "p2", beforeId: "c1" });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");
  });

  it("maps standard error bodies, fallbacks, network failures and malformed responses safely", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    await expect(fetchPageTree()).rejects.toMatchObject({
      kind: "http",
      status: 403,
      code: "restricted_resource",
      message: "You do not have permission.",
      requestId: "test",
    });

    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => new Response("<html>oops</html>", { status: 500 }),
      },
    });
    await expect(fetchPageTree()).rejects.toMatchObject({
      kind: "http",
      status: 500,
      code: "http_error",
      message: "The request failed with status 500.",
    });

    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          throw new TypeError("raw network secret");
        },
      },
    });
    await expect(fetchPageTree()).rejects.toMatchObject({
      kind: "network",
      status: null,
      message: "Could not reach the server. Check your connection and try again.",
    });
    try {
      await fetchPageTree();
    } catch (error) {
      expect(error).toBeInstanceOf(PageApiError);
      expect((error as Error).message).not.toContain("raw network secret");
    }

    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({ pages: [{ ...summary(), title: "not-an-array" }] }),
        "GET /api/pages/p1": () => stubJsonResponse({ page: { ...summary(), createdAt: "x" } }),
      },
    });
    await expect(fetchPageTree()).rejects.toMatchObject({
      kind: "invalid-response",
      message: "The server returned an unexpected response.",
    });
    await expect(getPage("p1")).rejects.toMatchObject({ kind: "invalid-response" });
  });
});

describe("tree model helpers", () => {
  const tree: PageTreeNode[] = [
    node({ id: "r1", position: "a0", title: rich("Root One") }),
    node({
      id: "r2",
      position: "a1",
      title: rich("Root Two"),
      children: [
        node({
          id: "c1",
          parentType: "page",
          parentId: "r2",
          position: "a0",
          title: rich("Child One"),
          children: [
            node({
              id: "g1",
              parentType: "page",
              parentId: "c1",
              position: "a0",
              title: rich("Grandchild"),
            }),
          ],
        }),
      ],
    }),
    node({ id: "r3", position: "a2", title: rich("Root Three") }),
  ];

  it("orders siblings deterministically by position then id", () => {
    const a = { id: "b", position: "a1" };
    const b = { id: "a", position: "a1" };
    const c = { id: "c", position: "a0" };
    expect(compareSiblings(c, a)).toBe(-1);
    expect(compareSiblings(a, b)).toBe(1);
    expect(sortSiblings([a, c, b]).map((item) => item.id)).toEqual(["c", "a", "b"]);
  });

  it("finds nodes with parent context and detects descendants cycle-safely", () => {
    const found = findPageNode(tree, "c1");
    expect(found?.parentType).toBe("page");
    expect(found?.parentId).toBe("r2");
    expect(found?.siblings.map((item) => item.id)).toEqual(["c1"]);
    expect(findPageNode(tree, "r2")?.parentType).toBe("workspace");
    expect(findPageNode(tree, "r2")?.parentId).toBeNull();
    expect(findPageNode(tree, "missing")).toBeNull();

    expect(isDescendant(tree, "r2", "g1")).toBe(true);
    expect(isDescendant(tree, "r2", "c1")).toBe(true);
    expect(isDescendant(tree, "r2", "r2")).toBe(false);
    expect(isDescendant(tree, "r1", "r2")).toBe(false);

    const cyclic = node({
      id: "loop",
      children: [],
    });
    (cyclic.children as PageTreeNode[]).push(cyclic);
    expect(isDescendant([cyclic], "loop", "missing")).toBe(false);
  });

  it("computes drop modes from row geometry with safe zero-height fallback", () => {
    const rect = { top: 100, height: 40 };
    expect(computeDropMode(100, rect)).toBe("before");
    expect(computeDropMode(105, rect)).toBe("before");
    expect(computeDropMode(115, rect)).toBe("inside");
    expect(computeDropMode(125, rect)).toBe("inside");
    expect(computeDropMode(135, rect)).toBe("after");
    expect(computeDropMode(140, rect)).toBe("after");
    expect(computeDropMode(110, { top: 100, height: 0 })).toBe("inside");
    expect(computeDropMode(Number.NaN, rect)).toBe("inside");
    expect(computeDropMode(110, { top: Number.NaN, height: 40 })).toBe("inside");
  });

  it("resolves before/after/inside/root moves and blocks cycles", () => {
    expect(resolveDropRequest(tree, "r3", { targetId: "r2", mode: "before" })).toEqual({
      ok: true,
      target: { parentType: "workspace", parentId: null, beforeId: "r2" },
    });
    expect(resolveDropRequest(tree, "r1", { targetId: "c1", mode: "after" })).toEqual({
      ok: true,
      target: { parentType: "page", parentId: "r2", afterId: "c1" },
    });
    expect(resolveDropRequest(tree, "r1", { targetId: "r2", mode: "inside" })).toEqual({
      ok: true,
      target: { parentType: "page", parentId: "r2" },
    });
    expect(resolveDropRequest(tree, "c1", { mode: "root" })).toEqual({
      ok: true,
      target: { parentType: "workspace", parentId: null },
    });
    expect(resolveDropRequest(tree, "r1", { mode: "root" })).toEqual({
      ok: false,
      reason: "noop",
    });
    expect(resolveDropRequest(tree, "c1", { targetId: "r2", mode: "before" })).toEqual({
      ok: true,
      target: { parentType: "workspace", parentId: null, beforeId: "r2" },
    });
    expect(resolveDropRequest(tree, "c1", { targetId: "r2", mode: "after" })).toEqual({
      ok: true,
      target: { parentType: "workspace", parentId: null, afterId: "r2" },
    });

    expect(resolveDropRequest(tree, "r1", { targetId: "r1", mode: "before" })).toEqual({
      ok: false,
      reason: "noop",
    });
    expect(resolveDropRequest(tree, "r1", { targetId: "r1", mode: "after" })).toEqual({
      ok: false,
      reason: "noop",
    });
    expect(resolveDropRequest(tree, "r1", { targetId: "r1", mode: "inside" })).toEqual({
      ok: false,
      reason: "self",
    });

    expect(resolveDropRequest(tree, "r2", { targetId: "c1", mode: "inside" })).toEqual({
      ok: false,
      reason: "descendant",
    });
    expect(resolveDropRequest(tree, "r2", { targetId: "c1", mode: "before" })).toEqual({
      ok: false,
      reason: "descendant",
    });
    expect(resolveDropRequest(tree, "r2", { targetId: "g1", mode: "after" })).toEqual({
      ok: false,
      reason: "descendant",
    });
    expect(resolveDropRequest(tree, "missing", { mode: "root" })).toEqual({
      ok: false,
      reason: "unknown",
    });
    expect(resolveDropRequest(tree, "r1", { targetId: "missing", mode: "inside" })).toEqual({
      ok: false,
      reason: "unknown",
    });
  });

  it("applies page summaries immutably, preserving children, trash and idempotence", () => {
    const inserted = applyPageSummary(
      tree,
      summary({ id: "r0", position: "a0", title: rich("Zero") }),
    );
    expect(inserted.applied).toBe(true);
    expect(inserted.pages.map((item) => item.id)).toEqual(["r0", "r1", "r2", "r3"]);

    const moved = applyPageSummary(
      tree,
      summary({ id: "c1", position: "a9", title: rich("Child One") }),
    );
    expect(moved.applied).toBe(true);
    expect(moved.pages.map((item) => item.id)).toEqual(["r1", "r2", "r3", "c1"]);
    expect(moved.pages[3]?.children.map((item) => item.id)).toEqual(["g1"]);
    expect(findPageNode(moved.pages, "r2")?.node.children).toEqual([]);

    const updated = applyPageSummary(
      tree,
      summary({ id: "r2", position: "a", title: rich("Renamed") }),
    );
    expect(updated.applied).toBe(true);
    expect(updated.pages[0]?.id).toBe("r2");
    expect(updated.pages[0]?.title[0]?.text.content).toBe("Renamed");
    expect(updated.pages[0]?.children[0]?.id).toBe("c1");

    const trashed = applyPageSummary(tree, summary({ id: "r2", inTrash: true }));
    expect(trashed.applied).toBe(true);
    expect(trashed.pages.map((item) => item.id)).toEqual(["r1", "r3"]);
    expect(findPageNode(trashed.pages, "c1")).toBeNull();

    const once = applyPageSummary(tree, summary({ id: "c1", position: "a9" }));
    const twice = applyPageSummary(once.pages, summary({ id: "c1", position: "a9" }));
    expect(twice.pages).toEqual(once.pages);

    const snapshot = JSON.stringify(tree);
    const missingParent = applyPageSummary(
      tree,
      summary({ id: "c1", parentType: "page", parentId: "missing" }),
    );
    expect(missingParent.applied).toBe(false);
    expect(missingParent.pages).toEqual(tree);
    const unsupported = applyPageSummary(tree, summary({ id: "r1", parentType: "block" }));
    expect(unsupported.applied).toBe(false);
    expect(unsupported.pages).toEqual(tree);
    const selfNest = applyPageSummary(
      tree,
      summary({ id: "r2", parentType: "page", parentId: "g1" }),
    );
    expect(selfNest.applied).toBe(false);
    expect(selfNest.pages).toEqual(tree);
    expect(JSON.stringify(tree)).toBe(snapshot);
  });
});

describe("sidebar page tree UI", () => {
  it("loads the tree once and shows the empty state", async () => {
    const stub = stubAppFetch();
    renderApp(["/"]);
    expect(await screen.findByText("No pages yet")).toBeDefined();
    const calls = treeCalls(stub);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.credentials).toBe("same-origin");
    expect(calls[0]?.headers.authorization).toBeUndefined();
  });

  it("shows a loading state before the tree resolves", async () => {
    const pending = deferred<Response>();
    stubAppFetch({ overrides: { "GET /api/pages/tree": () => pending.promise } });
    renderApp(["/"]);
    expect(await screen.findByRole("status")).toBeDefined();
    expect(screen.getByText("Loading pages…")).toBeDefined();
    await act(async () => {
      pending.resolve(stubJsonResponse({ pages: [node({ id: "p1", title: rich("Alpha") })] }));
    });
    expect(await screen.findByRole("link", { name: "Alpha" })).toBeDefined();
  });

  it("shows a safe alert and retries after a network failure", async () => {
    let failing = true;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          if (failing) throw new TypeError("raw socket detail");
          return stubJsonResponse({ pages: [node({ id: "p1", title: rich("Recovered") })] });
        },
      },
    });
    renderApp(["/"]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not reach the server.");
    expect(alert.textContent).not.toContain("raw socket");
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: "Recovered" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(2);
  });

  it("renders safe server errors for 500/401/403 and a non-JSON fallback", async () => {
    const cases = [
      { status: 500, code: "internal_server_error", message: "Something went wrong." },
      { status: 401, code: "unauthorized", message: "Authentication required." },
      {
        status: 403,
        code: "restricted_resource",
        message: "You do not have permission to perform this action.",
      },
    ];
    for (const item of cases) {
      stubAppFetch({
        overrides: {
          "GET /api/pages/tree": () => standardError(item.status, item.code, item.message),
        },
      });
      const view = renderApp(["/"]);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(item.message);
      view.unmount();
    }

    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => new Response("boom", { status: 502 }),
      },
    });
    renderApp(["/"]);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The request failed with status 502.",
    );
  });

  it("renders nested links, Untitled fallback, icons and active route styling", async () => {
    const pages = [
      node({
        id: "r1",
        position: "a0",
        title: rich("Root One"),
        icon: { type: "emoji", emoji: "📄" },
      }),
      node({
        id: "r2",
        position: "a1",
        title: [],
        icon: { bad: true },
        children: [
          node({
            id: "c1",
            parentType: "page",
            parentId: "r2",
            position: "a0",
            title: rich("Child One"),
          }),
        ],
      }),
    ];
    stubAppFetch({ overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages }) } });
    renderApp(["/p/c1"]);
    const tree = within(pagesRegion());
    const rootOne = await tree.findByRole("link", { name: "Root One" });
    expect(rootOne.getAttribute("href")).toBe("/p/r1");
    const untitled = tree.getByRole("link", { name: "Untitled" });
    expect(untitled.getAttribute("href")).toBe("/p/r2");
    const child = tree.getByRole("link", { name: "Child One" });
    expect(child.getAttribute("href")).toBe("/p/c1");
    expect(child.getAttribute("aria-current")).toBe("page");
    expect(rootOne.getAttribute("aria-current")).toBeNull();
    const icon = tree.getByText("📄");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(rootOne.contains(icon)).toBe(false);
    expect(screen.queryByText("[object Object]")).toBeNull();
    expect(screen.queryByText("bad")).toBeNull();
  });

  it("ignores legacy string icons while keeping accessible link names", async () => {
    const pages = [
      node({
        id: "r1",
        position: "a0",
        title: rich("Root One"),
        icon: "📄" as unknown as PageTreeNode["icon"],
      }),
    ];
    stubAppFetch({ overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages }) } });
    renderApp(["/"]);
    const link = await screen.findByRole("link", { name: "Root One" });
    expect(link.getAttribute("href")).toBe("/p/r1");
    expect(screen.queryByText("📄")).toBeNull();
  });

  it("expands and collapses nodes with children and leaves leaves without a toggle", async () => {
    const pages = [
      node({ id: "r1", position: "a0", title: rich("Root One") }),
      node({
        id: "r2",
        position: "a1",
        title: rich("Root Two"),
        children: [
          node({
            id: "c1",
            parentType: "page",
            parentId: "r2",
            position: "a0",
            title: rich("Child One"),
          }),
        ],
      }),
    ];
    stubAppFetch({ overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages }) } });
    renderApp(["/"]);
    expect(await screen.findByRole("link", { name: "Child One" })).toBeDefined();
    expect(screen.queryByRole("button", { name: /Expand Root One|Collapse Root One/ })).toBeNull();
    const toggle = screen.getByRole("button", { name: "Collapse Root Two" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(
      screen.getByRole("button", { name: "Expand Root Two" }).getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.queryByRole("link", { name: "Child One" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand Root Two" }));
    expect(await screen.findByRole("link", { name: "Child One" })).toBeDefined();
  });

  it("creates a root page, applies it, navigates and shows a safe failure alert", async () => {
    const stub = stubAppFetch({
      overrides: {
        "POST /api/pages": () =>
          stubJsonResponse({ page: summary({ id: "new-1", position: "a9", title: [] }) }, 201),
      },
    });
    const view = renderApp(["/"]);
    await screen.findByText("No pages yet");
    fireEvent.click(screen.getByRole("button", { name: "New page" }));
    const titleField = await screen.findByRole("textbox", { name: "Page title" });
    expect((titleField as HTMLInputElement).value).toBe("");
    const createCall = stub.calls.find((call) => call.path === "/api/pages");
    expect(createCall?.method).toBe("POST");
    expect(createCall?.body).toEqual({ parentType: "workspace", title: "" });
    expect(createCall?.credentials).toBe("same-origin");
    expect(createCall?.headers["content-type"]).toBe("application/json");
    expect(createCall?.headers.authorization).toBeUndefined();
    expect(await within(pagesRegion()).findByRole("link", { name: "Untitled" })).toBeDefined();
    // One initial sidebar tree load plus the page shell's breadcrumb tree load.
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(2));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem("oo.recent") ?? "null")).toContain("new-1"),
    );
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");
    view.unmount();

    const failed = stubAppFetch({
      overrides: {
        "POST /api/pages": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    fireEvent.click(screen.getByRole("button", { name: "New page" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You do not have permission.");
    expect(screen.getByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(treeCalls(failed)).toHaveLength(1);
  });

  it("adds a subpage, expands the parent and navigates", async () => {
    const pages = [
      node({
        id: "r1",
        position: "a0",
        title: rich("Root One"),
        children: [
          node({
            id: "c1",
            parentType: "page",
            parentId: "r1",
            position: "a0",
            title: rich("Existing Child"),
          }),
        ],
      }),
    ];
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => stubJsonResponse({ pages }),
        "POST /api/pages": () =>
          stubJsonResponse(
            {
              page: summary({
                id: "new-child",
                parentType: "page",
                parentId: "r1",
                position: "a9",
                title: [],
              }),
            },
            201,
          ),
      },
    });
    renderApp(["/"]);
    await screen.findByRole("link", { name: "Existing Child" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse Root One" }));
    expect(screen.queryByRole("link", { name: "Existing Child" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add subpage to Root One" }));
    const titleField = await screen.findByRole("textbox", { name: "Page title" });
    expect((titleField as HTMLInputElement).value).toBe("");
    const createCall = stub.calls.find((call) => call.path === "/api/pages");
    expect(createCall?.body).toEqual({ parentType: "page", parentId: "r1", title: "" });
    const tree = within(pagesRegion());
    expect(await tree.findByRole("link", { name: "Existing Child" })).toBeDefined();
    expect(await tree.findByRole("link", { name: "Untitled" })).toBeDefined();
    expect(
      screen.getByRole("button", { name: "Collapse Root One" }).getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("disables create controls while a mutation is pending", async () => {
    const pending = deferred<Response>();
    stubAppFetch({
      overrides: {
        "POST /api/pages": () => pending.promise,
      },
    });
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    const button = screen.getByRole("button", { name: "New page" }) as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));
    await act(async () => {
      pending.resolve(stubJsonResponse({ page: summary({ id: "pending-1", title: [] }) }, 201));
    });
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "New page" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
  });

  it("keeps valid root drop-zone semantics and accessible controls", async () => {
    const pages = [
      node({
        id: "r1",
        position: "a0",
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
    stubAppFetch({ overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages }) } });
    const { container } = renderApp(["/"]);
    expect(await screen.findByRole("link", { name: "Root One" })).toBeDefined();
    const zone = rootDropZone(container);
    expect(zone.hasAttribute("data-drop-root")).toBe(true);
    expect(zone.getAttribute("role")).toBeNull();
    expect(zone.getAttribute("aria-label")).toBeNull();
    expect(screen.queryByRole("tree")).toBeNull();
    expect(screen.queryByRole("treeitem")).toBeNull();
    expect(screen.getByRole("heading", { name: "Pages", level: 2 })).toBeDefined();
    expect(screen.getByRole("button", { name: "New page" })).toBeDefined();
    expect(
      screen.getByRole("button", { name: "Collapse Root One" }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.getByRole("link", { name: "Root One" }).getAttribute("href")).toBe("/p/r1");
  });
});

describe("creating pages during the initial load", () => {
  it("coalesces a full reload after a successful create during a deferred initial GET", async () => {
    const firstTree = deferred<Response>();
    const secondTree = deferred<Response>();
    let treeRequest = 0;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          treeRequest += 1;
          return treeRequest === 1 ? firstTree.promise : secondTree.promise;
        },
        "POST /api/pages": () =>
          stubJsonResponse({ page: summary({ id: "new-1", position: "a0", title: [] }) }, 201),
      },
    });
    renderApp(["/"]);
    expect(await screen.findByText("Loading pages…")).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "New page" }));
    await screen.findByRole("textbox", { name: "Page title" });
    // Initial load, the coalesced sidebar reload and the breadcrumb tree load.
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(3));
    expect(screen.getByText("Loading pages…")).toBeDefined();
    expect(screen.queryByText("No pages yet")).toBeNull();
    expect(screen.queryByRole("link", { name: "Untitled" })).toBeNull();

    await act(async () => {
      firstTree.resolve(
        stubJsonResponse({ pages: [node({ id: "stale", title: rich("Stale Root") })] }),
      );
    });
    expect(screen.queryByRole("link", { name: "Stale Root" })).toBeNull();

    await act(async () => {
      secondTree.resolve(
        stubJsonResponse({
          pages: [
            node({ id: "r1", position: "a0", title: rich("Root One") }),
            node({ id: "new-1", position: "a1", title: [] }),
          ],
        }),
      );
    });
    const tree = within(pagesRegion());
    expect(await tree.findByRole("link", { name: "Untitled" })).toBeDefined();
    expect(tree.getByRole("link", { name: "Root One" })).toBeDefined();
    expect(screen.queryByText("Loading pages…")).toBeNull();
    expect(screen.queryByRole("link", { name: "Stale Root" })).toBeNull();
  });

  it("coalesces a full reload after a 403 create failure during a deferred initial GET", async () => {
    const firstTree = deferred<Response>();
    const secondTree = deferred<Response>();
    let treeRequest = 0;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          treeRequest += 1;
          return treeRequest === 1 ? firstTree.promise : secondTree.promise;
        },
        "POST /api/pages": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    renderApp(["/"]);
    expect(await screen.findByText("Loading pages…")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "New page" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You do not have permission.");
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(2));
    expect(screen.getByText("Loading pages…")).toBeDefined();
    expect(screen.queryByText("No pages yet")).toBeNull();

    await act(async () => {
      firstTree.resolve(
        stubJsonResponse({ pages: [node({ id: "stale", title: rich("Stale Failure Root") })] }),
      );
    });
    expect(screen.queryByRole("link", { name: "Stale Failure Root" })).toBeNull();

    await act(async () => {
      secondTree.resolve(
        stubJsonResponse({
          pages: [node({ id: "r1", position: "a0", title: rich("Recovered Root") })],
        }),
      );
    });
    expect(await screen.findByRole("link", { name: "Recovered Root" })).toBeDefined();
    expect(screen.queryByText("Loading pages…")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("You do not have permission.");
  });
});

describe("auth gating", () => {
  it("does not fetch the tree, open SSE, or probe auth on prototype routes", async () => {
    const stub = stubAppFetch({ setupRequired: false, session: null });
    renderApp(["/prototype/editor"]);
    expect(await screen.findByText("Prototype editor")).toBeDefined();
    expect(screen.getByRole("banner")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Pages", level: 2 })).toBeDefined();
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(stub.calls.some((call) => call.path === "/api/auth/status")).toBe(false);
    expect(stub.calls.some((call) => call.path === "/api/auth/me")).toBe(false);
    expect(treeCalls(stub)).toHaveLength(0);
    expect(stub.eventSources).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "New page" })).toBeNull();
    expect(screen.queryByText("Loading pages…")).toBeNull();
  });

  it("waits for signed-in auth resolution before fetching the tree or opening SSE", async () => {
    const me = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/auth/me": () => me.promise,
        "GET /api/pages/tree": () =>
          stubJsonResponse({
            pages: [node({ id: "p1", position: "a0", title: rich("After Auth") })],
          }),
      },
    });
    renderApp(["/"]);
    await waitFor(() => expect(stub.calls.some((call) => call.path === "/api/auth/me")).toBe(true));
    expect(treeCalls(stub)).toHaveLength(0);
    expect(stub.eventSources).toHaveLength(0);
    expect(screen.queryByText("Loading pages…")).toBeNull();

    await act(async () => {
      me.resolve(stubJsonResponse(TEST_OWNER_SESSION));
    });
    expect(await screen.findByRole("link", { name: "After Auth" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(1);
    expect(stub.eventSources).toHaveLength(1);
  });
});

describe("SSE synchronization", () => {
  it("opens one EventSource without query tokens and ignores ready frames", async () => {
    const stub = stubAppFetch();
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    expect(stub.eventSources).toHaveLength(1);
    const source = stub.eventSources[0];
    expect(source).toBeInstanceOf(FakeEventSource);
    expect(source?.url).toBe("/api/events");
    expect(source?.url).not.toContain("token");
    await act(async () => {
      source?.dispatch("ready", "{}");
    });
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refreshes the tree for valid created/updated/moved events", async () => {
    let current: PageTreeNode[] = [];
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => stubJsonResponse({ pages: current }),
      },
    });
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    const source = stub.eventSources[0];
    if (source === undefined) throw new Error("EventSource missing");

    current = [node({ id: "p1", position: "a0", title: rich("Created") })];
    await act(async () => {
      source.dispatch(
        "page.created",
        JSON.stringify({
          type: "page.created",
          page: summary({ id: "p1", title: rich("Created") }),
        }),
      );
    });
    expect(await screen.findByRole("link", { name: "Created" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(2);

    current = [node({ id: "p1", position: "a0", title: rich("Renamed") })];
    await act(async () => {
      source.dispatch(
        "page.updated",
        JSON.stringify({
          type: "page.updated",
          page: summary({ id: "p1", title: rich("Renamed") }),
        }),
      );
    });
    expect(await screen.findByRole("link", { name: "Renamed" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(3);

    current = [node({ id: "p1", position: "a0", title: rich("Moved") })];
    await act(async () => {
      source.dispatch(
        "page.moved",
        JSON.stringify({ type: "page.moved", page: summary({ id: "p1", title: rich("Moved") }) }),
      );
    });
    expect(await screen.findByRole("link", { name: "Moved" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(4);
  });

  it("coalesces rapid events into one in-flight reload plus at most one queued reload", async () => {
    let requestCount = 0;
    const pending: { current: ReturnType<typeof deferred<Response>> | null } = { current: null };
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          requestCount += 1;
          if (requestCount === 1) return stubJsonResponse({ pages: [] });
          if (requestCount === 2) {
            pending.current = deferred<Response>();
            return pending.current.promise;
          }
          return stubJsonResponse({
            pages: [node({ id: "p1", position: "a0", title: rich("Coalesced") })],
          });
        },
      },
    });
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    const source = stub.eventSources[0];
    if (source === undefined) throw new Error("EventSource missing");
    const payload = JSON.stringify({
      type: "page.created",
      page: summary({ id: "p1", title: rich("Coalesced") }),
    });
    await act(async () => {
      source.dispatch("page.created", payload);
      source.dispatch("page.updated", payload);
      source.dispatch("page.moved", payload);
    });
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(2));
    await act(async () => {
      source.dispatch("page.created", payload);
    });
    expect(treeCalls(stub)).toHaveLength(2);
    const inFlight = pending.current;
    if (inFlight === null) throw new Error("Second request was not started");
    await act(async () => {
      inFlight.resolve(stubJsonResponse({ pages: [] }));
    });
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(3));
    expect(await screen.findByRole("link", { name: "Coalesced" })).toBeDefined();
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(3));
  });

  it("ignores malformed events without crashing or fetching", async () => {
    const stub = stubAppFetch();
    renderApp(["/"]);
    await screen.findByText("No pages yet");
    const source = stub.eventSources[0];
    if (source === undefined) throw new Error("EventSource missing");
    await act(async () => {
      source.dispatch("page.created", "{not json");
      source.dispatch("page.created", JSON.stringify({ type: "page.updated", page: summary() }));
      source.dispatch("page.created", JSON.stringify({ type: "page.created", page: {} }));
      source.dispatch("unknown", "{}");
    });
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the rendered tree and shows a safe alert when a background reload fails", async () => {
    let calls = 0;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          calls += 1;
          if (calls === 1) {
            return stubJsonResponse({
              pages: [node({ id: "r1", position: "a0", title: rich("Still Here") })],
            });
          }
          return standardError(500, "internal_server_error", "Safe server message.");
        },
      },
    });
    renderApp(["/"]);
    await screen.findByRole("link", { name: "Still Here" });
    const source = stub.eventSources[0];
    if (source === undefined) throw new Error("EventSource missing");
    await act(async () => {
      source.dispatch(
        "page.updated",
        JSON.stringify({ type: "page.updated", page: summary({ id: "r1" }) }),
      );
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Safe server message.");
    expect(screen.getByRole("link", { name: "Still Here" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(2);
  });

  it("still loads when EventSource is missing or throws", async () => {
    const first = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({
            pages: [node({ id: "r1", position: "a0", title: rich("No SSE") })],
          }),
      },
    });
    vi.stubGlobal("EventSource", undefined);
    const view = renderApp(["/"]);
    expect(await screen.findByRole("link", { name: "No SSE" })).toBeDefined();
    expect(first.eventSources).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
    view.unmount();

    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({
            pages: [node({ id: "r1", position: "a0", title: rich("Throwing SSE") })],
          }),
      },
    });
    class ThrowingEventSource {
      constructor() {
        throw new Error("SSE unavailable");
      }
    }
    vi.stubGlobal("EventSource", ThrowingEventSource);
    renderApp(["/"]);
    expect(await screen.findByRole("link", { name: "Throwing SSE" })).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closes the source, removes listeners and aborts in-flight loads on unmount", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          stubJsonResponse({
            pages: [node({ id: "r1", position: "a0", title: rich("Unmount Me") })],
          }),
      },
    });
    const view = renderApp(["/"]);
    await screen.findByRole("link", { name: "Unmount Me" });
    const source = stub.eventSources[0];
    if (source === undefined) throw new Error("EventSource missing");
    expect(source.closed).toBe(false);
    expect(source.listenerCount()).toBeGreaterThan(0);
    view.unmount();
    expect(source.closed).toBe(true);
    expect(source.listenerCount()).toBe(0);

    let captured: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": (call) => {
          captured = call.signal;
          return new Promise<Response>((_resolve, reject) => {
            call.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          });
        },
      },
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const loadingView = renderApp(["/"]);
      await waitFor(() => expect(captured).toBeDefined());
      expect(captured?.aborted).toBe(false);
      loadingView.unmount();
      expect(captured?.aborted).toBe(true);
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("drag and drop", () => {
  const pages = [
    node({ id: "r1", position: "a0", title: rich("Root One") }),
    node({
      id: "r2",
      position: "a1",
      title: rich("Root Two"),
      children: [
        node({
          id: "c1",
          parentType: "page",
          parentId: "r2",
          position: "a0",
          title: rich("Child One"),
          children: [
            node({
              id: "g1",
              parentType: "page",
              parentId: "c1",
              position: "a0",
              title: rich("Grandchild"),
            }),
          ],
        }),
      ],
    }),
    node({ id: "r3", position: "a2", title: rich("Root Three") }),
  ];

  function treeStub(overrides: Record<string, StubHandler> = {}) {
    return stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => stubJsonResponse({ pages }),
        ...overrides,
      },
    });
  }

  it("sets drag data and dragging state, and computes drop indicators", async () => {
    treeStub();
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    const dragged = row(container, "r1");
    const target = row(container, "r2");
    const descendant = row(container, "c1");
    const transfer = fakeDataTransfer();
    mockRowRect(target);
    mockRowRect(descendant);

    fireEvent.dragStart(dragged, { dataTransfer: transfer });
    expect(transfer.getData("text/plain")).toBe("r1");
    expect(dragged.className).toMatch(/dragging/i);

    expect(fireDragOverAt(target, 105)).toBe(false);
    expect(target.getAttribute("data-drop-mode")).toBe("before");
    fireDragOverAt(target, 140);
    expect(target.getAttribute("data-drop-mode")).toBe("after");
    fireDragOverAt(target, 120);
    expect(target.getAttribute("data-drop-mode")).toBe("inside");

    fireDragOverAt(dragged, 120);
    expect(dragged.getAttribute("data-drop-mode")).toBeNull();

    const descendantDrag = fakeDataTransfer();
    fireEvent.dragStart(target, { dataTransfer: descendantDrag });
    fireDragOverAt(descendant, 120);
    expect(descendant.getAttribute("data-drop-mode")).toBeNull();

    fireEvent.dragEnd(target);
    expect(target.className).not.toMatch(/dragging/i);
    expect(descendant.getAttribute("data-drop-mode")).toBeNull();
  });

  it("drops before and after a sibling with the expected move payload", async () => {
    const movedBefore = summary({
      id: "r3",
      position: "a05",
      title: rich("Root Three"),
    });
    const stub = treeStub({
      "POST /api/pages/r3/move": () => stubJsonResponse({ page: movedBefore }),
    });
    const first = renderApp(["/"]);
    const { container } = first;
    await screen.findByRole("link", { name: "Root Three" });
    const dragged = row(container, "r3");
    const target = row(container, "r2");
    mockRowRect(target);
    const transfer = fakeDataTransfer();

    fireEvent.dragStart(dragged, { dataTransfer: transfer });
    fireDragOverAt(target, 105);
    fireDropAt(target, 105);
    await waitFor(() => expect(moveCalls(stub)).toHaveLength(1));
    const call = moveCalls(stub)[0];
    expect(call?.path).toBe("/api/pages/r3/move");
    expect(call?.body).toEqual({ parentType: "workspace", parentId: null, beforeId: "r2" });
    expect(call?.credentials).toBe("same-origin");
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.headers.authorization).toBeUndefined();
    await waitFor(() => {
      const rootIds = [...container.querySelectorAll("[data-drop-root] > ul > li")].map((element) =>
        element.getAttribute("data-page-id"),
      );
      expect(rootIds).toEqual(["r1", "r3", "r2"]);
    });
    expect(row(container, "r3").getAttribute("data-drop-mode")).toBeNull();
    expect(row(container, "r3").className).not.toMatch(/dragging/i);
    first.unmount();

    const movedAfter = summary({ id: "r1", position: "a15", title: rich("Root One") });
    const secondStub = treeStub({
      "POST /api/pages/r1/move": () => stubJsonResponse({ page: movedAfter }),
    });
    const second = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    const secondDragged = row(second.container, "r1");
    const secondTarget = row(second.container, "r2");
    mockRowRect(secondTarget);
    const secondTransfer = fakeDataTransfer();
    fireEvent.dragStart(secondDragged, { dataTransfer: secondTransfer });
    fireDragOverAt(secondTarget, 140);
    fireDropAt(secondTarget, 140);
    await waitFor(() => expect(moveCalls(secondStub)).toHaveLength(1));
    expect(moveCalls(secondStub)[0]?.body).toEqual({
      parentType: "workspace",
      parentId: null,
      afterId: "r2",
    });
  });

  it("drops inside a collapsed target, expands it and preserves existing children", async () => {
    const stub = treeStub({
      "POST /api/pages/r3/move": () =>
        stubJsonResponse({
          page: summary({
            id: "r3",
            parentType: "page",
            parentId: "r2",
            position: "a",
            title: rich("Root Three"),
          }),
        }),
    });
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root Three" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse Root Two" }));
    expect(screen.queryByRole("link", { name: "Child One" })).toBeNull();
    const target = row(container, "r2");
    mockRowRect(target);
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(row(container, "r3"), { dataTransfer: transfer });
    fireDragOverAt(target, 120);
    expect(target.getAttribute("data-drop-mode")).toBe("inside");
    fireDropAt(target, 120);
    await waitFor(() => expect(moveCalls(stub)).toHaveLength(1));
    expect(moveCalls(stub)[0]?.body).toEqual({ parentType: "page", parentId: "r2" });
    expect(await screen.findByRole("link", { name: "Root Three" })).toBeDefined();
    const r2 = item(container, "r2");
    expect(r2.querySelector('[data-page-id="r3"]')).not.toBeNull();
    expect(r2.querySelector('[data-page-id="c1"]')).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Collapse Root Two" }).getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("drops on the root zone to outdent a nested page", async () => {
    const stub = treeStub({
      "POST /api/pages/c1/move": () =>
        stubJsonResponse({
          page: summary({ id: "c1", position: "a9", title: rich("Child One") }),
        }),
    });
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Child One" });
    const zone = rootDropZone(container);
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(row(container, "c1"), { dataTransfer: transfer });
    expect(fireEvent.dragOver(zone, { dataTransfer: transfer })).toBe(false);
    expect(zone.getAttribute("data-drop-active")).toBe("true");
    fireEvent.drop(zone, { dataTransfer: transfer });
    await waitFor(() => expect(moveCalls(stub)).toHaveLength(1));
    expect(moveCalls(stub)[0]?.body).toEqual({ parentType: "workspace", parentId: null });
    await waitFor(() => {
      const rootIds = [...container.querySelectorAll("[data-drop-root] > ul > li")].map((element) =>
        element.getAttribute("data-page-id"),
      );
      expect(rootIds).toEqual(["r1", "r2", "r3", "c1"]);
    });
    expect(zone.getAttribute("data-drop-active")).toBeNull();
  });

  it("makes no call and shows no alert for self before/after drops", async () => {
    const stub = treeStub();
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    const target = row(container, "r1");
    mockRowRect(target);
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(target, { dataTransfer: transfer });
    fireDragOverAt(target, 105);
    fireDropAt(target, 105);
    fireEvent.dragStart(target, { dataTransfer: transfer });
    fireDragOverAt(target, 140);
    fireDropAt(target, 140);
    await waitFor(() => expect(stub.calls.length).toBeGreaterThan(0));
    expect(moveCalls(stub)).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks self-inside and descendant drops with safe alerts and no API call", async () => {
    const stub = treeStub();
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root Two" });
    const self = row(container, "r1");
    mockRowRect(self);
    const selfTransfer = fakeDataTransfer();
    fireEvent.dragStart(self, { dataTransfer: selfTransfer });
    fireDropAt(self, 120);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "A page cannot be moved inside itself.",
    );
    expect(moveCalls(stub)).toHaveLength(0);

    const parent = row(container, "r2");
    const child = row(container, "c1");
    mockRowRect(child);
    const descendantTransfer = fakeDataTransfer();
    fireEvent.dragStart(parent, { dataTransfer: descendantTransfer });
    fireDragOverAt(child, 105);
    fireDropAt(child, 105);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "A page cannot be moved inside one of its subpages.",
    );
    expect(moveCalls(stub)).toHaveLength(0);

    const secondTransfer = fakeDataTransfer();
    fireEvent.dragStart(parent, { dataTransfer: secondTransfer });
    fireDropAt(child, 120);
    expect(screen.getByRole("alert").textContent).toBe(
      "A page cannot be moved inside one of its subpages.",
    );
    expect(moveCalls(stub)).toHaveLength(0);
  });

  it("shows a safe alert and resyncs the tree after a move failure", async () => {
    let treeRequests = 0;
    const stub = treeStub({
      "GET /api/pages/tree": () => {
        treeRequests += 1;
        return stubJsonResponse({ pages });
      },
      "POST /api/pages/r3/move": () =>
        standardError(403, "restricted_resource", "You do not have permission."),
    });
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root Three" });
    const target = row(container, "r2");
    mockRowRect(target);
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(row(container, "r3"), { dataTransfer: transfer });
    fireDragOverAt(target, 105);
    fireDropAt(target, 105);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You do not have permission.");
    await waitFor(() => expect(treeRequests).toBe(2));
    expect(screen.getByRole("link", { name: "Root Three" })).toBeDefined();
    expect(moveCalls(stub)).toHaveLength(1);
  });

  it("resyncs after a network move failure without leaking raw details", async () => {
    let treeRequests = 0;
    const stub = treeStub({
      "GET /api/pages/tree": () => {
        treeRequests += 1;
        return stubJsonResponse({ pages });
      },
      "POST /api/pages/r3/move": () => {
        throw new TypeError("raw transport secret");
      },
    });
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root Three" });
    const target = row(container, "r2");
    mockRowRect(target);
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(row(container, "r3"), { dataTransfer: transfer });
    fireDragOverAt(target, 105);
    fireDropAt(target, 105);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not reach the server.");
    expect(alert.textContent).not.toContain("raw transport secret");
    await waitFor(() => expect(treeRequests).toBe(2));
    expect(screen.getByRole("link", { name: "Root Two" })).toBeDefined();
    expect(moveCalls(stub)).toHaveLength(1);
  });

  it("preserves children and nested ordering when reordering at the root", async () => {
    const stub = treeStub({
      "POST /api/pages/r2/move": () =>
        stubJsonResponse({
          page: summary({ id: "r2", position: "a", title: rich("Root Two") }),
        }),
    });
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root Two" });
    const target = row(container, "r1");
    mockRowRect(target);
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(row(container, "r2"), { dataTransfer: transfer });
    fireDragOverAt(target, 105);
    fireDropAt(target, 105);
    await waitFor(() => expect(moveCalls(stub)).toHaveLength(1));
    await waitFor(() => {
      const rootIds = [...container.querySelectorAll("[data-drop-root] > ul > li")].map((element) =>
        element.getAttribute("data-page-id"),
      );
      expect(rootIds).toEqual(["r2", "r1", "r3"]);
    });
    const r2 = item(container, "r2");
    expect(r2.querySelector('[data-page-id="c1"]')).not.toBeNull();
    expect(r2.querySelector('[data-page-id="g1"]')).not.toBeNull();
  });

  it("computes expanded-parent drop modes from the row element and preserves children", async () => {
    const cases = [
      {
        mode: "before",
        clientY: 105,
        position: "a05",
        parentType: "workspace" as const,
        parentId: null,
        body: { parentType: "workspace", parentId: null, beforeId: "r2" },
        rootOrder: ["r1", "r3", "r2"],
      },
      {
        mode: "inside",
        clientY: 120,
        position: "a9",
        parentType: "page" as const,
        parentId: "r2",
        body: { parentType: "page", parentId: "r2" },
        rootOrder: ["r1", "r2"],
      },
      {
        mode: "after",
        clientY: 135,
        position: "a9",
        parentType: "workspace" as const,
        parentId: null,
        body: { parentType: "workspace", parentId: null, afterId: "r2" },
        rootOrder: ["r1", "r2", "r3"],
      },
    ];
    for (const dropCase of cases) {
      const stub = treeStub({
        "POST /api/pages/r3/move": () =>
          stubJsonResponse({
            page: summary({
              id: "r3",
              parentType: dropCase.parentType,
              parentId: dropCase.parentId,
              position: dropCase.position,
              title: rich("Root Three"),
            }),
          }),
      });
      const view = renderApp(["/"]);
      await screen.findByRole("link", { name: "Root Three" });
      const target = row(view.container, "r2");
      const targetItem = item(view.container, "r2");
      // The expanded parent <li> spans its entire subtree; its own row is 40px tall.
      mockRect(targetItem, 100, 600);
      mockRowRect(target, 100, 40);
      const transfer = fakeDataTransfer();
      fireEvent.dragStart(row(view.container, "r3"), { dataTransfer: transfer });

      expect(fireDragOverAt(target, dropCase.clientY)).toBe(false);
      expect(target.getAttribute("data-drop-mode")).toBe(dropCase.mode);
      expect(targetItem.getAttribute("data-drop-mode")).toBeNull();
      expect(fireDropAt(target, dropCase.clientY)).toBe(false);
      await waitFor(() => expect(moveCalls(stub)).toHaveLength(1));
      expect(moveCalls(stub)[0]?.body).toEqual(dropCase.body);
      expect(target.getAttribute("data-drop-mode")).toBeNull();

      await waitFor(() => {
        const parent = item(view.container, "r2");
        expect(parent.querySelector('[data-page-id="c1"]')).not.toBeNull();
        expect(parent.querySelector('[data-page-id="g1"]')).not.toBeNull();
        const rootIds = [...view.container.querySelectorAll("[data-drop-root] > ul > li")].map(
          (element) => element.getAttribute("data-page-id"),
        );
        expect(rootIds).toEqual(dropCase.rootOrder);
      });
      if (dropCase.mode === "inside") {
        expect(item(view.container, "r2").querySelector('[data-page-id="r3"]')).not.toBeNull();
        expect(
          screen.getByRole("button", { name: "Collapse Root Two" }).getAttribute("aria-expanded"),
        ).toBe("true");
      } else {
        expect(item(view.container, "r2").querySelector('[data-page-id="r3"]')).toBeNull();
      }
      view.unmount();
    }
  });

  it("clears drag indicators on dragEnd without making a move call", async () => {
    const stub = treeStub();
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    const dragged = row(container, "r1");
    const target = row(container, "r2");
    mockRowRect(target);
    const transfer = fakeDataTransfer();

    fireEvent.dragStart(dragged, { dataTransfer: transfer });
    expect(dragged.className).toMatch(/dragging/i);
    fireDragOverAt(target, 105);
    expect(target.getAttribute("data-drop-mode")).toBe("before");

    fireEvent.dragEnd(dragged);
    expect(dragged.className).not.toMatch(/dragging/i);
    expect(target.getAttribute("data-drop-mode")).toBeNull();
    expect(moveCalls(stub)).toHaveLength(0);
  });

  it("does not highlight the root zone for a page already at the root", async () => {
    const stub = treeStub();
    const { container } = renderApp(["/"]);
    await screen.findByRole("link", { name: "Root One" });
    const zone = rootDropZone(container);
    const transfer = fakeDataTransfer();

    fireEvent.dragStart(row(container, "r1"), { dataTransfer: transfer });
    expect(fireEvent.dragOver(zone, { dataTransfer: transfer })).toBe(false);
    expect(zone.getAttribute("data-drop-active")).toBeNull();
    fireEvent.drop(zone, { dataTransfer: transfer });
    await waitFor(() => expect(zone.getAttribute("data-drop-active")).toBeNull());
    expect(moveCalls(stub)).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
