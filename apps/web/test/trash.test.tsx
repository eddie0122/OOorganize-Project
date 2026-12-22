// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import {
  deletePagePermanently,
  listTrash,
  PageApiError,
  type PageSummary,
  parsePageEvent,
  restorePage,
  trashPage,
} from "../src/api/pages.js";
import { PagePage } from "../src/pages/PagePage.js";
import {
  DARK_QUERY,
  FakeEventSource,
  MOBILE_QUERY,
  makePageSummary,
  type StubAppFetch,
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
  ProductionEditor: ({ pageId }: { pageId: string }) => (
    <p data-testid="production-editor" data-page-id={pageId}>
      Editor for {pageId}
    </p>
  ),
  editorUserFromAuth: () => ({ name: "User", color: "#3e6b8c" }),
}));

const TRASHED_ISO = "2026-12-22T12:00:00.000Z";
const MEMBER_SESSION = {
  ...TEST_OWNER_SESSION,
  user: { ...TEST_OWNER_SESSION.user, id: "user-member", email: "member@example.com" },
  membership: { workspaceId: "workspace-test", role: "member" as const },
};

function rich(text: string): PageSummary["title"] {
  return text.length === 0 ? [] : [{ type: "text", text: { content: text, link: null } }];
}

function trashedSummary(overrides: Partial<PageSummary> = {}): PageSummary {
  return makePageSummary({
    id: "p1",
    inTrash: true,
    trashedAt: TRASHED_ISO,
    title: rich("Alpha"),
    ...overrides,
  });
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

function renderApp(initialEntries: string[] = ["/trash"]) {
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
        <Route path="/trash" element={<p>Trash route</p>} />
        <Route path="/" element={<p>Home route</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function callsFor(stub: StubAppFetch, method: string, path: string) {
  return stub.calls.filter((call) => call.method === method && call.path === path);
}

function treeCalls(stub: StubAppFetch) {
  return callsFor(stub, "GET", "/api/pages/tree");
}

beforeEach(() => {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
});

describe("trash API client", () => {
  it("lists trashed pages, trashes/restores with JSON bodies and deletes without a body", async () => {
    const page = makePageSummary({ id: "root/1", inTrash: true, trashedAt: TRASHED_ISO });
    const active = makePageSummary({ id: "root/1", title: rich("Restored") });
    const trashed = makePageSummary({ id: "root/1", inTrash: true, trashedAt: TRASHED_ISO });
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () => stubJsonResponse({ pages: [page] }),
        "POST /api/pages/root%2F1/trash": () => stubJsonResponse({ page: trashed }),
        "POST /api/pages/root%2F1/restore": () => stubJsonResponse({ page: active }),
        "DELETE /api/pages/root%2F1": () =>
          stubJsonResponse({
            ok: true,
            page: trashed,
            deletedPageIds: ["root/1", "child/1"],
            deletedFileIds: ["file-1"],
          }),
      },
    });

    const listed = await listTrash();
    expect(listed.map((item) => item.id)).toEqual(["root/1"]);
    await trashPage("root/1");
    await restorePage("root/1");
    const deleted = await deletePagePermanently("root/1");
    expect(deleted).toEqual({
      ok: true,
      page: trashed,
      deletedPageIds: ["root/1", "child/1"],
      deletedFileIds: ["file-1"],
    });

    expect(stub.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /api/pages/trash",
      "POST /api/pages/root%2F1/trash",
      "POST /api/pages/root%2F1/restore",
      "DELETE /api/pages/root%2F1",
    ]);
    for (const call of stub.calls) {
      expect(call.credentials).toBe("same-origin");
      expect(call.headers.accept).toBe("application/json");
      expect(call.headers.authorization).toBeUndefined();
    }
    const trashCall = stub.calls[1];
    expect(trashCall?.body).toEqual({});
    expect(trashCall?.headers["content-type"]).toBe("application/json");
    const restoreCall = stub.calls[2];
    expect(restoreCall?.body).toEqual({});
    expect(restoreCall?.headers["content-type"]).toBe("application/json");
    const deleteCall = stub.calls[3];
    expect(deleteCall?.body).toBeUndefined();
    expect(deleteCall?.headers["content-type"]).toBeUndefined();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");

    const fallback = stubAppFetch();
    expect(await listTrash()).toEqual([]);
    expect(callsFor(fallback, "GET", "/api/pages/trash")).toHaveLength(1);
  });

  it("rejects malformed trash, delete and page bodies with safe invalid-response errors", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () => stubJsonResponse({ pages: [{ id: "bad" }] }),
        "DELETE /api/pages/p1": () =>
          stubJsonResponse({
            ok: false,
            page: trashedSummary(),
            deletedPageIds: [],
            deletedFileIds: [],
          }),
      },
    });
    await expect(listTrash()).rejects.toMatchObject({ kind: "invalid-response" });
    await expect(deletePagePermanently("p1")).rejects.toMatchObject({
      kind: "invalid-response",
    });

    stubAppFetch({
      overrides: {
        "DELETE /api/pages/p1": () =>
          stubJsonResponse({
            ok: true,
            page: trashedSummary(),
            deletedPageIds: [1],
            deletedFileIds: [],
          }),
      },
    });
    await expect(deletePagePermanently("p1")).rejects.toMatchObject({
      kind: "invalid-response",
    });

    stubAppFetch({
      overrides: {
        "POST /api/pages/p1/restore": () => stubJsonResponse({ page: { id: "p1" } }),
      },
    });
    await expect(restorePage("p1")).rejects.toMatchObject({ kind: "invalid-response" });
  });

  it("maps HTTP, network and fallback errors through safe PageApiError messages", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
        "POST /api/pages/p1/trash": () => {
          throw new TypeError("raw network secret");
        },
        "POST /api/pages/p1/restore": () => new Response("boom", { status: 500 }),
      },
    });
    await expect(listTrash()).rejects.toMatchObject({
      kind: "http",
      status: 403,
      code: "restricted_resource",
      message: "You do not have permission.",
      requestId: "test",
    });
    await expect(trashPage("p1")).rejects.toMatchObject({
      kind: "network",
      message: "Could not reach the server. Check your connection and try again.",
    });
    await expect(restorePage("p1")).rejects.toMatchObject({
      kind: "http",
      status: 500,
      message: "The request failed with status 500.",
    });
    try {
      await listTrash();
    } catch (error) {
      expect(error).toBeInstanceOf(PageApiError);
      expect((error as Error).message).not.toContain("raw network secret");
    }
    expect(stub.calls).toHaveLength(4);
  });
});

describe("page event parsing and tree removal helpers", () => {
  it("accepts trashed/restored/deleted events and rejects mismatched or malformed ones", () => {
    const page = trashedSummary();
    for (const type of ["page.trashed", "page.restored", "page.deleted"] as const) {
      const parsed = parsePageEvent(type, JSON.stringify({ type, page }));
      expect(parsed?.type).toBe(type);
      expect(parsed?.page.id).toBe("p1");
      expect(parsePageEvent(type, JSON.stringify({ type: "page.created", page }))).toBeNull();
      expect(parsePageEvent(type, "{not json")).toBeNull();
      expect(parsePageEvent(type, JSON.stringify({ type, page: { id: "p1" } }))).toBeNull();
    }
  });

  it("removes a page subtree from the sidebar tree locally and refreshes on restore", async () => {
    const pages = [
      {
        ...makePageSummary({ id: "r1", position: "a0", title: rich("Root One") }),
        children: [],
      },
      {
        ...makePageSummary({ id: "r2", position: "a1", title: rich("Root Two") }),
        children: [
          {
            ...makePageSummary({
              id: "c1",
              parentType: "page",
              parentId: "r2",
              title: rich("Child One"),
            }),
            children: [],
          },
        ],
      },
    ];
    let current = pages;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => stubJsonResponse({ pages: current }),
      },
    });
    renderApp(["/"]);
    expect(await screen.findByRole("link", { name: "Root Two" })).toBeDefined();
    expect(screen.getByRole("link", { name: "Child One" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(1);
    const source = stub.eventSources[0];
    if (source === undefined) throw new Error("EventSource missing");

    await act(async () => {
      source.dispatch(
        "page.trashed",
        JSON.stringify({ type: "page.trashed", page: trashedSummary({ id: "r2" }) }),
      );
    });
    expect(screen.queryByRole("link", { name: "Root Two" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Child One" })).toBeNull();
    expect(screen.getByRole("link", { name: "Root One" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(1);

    await act(async () => {
      source.dispatch(
        "page.deleted",
        JSON.stringify({ type: "page.deleted", page: trashedSummary({ id: "r1" }) }),
      );
    });
    expect(screen.queryByRole("link", { name: "Root One" })).toBeNull();
    expect(treeCalls(stub)).toHaveLength(1);

    await act(async () => {
      source.dispatch("page.trashed", JSON.stringify({ type: "page.created", page: pages[0] }));
      source.dispatch("page.trashed", "{not json");
      source.dispatch(
        "page.restored",
        JSON.stringify({ type: "page.restored", page: { id: "x" } }),
      );
    });
    expect(treeCalls(stub)).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();

    current = [{ ...makePageSummary({ id: "r2", title: rich("Restored Root") }), children: [] }];
    await act(async () => {
      source.dispatch(
        "page.restored",
        JSON.stringify({
          type: "page.restored",
          page: makePageSummary({ id: "r2", title: rich("Restored Root") }),
        }),
      );
    });
    expect(await screen.findByRole("link", { name: "Restored Root" })).toBeDefined();
    expect(treeCalls(stub)).toHaveLength(2);
  });
});

describe("trash page and navigation", () => {
  it("shows a sidebar Trash link, marks it active and shows Trash in the top bar", async () => {
    const stub = stubAppFetch({
      overrides: { "GET /api/pages/trash": () => stubJsonResponse({ pages: [] }) },
    });
    renderApp(["/"]);
    const trashLink = await screen.findByRole("link", { name: "Trash" });
    expect(trashLink.getAttribute("href")).toBe("/trash");
    fireEvent.click(trashLink);
    expect(await screen.findByRole("heading", { name: "Trash", level: 1 })).toBeDefined();
    expect(screen.getByRole("link", { name: "Trash" }).getAttribute("aria-current")).toBe("page");
    expect(within(screen.getByRole("banner")).getByText("Trash")).toBeDefined();
    expect(await screen.findByText("Trash is empty")).toBeDefined();
    expect(callsFor(stub, "GET", "/api/pages/trash")).toHaveLength(1);
  });

  it("requires auth for /trash without fetching trash", async () => {
    const signedOut = stubAppFetch({ setupRequired: false, session: null });
    const first = renderApp(["/trash"]);
    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();
    await waitFor(() =>
      expect(signedOut.calls.some((call) => call.path === "/api/auth/me")).toBe(true),
    );
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(callsFor(signedOut, "GET", "/api/pages/trash")).toHaveLength(0);
    first.unmount();

    const setup = stubAppFetch({ setupRequired: true, session: null });
    renderApp(["/trash"]);
    expect(
      await screen.findByRole("heading", { name: "Set up your workspace", level: 1 }),
    ).toBeDefined();
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(callsFor(setup, "GET", "/api/pages/trash")).toHaveLength(0);
  });

  it("shows loading, error with Retry and a loaded list with dates and links", async () => {
    const pending = deferred<Response>();
    let request = 0;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () => {
          request += 1;
          if (request === 1) return pending.promise;
          return stubJsonResponse({
            pages: [
              trashedSummary({ id: "p1", title: rich("Alpha"), trashedAt: TRASHED_ISO }),
              trashedSummary({ id: "p2", title: [], trashedAt: null }),
            ],
          });
        },
      },
    });
    const view = renderApp(["/trash"]);
    expect(await screen.findByText("Loading trash…")).toBeDefined();
    await act(async () => {
      pending.resolve(standardError(403, "restricted_resource", "You do not have permission."));
    });
    expect((await screen.findByRole("alert")).textContent).toBe("You do not have permission.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const alpha = await screen.findByRole("link", { name: "Alpha" });
    expect(alpha.getAttribute("href")).toBe("/p/p1");
    expect(screen.getByRole("link", { name: "Untitled" }).getAttribute("href")).toBe("/p/p2");
    const rows = view.container.querySelectorAll("li[data-page-id]");
    expect(rows).toHaveLength(2);
    const firstTime = rows[0]?.querySelector("time");
    expect(firstTime?.getAttribute("dateTime")).toBe(TRASHED_ISO);
    expect(firstTime?.textContent?.length).toBeGreaterThan(0);
    const secondTime = rows[1]?.querySelector("time");
    expect(secondTime?.textContent?.length).toBeGreaterThan(0);
    expect(callsFor(stub, "GET", "/api/pages/trash")).toHaveLength(2);
  });

  it("restores pages, removes the row and shows safe success/error feedback", async () => {
    let failing = false;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () => stubJsonResponse({ pages: [trashedSummary()] }),
        "POST /api/pages/p1/restore": () => {
          if (failing)
            return standardError(403, "restricted_resource", "You do not have permission.");
          return stubJsonResponse({ page: makePageSummary({ id: "p1", title: rich("Alpha") }) });
        },
      },
    });
    renderApp(["/trash"]);
    const restore = (await screen.findByRole("button", {
      name: "Restore Alpha",
    })) as HTMLButtonElement;
    failing = true;
    fireEvent.click(restore);
    expect((await screen.findByRole("alert")).textContent).toBe("You do not have permission.");
    expect(screen.getByRole("link", { name: "Alpha" })).toBeDefined();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Restore Alpha" }));
    expect(await screen.findByText("Restored Alpha.")).toBeDefined();
    expect(screen.queryByRole("link", { name: "Alpha" })).toBeNull();
    expect(screen.getByText("Trash is empty")).toBeDefined();
    const restoreCall = callsFor(stub, "POST", "/api/pages/p1/restore")[1];
    expect(restoreCall?.body).toEqual({});
    expect(restoreCall?.headers["content-type"]).toBe("application/json");
    expect(restoreCall?.credentials).toBe("same-origin");
  });

  it("requires explicit confirmation for owner permanent delete and cancels without a request", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () => stubJsonResponse({ pages: [trashedSummary()] }),
        "DELETE /api/pages/p1": () =>
          stubJsonResponse({
            ok: true,
            page: trashedSummary(),
            deletedPageIds: ["p1"],
            deletedFileIds: [],
          }),
      },
    });
    renderApp(["/trash"]);
    const deleteButton = await screen.findByRole("button", { name: "Delete permanently Alpha" });
    fireEvent.click(deleteButton);
    expect(callsFor(stub, "DELETE", "/api/pages/p1")).toHaveLength(0);
    expect(screen.getByText("Delete permanently? This cannot be undone.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(callsFor(stub, "DELETE", "/api/pages/p1")).toHaveLength(0);
    expect(screen.queryByText("Delete permanently? This cannot be undone.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete permanently Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    expect(await screen.findByText("Deleted Alpha permanently.")).toBeDefined();
    const deleteCall = callsFor(stub, "DELETE", "/api/pages/p1")[0];
    expect(deleteCall?.body).toBeUndefined();
    expect(deleteCall?.headers["content-type"]).toBeUndefined();
    expect(screen.queryByRole("link", { name: "Alpha" })).toBeNull();
    expect(screen.getByText("Trash is empty")).toBeDefined();
  });

  it("shows a safe alert and keeps the row when permanent delete fails", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () => stubJsonResponse({ pages: [trashedSummary()] }),
        "DELETE /api/pages/p1": () => {
          throw new TypeError("raw delete secret");
        },
      },
    });
    renderApp(["/trash"]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete permanently Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not reach the server.");
    expect(alert.textContent).not.toContain("raw delete secret");
    expect(screen.getByRole("link", { name: "Alpha" })).toBeDefined();
  });

  it("hides permanent delete for members but keeps Restore", async () => {
    stubAppFetch({
      session: MEMBER_SESSION,
      overrides: {
        "GET /api/pages/trash": () => stubJsonResponse({ pages: [trashedSummary()] }),
      },
    });
    renderApp(["/trash"]);
    expect(await screen.findByRole("button", { name: "Restore Alpha" })).toBeDefined();
    expect(screen.queryByRole("button", { name: /Delete permanently/ })).toBeNull();
  });

  it("aborts load and action requests on unmount", async () => {
    let loadSignal: AbortSignal | null | undefined;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/trash": (call) => {
          loadSignal = call.signal;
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
      const view = renderApp(["/trash"]);
      await waitFor(() => expect(loadSignal).toBeDefined());
      expect(loadSignal?.aborted).toBe(false);
      view.unmount();
      expect(loadSignal?.aborted).toBe(true);
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }

    let actionSignal: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/pages/trash": () => stubJsonResponse({ pages: [trashedSummary()] }),
        "POST /api/pages/p1/restore": (call) => {
          actionSignal = call.signal;
          return new Promise<Response>((_resolve, reject) => {
            call.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          });
        },
      },
    });
    const second = renderApp(["/trash"]);
    fireEvent.click(await screen.findByRole("button", { name: "Restore Alpha" }));
    await waitFor(() => expect(actionSignal).toBeDefined());
    expect(actionSignal?.aborted).toBe(false);
    second.unmount();
    expect(actionSignal?.aborted).toBe(true);
    expect(stub.calls.length).toBeGreaterThan(0);
  });
});

describe("page shell trash behavior", () => {
  it("shows a trash banner, disables title editing and never mounts the editor", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: trashedSummary() }),
      },
    });
    renderPage();
    expect(await screen.findByText("This page is in Trash")).toBeDefined();
    const input = screen.getByRole("textbox", { name: "Page title" }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("Alpha");
    expect(screen.queryByTestId("production-editor")).toBeNull();
    expect(screen.queryByRole("region", { name: "Page content" })).toBeNull();

    fireEvent.change(input, { target: { value: "Changed" } });
    fireEvent.blur(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(callsFor(stub, "PATCH", "/api/pages/p1")).toHaveLength(0);
  });

  it("restores a trashed page and mounts the editor again", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: trashedSummary() }),
        "POST /api/pages/p1/restore": () =>
          stubJsonResponse({
            page: makePageSummary({ id: "p1", title: rich("Restored title") }),
          }),
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(screen.getByTestId("production-editor")).toBeDefined());
    expect(screen.queryByText("This page is in Trash")).toBeNull();
    const input = screen.getByRole("textbox", { name: "Page title" }) as HTMLInputElement;
    expect(input.disabled).toBe(false);
    expect(input.value).toBe("Restored title");
    const restoreCall = callsFor(stub, "POST", "/api/pages/p1/restore")[0];
    expect(restoreCall?.body).toEqual({});
    expect(restoreCall?.headers["content-type"]).toBe("application/json");
  });

  it("shows a safe restore error and stays on the trashed banner", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: trashedSummary() }),
        "POST /api/pages/p1/restore": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You do not have permission.");
    expect(screen.getByText("This page is in Trash")).toBeDefined();
    expect(screen.queryByTestId("production-editor")).toBeNull();
  });

  it("confirms owner permanent delete before DELETE and shows the deleted view with a Trash link", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: trashedSummary() }),
        "DELETE /api/pages/p1": () =>
          stubJsonResponse({
            ok: true,
            page: trashedSummary(),
            deletedPageIds: ["p1"],
            deletedFileIds: [],
          }),
      },
    });
    renderApp(["/p/p1"]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete permanently" }));
    expect(callsFor(stub, "DELETE", "/api/pages/p1")).toHaveLength(0);
    expect(screen.getByText("Delete permanently? This cannot be undone.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(callsFor(stub, "DELETE", "/api/pages/p1")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    expect(
      await screen.findByRole("heading", { name: "Page deleted permanently", level: 1 }),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Go to Trash" }).getAttribute("href")).toBe("/trash");
    expect(screen.queryByTestId("production-editor")).toBeNull();
    const deleteCall = callsFor(stub, "DELETE", "/api/pages/p1")[0];
    expect(deleteCall?.body).toBeUndefined();
    expect(deleteCall?.headers["content-type"]).toBeUndefined();
  });

  it("hides permanent delete in the page shell for members", async () => {
    stubAppFetch({
      session: MEMBER_SESSION,
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: trashedSummary() }),
      },
    });
    renderApp(["/p/p1"]);
    expect(await screen.findByRole("button", { name: "Restore" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Delete permanently" })).toBeNull();
  });

  it("shows a safe permanent-delete error in the page shell and stays on the banner", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () => stubJsonResponse({ page: trashedSummary() }),
        "DELETE /api/pages/p1": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    renderApp(["/p/p1"]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete permanently" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You do not have permission.");
    expect(screen.getByText("This page is in Trash")).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Page deleted permanently" })).toBeNull();
  });

  it("updates the open page from SSE trash, restore and delete events with cleanup", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () =>
          stubJsonResponse({ page: makePageSummary({ id: "p1", title: rich("Live") }) }),
      },
    });
    const view = renderPage();
    expect(await screen.findByTestId("production-editor")).toBeDefined();
    const source = stub.eventSources[0];
    if (source === undefined) throw new Error("EventSource missing");
    expect(source).toBeInstanceOf(FakeEventSource);
    expect(source.url).toBe("/api/events");

    await act(async () => {
      source.dispatch(
        "page.trashed",
        JSON.stringify({ type: "page.trashed", page: trashedSummary({ id: "other" }) }),
      );
      source.dispatch(
        "page.trashed",
        JSON.stringify({ type: "page.created", page: trashedSummary() }),
      );
      source.dispatch("page.trashed", "{broken");
    });
    expect(screen.queryByText("This page is in Trash")).toBeNull();
    expect(screen.getByTestId("production-editor")).toBeDefined();

    await act(async () => {
      source.dispatch(
        "page.trashed",
        JSON.stringify({ type: "page.trashed", page: trashedSummary() }),
      );
    });
    expect(screen.getByText("This page is in Trash")).toBeDefined();
    expect(screen.queryByTestId("production-editor")).toBeNull();
    const input = screen.getByRole("textbox", { name: "Page title" }) as HTMLInputElement;
    expect(input.disabled).toBe(true);

    await act(async () => {
      source.dispatch(
        "page.restored",
        JSON.stringify({
          type: "page.restored",
          page: makePageSummary({ id: "p1", title: rich("Restored live") }),
        }),
      );
    });
    expect(screen.queryByText("This page is in Trash")).toBeNull();
    expect(screen.getByTestId("production-editor")).toBeDefined();
    expect((screen.getByRole("textbox", { name: "Page title" }) as HTMLInputElement).value).toBe(
      "Restored live",
    );

    await act(async () => {
      source.dispatch(
        "page.deleted",
        JSON.stringify({ type: "page.deleted", page: trashedSummary() }),
      );
    });
    expect(
      await screen.findByRole("heading", { name: "Page deleted permanently", level: 1 }),
    ).toBeDefined();
    expect(screen.queryByTestId("production-editor")).toBeNull();

    view.unmount();
    expect(source.closed).toBe(true);
    expect(source.listenerCount()).toBe(0);
  });

  it("aborts an in-flight title save when the open page is trashed", async () => {
    const pendingSave = deferred<Response>();
    let saveSignal: AbortSignal | null | undefined;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/p1": () =>
          stubJsonResponse({ page: makePageSummary({ id: "p1", title: rich("Start") }) }),
        "PATCH /api/pages/p1": (call) => {
          saveSignal = call.signal;
          return pendingSave.promise;
        },
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Changed" } });
    fireEvent.blur(input);
    await waitFor(() => expect(saveSignal).toBeDefined());
    expect(saveSignal?.aborted).toBe(false);
    const source = stub.eventSources[0];
    if (source === undefined) throw new Error("EventSource missing");

    await act(async () => {
      source.dispatch(
        "page.trashed",
        JSON.stringify({ type: "page.trashed", page: trashedSummary() }),
      );
    });
    expect(saveSignal?.aborted).toBe(true);
    await act(async () => {
      pendingSave.resolve(
        stubJsonResponse({ page: makePageSummary({ id: "p1", title: rich("Changed") }) }),
      );
    });
    expect(screen.getByText("This page is in Trash")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("production-editor")).toBeNull();
  });
});
