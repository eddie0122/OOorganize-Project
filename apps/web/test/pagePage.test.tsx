// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import type { FileSummary } from "../src/api/files.js";
import type { PageSummary, PageTreeNode } from "../src/api/pages.js";
import { AuthProvider } from "../src/auth/AuthProvider.js";
import { PagePage } from "../src/pages/PagePage.js";
import {
  DARK_QUERY,
  MOBILE_QUERY,
  makePageSummary,
  type StubAppFetch,
  stubAppFetch,
  stubJsonResponse,
  stubMatchMedia,
} from "./support.js";

// Keep App-level routing tests away from BlockNote and websocket internals.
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
    breadcrumbText,
  }: {
    pageId: string;
    user: { name: string; color: string };
    breadcrumbText?: string;
  }) => (
    <p
      data-testid="production-editor"
      data-page-id={pageId}
      data-user-name={user.name}
      data-user-color={user.color}
      data-breadcrumb-text={breadcrumbText ?? ""}
    >
      Editor for {pageId}
    </p>
  ),
  editorUserFromAuth: (user: { name?: string | null; email?: string; id?: string } | null) => ({
    name: user?.name?.trim() || user?.email?.trim() || "User",
    color: "#3e6b8c",
  }),
}));

function rich(text: string): PageSummary["title"] {
  return text.length === 0 ? [] : [{ type: "text", text: { content: text, link: null } }];
}

function richParts(...parts: string[]): PageSummary["title"] {
  return parts.map((content) => ({ type: "text", text: { content, link: null } }));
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

function patchCalls(stub: StubAppFetch, pageId = "abc-123") {
  return stub.calls.filter(
    (call) => call.method === "PATCH" && call.path === `/api/pages/${pageId}`,
  );
}

function getCalls(stub: StubAppFetch, pageId = "abc-123") {
  return stub.calls.filter((call) => call.method === "GET" && call.path === `/api/pages/${pageId}`);
}

function pageResponse(overrides: Partial<PageSummary> = {}): Response {
  return stubJsonResponse({ page: makePageSummary({ id: "abc-123", ...overrides }) });
}

function treeNode(
  overrides: Partial<PageSummary> = {},
  children: PageTreeNode[] = [],
): PageTreeNode {
  return { ...makePageSummary({ id: "node-id", ...overrides }), children };
}

function treeResponse(pages: PageTreeNode[]): Response {
  return stubJsonResponse({ pages });
}

function treeCalls(stub: StubAppFetch) {
  return stub.calls.filter((call) => call.method === "GET" && call.path === "/api/pages/tree");
}

function moveCalls(stub: StubAppFetch, pageId = "abc-123") {
  return stub.calls.filter(
    (call) => call.method === "POST" && call.path === `/api/pages/${pageId}/move`,
  );
}

const TEST_ISO = "2026-12-23T00:00:00.000Z";

function fileSummary(overrides: Partial<FileSummary> = {}): FileSummary {
  return {
    id: "file-1",
    workspaceId: "workspace-test",
    pageId: "abc-123",
    name: "cover.png",
    mimeType: "image/png",
    sizeBytes: 9,
    checksum: "a".repeat(64),
    createdBy: "user-owner",
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

function fileResponse(overrides: Partial<FileSummary> = {}): Response {
  return stubJsonResponse({ file: fileSummary(overrides) }, 201);
}

function selectFile(input: HTMLElement, files: File[]): void {
  Object.defineProperty(input, "files", { value: files, configurable: true });
  fireEvent.change(input);
}

function patchBodies(stub: StubAppFetch, pageId = "abc-123"): unknown[] {
  return patchCalls(stub, pageId).map((call) => call.body);
}

function renderPage(initialPath = "/p/abc-123") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/p/:pageId" element={<PagePage />} />
        <Route path="/" element={<p>Home route</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderPageSwitcher(initialPath = "/p/a") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Link to="/p/b">Go to B</Link>
      <Routes>
        <Route path="/p/:pageId" element={<PagePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderApp(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
});

describe("page shell loading and ready views", () => {
  it("shows loading then the ready shell with flattened title, workspace, icon and editor slot", async () => {
    const pending = deferred<Response>();
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pending.promise,
      },
    });
    const previousTitle = "Original document title";
    document.title = previousTitle;
    const view = render(
      <AuthProvider>
        <MemoryRouter initialEntries={["/p/abc-123"]}>
          <Routes>
            <Route path="/p/:pageId" element={<PagePage />} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    );

    expect(screen.getByRole("status").textContent).toBe("Loading page…");
    await act(async () => {
      pending.resolve(
        stubJsonResponse({
          page: makePageSummary({
            id: "abc-123",
            title: richParts("Hel", "lo"),
            icon: { type: "emoji", emoji: "📄" },
          }),
        }),
      );
    });

    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(input.value).toBe("Hello");
    expect(input.placeholder).toBe("Untitled");
    expect(input.maxLength).toBe(2000);
    expect(await screen.findByText("Test Workspace")).toBeDefined();
    const icon = screen.getByText("📄");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByTestId("page-editor-slot")).toBeDefined();
    expect(screen.getByRole("region", { name: "Page content" })).toBeDefined();
    const editor = screen.getByTestId("production-editor");
    expect(editor.getAttribute("data-page-id")).toBe("abc-123");
    expect(editor.getAttribute("data-user-name")).toBe("Olivia Owner");
    await waitFor(() => expect(document.title).toBe("Hello"));

    view.unmount();
    expect(document.title).toBe(previousTitle);
    document.title = "";
  });

  it("renders a blank rich title as an empty Untitled field and document title", async () => {
    stubAppFetch();
    renderPage("/p/abc-123");
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Untitled");
    expect(screen.getByTestId("production-editor").getAttribute("data-page-id")).toBe("abc-123");
    expect(screen.getByTestId("production-editor").getAttribute("data-user-name")).toBe("User");
    await waitFor(() => expect(document.title).toBe("Untitled"));
    expect(screen.queryByText("Test Workspace")).toBeNull();
  });
});

describe("page breadcrumb text wiring", () => {
  it("passes tree breadcrumb labels to ProductionEditor and resets on page change", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/a": () => pageResponse({ id: "a", title: rich("Page A") }),
        "GET /api/pages/b": () => pageResponse({ id: "b", title: rich("Page B") }),
        "GET /api/pages/tree": () =>
          treeResponse([
            treeNode({ id: "root", title: rich("Root") }, [
              treeNode({
                id: "a",
                title: rich("Page A"),
                parentType: "page",
                parentId: "root",
              }),
            ]),
          ]),
      },
    });
    renderPageSwitcher("/p/a");
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() =>
      expect(screen.getByTestId("production-editor").getAttribute("data-breadcrumb-text")).toBe(
        "Root\nPage A",
      ),
    );
    expect(treeCalls(stub)).toHaveLength(1);

    fireEvent.click(screen.getByRole("link", { name: "Go to B" }));
    const nextInput = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    await waitFor(() => expect(nextInput.value).toBe("Page B"));
    await waitFor(() =>
      expect(screen.getByTestId("production-editor").getAttribute("data-breadcrumb-text")).toBe(""),
    );
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(2));
  });
});

describe("trashed page shell", () => {
  it("shows the trash banner, disables the title and omits the editor", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({
            title: rich("In trash"),
            inTrash: true,
            trashedAt: "2026-12-22T12:00:00.000Z",
          }),
      },
    });
    renderPage();
    expect(await screen.findByText("This page is in Trash")).toBeDefined();
    const input = screen.getByRole("textbox", { name: "Page title" }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(screen.queryByTestId("production-editor")).toBeNull();
  });
});

describe("page title editing", () => {
  it("saves on blur with only the title and adopts the returned page", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Hello") }),
        "PATCH /api/pages/abc-123": () => pageResponse({ title: rich("Server title") }),
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Client title" } });
    fireEvent.blur(input);

    await waitFor(() => expect(patchCalls(stub)).toHaveLength(1));
    const call = patchCalls(stub)[0];
    expect(call?.body).toEqual({ title: "Client title" });
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.credentials).toBe("same-origin");
    expect(call?.headers.authorization).toBeUndefined();
    expect(await screen.findByText("Saved")).toBeDefined();
    await waitFor(() => expect(input.value).toBe("Server title"));
    await waitFor(() => expect(document.title).toBe("Server title"));
  });

  it("saves on Enter and ignores composing Enter", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Hello") }),
        "PATCH /api/pages/abc-123": () => pageResponse({ title: rich("Entered") }),
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "Composing" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(patchCalls(stub)).toHaveLength(0);

    fireEvent.change(input, { target: { value: "Entered" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(patchCalls(stub)).toHaveLength(1));
    expect(patchCalls(stub)[0]?.body).toEqual({ title: "Entered" });
    expect(await screen.findByText("Saved")).toBeDefined();
  });

  it("does not save unchanged titles or after Escape", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Hello") }),
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;

    fireEvent.blur(input);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.change(input, { target: { value: "Temporary" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("Hello");
    fireEvent.blur(input);
    expect(patchCalls(stub)).toHaveLength(0);
  });

  it("preserves whitespace and allows saving an empty title", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Hello") }),
        "PATCH /api/pages/abc-123": (call) => {
          const body = call.body as { title?: string } | null;
          return pageResponse({ title: rich(body?.title ?? "") });
        },
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "  padded  " } });
    fireEvent.blur(input);
    await waitFor(() => expect(patchCalls(stub)).toHaveLength(1));
    expect(patchCalls(stub)[0]?.body).toEqual({ title: "  padded  " });
    expect(await screen.findByText("Saved")).toBeDefined();

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await waitFor(() => expect(patchCalls(stub)).toHaveLength(2));
    expect(patchCalls(stub)[1]?.body).toEqual({ title: "" });
    await waitFor(() => expect(screen.getByText("Saved")).toBeDefined());
  });
});

describe("page title save failures and concurrency", () => {
  it("shows a safe save alert on 403, keeps the draft and recovers on retry", async () => {
    let failing = true;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Hello") }),
        "PATCH /api/pages/abc-123": () => {
          if (failing)
            return standardError(403, "restricted_resource", "You do not have permission.");
          return pageResponse({ title: rich("Denied edit") });
        },
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Denied edit" } });
    fireEvent.blur(input);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You do not have permission.");
    expect(input.value).toBe("Denied edit");
    expect(screen.queryByText("Saved")).toBeNull();

    failing = false;
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("Saved")).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(input.value).toBe("Denied edit");
    expect(patchCalls(stub)).toHaveLength(2);
  });

  it("shows a fixed safe save alert on network rejection without raw details", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Hello") }),
        "PATCH /api/pages/abc-123": () => {
          throw new TypeError("raw network secret sql");
        },
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Changed" } });
    fireEvent.blur(input);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not reach the server.");
    expect(alert.textContent).not.toContain("raw network secret");
    expect(input.value).toBe("Changed");
    expect(screen.queryByText("Saved")).toBeNull();
  });

  it("serializes rapid saves and sends the latest queued title after the first resolves", async () => {
    const first = deferred<Response>();
    let patchCount = 0;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Start") }),
        "PATCH /api/pages/abc-123": (call) => {
          patchCount += 1;
          if (patchCount === 1) return first.promise;
          const body = call.body as { title?: string } | null;
          return pageResponse({ title: rich(body?.title ?? "") });
        },
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "First" } });
    fireEvent.blur(input);
    expect(screen.getByText("Saving…")).toBeDefined();
    expect(patchCalls(stub)).toHaveLength(1);

    fireEvent.change(input, { target: { value: "Second" } });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: "Third" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(patchCalls(stub)).toHaveLength(1);

    await act(async () => {
      first.resolve(pageResponse({ title: rich("First") }));
    });
    await waitFor(() => expect(patchCalls(stub)).toHaveLength(2));
    expect(patchCalls(stub)[1]?.body).toEqual({ title: "Third" });
    expect(input.value).toBe("Third");
    expect(await screen.findByText("Saved")).toBeDefined();
    expect(input.value).toBe("Third");
  });

  it("aborts an in-flight save on unmount and ignores the late result", async () => {
    const pendingSave = deferred<Response>();
    let saveSignal: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Hello") }),
        "PATCH /api/pages/abc-123": (call) => {
          saveSignal = call.signal;
          return pendingSave.promise;
        },
      },
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const view = renderPage();
      const input = (await screen.findByRole("textbox", {
        name: "Page title",
      })) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "Changed" } });
      fireEvent.blur(input);
      await waitFor(() => expect(saveSignal).toBeDefined());
      expect(saveSignal?.aborted).toBe(false);

      view.unmount();
      expect(saveSignal?.aborted).toBe(true);
      await act(async () => {
        pendingSave.resolve(pageResponse({ title: rich("Changed") }));
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("aborts an in-flight save on page id change and ignores the late result", async () => {
    const pendingSave = deferred<Response>();
    let saveSignal: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/pages/a": () => pageResponse({ id: "a", title: rich("Page A") }),
        "GET /api/pages/b": () => pageResponse({ id: "b", title: rich("Page B") }),
        "PATCH /api/pages/a": (call) => {
          saveSignal = call.signal;
          return pendingSave.promise;
        },
      },
    });
    renderPageSwitcher("/p/a");
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(input.value).toBe("Page A");
    fireEvent.change(input, { target: { value: "Page A edit" } });
    fireEvent.blur(input);
    await waitFor(() => expect(saveSignal).toBeDefined());
    expect(saveSignal?.aborted).toBe(false);

    fireEvent.click(screen.getByRole("link", { name: "Go to B" }));
    const nextInput = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    await waitFor(() => expect(nextInput.value).toBe("Page B"));
    expect(saveSignal?.aborted).toBe(true);

    await act(async () => {
      pendingSave.resolve(pageResponse({ id: "a", title: rich("Page A edit") }));
    });
    await waitFor(() => expect(nextInput.value).toBe("Page B"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores a stale queued title when the latest draft matches the saved response", async () => {
    const first = deferred<Response>();
    let patchCount = 0;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Start") }),
        "PATCH /api/pages/abc-123": (call) => {
          patchCount += 1;
          if (patchCount === 1) return first.promise;
          const body = call.body as { title?: string } | null;
          return pageResponse({ title: rich(body?.title ?? "") });
        },
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "First" } });
    fireEvent.blur(input);
    expect(patchCalls(stub)).toHaveLength(1);
    expect(patchCalls(stub)[0]?.body).toEqual({ title: "First" });

    fireEvent.change(input, { target: { value: "Second" } });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: "First" } });
    expect(patchCalls(stub)).toHaveLength(1);

    await act(async () => {
      first.resolve(pageResponse({ title: rich("First") }));
    });
    await waitFor(() => expect(screen.getByText("Saved")).toBeDefined());
    expect(patchCalls(stub)).toHaveLength(1);
    expect(input.value).toBe("First");
  });

  it("does not queue an Escape-reverted title during a pending save", async () => {
    const first = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Start") }),
        "PATCH /api/pages/abc-123": () => first.promise,
      },
    });
    const priorTitle = document.title;
    try {
      renderPage();
      const input = (await screen.findByRole("textbox", {
        name: "Page title",
      })) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "First" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(patchCalls(stub)).toHaveLength(1);
      expect(patchCalls(stub)[0]?.body).toEqual({ title: "First" });

      fireEvent.keyDown(input, { key: "Escape" });
      expect(input.value).toBe("Start");
      fireEvent.blur(input);
      expect(patchCalls(stub)).toHaveLength(1);

      await act(async () => {
        first.resolve(pageResponse({ title: rich("First") }));
      });
      await waitFor(() => expect(document.title).toBe("First"));
      expect(patchCalls(stub)).toHaveLength(1);
      expect(input.value).toBe("Start");
      expect(screen.queryByText("Saved")).toBeNull();
      expect(screen.queryByText("Saving…")).toBeNull();
    } finally {
      document.title = priorTitle;
    }
  });

  it("preserves a draft typed during an in-flight save without showing Saved", async () => {
    const first = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Start") }),
        "PATCH /api/pages/abc-123": () => first.promise,
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "First" } });
    fireEvent.blur(input);
    expect(patchCalls(stub)).toHaveLength(1);
    expect(screen.getByText("Saving…")).toBeDefined();

    fireEvent.change(input, { target: { value: "Second" } });
    expect(input.value).toBe("Second");
    await act(async () => {
      first.resolve(pageResponse({ title: rich("First") }));
    });
    await waitFor(() => expect(screen.queryByText("Saving…")).toBeNull());
    expect(input.value).toBe("Second");
    expect(screen.queryByText("Saved")).toBeNull();
    expect(patchCalls(stub)).toHaveLength(1);
  });

  it("sends one save for a duplicate Enter and blur and adopts the normalized title", async () => {
    const first = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Start") }),
        "PATCH /api/pages/abc-123": () => first.promise,
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "  Mixed  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);
    expect(patchCalls(stub)).toHaveLength(1);
    expect(patchCalls(stub)[0]?.body).toEqual({ title: "  Mixed  " });

    await act(async () => {
      first.resolve(pageResponse({ title: rich("Mixed") }));
    });
    await waitFor(() => expect(screen.getByText("Saved")).toBeDefined());
    await waitFor(() => expect(input.value).toBe("Mixed"));
    expect(patchCalls(stub)).toHaveLength(1);
  });
});

describe("page shell document title and icon metadata", () => {
  it("restores document.title across page-id navigation and unmount", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/a": () => pageResponse({ id: "a", title: rich("Page A") }),
        "GET /api/pages/b": () => pageResponse({ id: "b", title: rich("Page B") }),
      },
    });
    const priorTitle = document.title;
    document.title = "Original title";
    try {
      const view = renderPageSwitcher("/p/a");
      const input = (await screen.findByRole("textbox", {
        name: "Page title",
      })) as HTMLInputElement;
      expect(input.value).toBe("Page A");
      await waitFor(() => expect(document.title).toBe("Page A"));

      fireEvent.click(screen.getByRole("link", { name: "Go to B" }));
      const nextInput = (await screen.findByRole("textbox", {
        name: "Page title",
      })) as HTMLInputElement;
      await waitFor(() => expect(nextInput.value).toBe("Page B"));
      await waitFor(() => expect(document.title).toBe("Page B"));

      view.unmount();
      expect(document.title).toBe("Original title");
    } finally {
      document.title = priorTitle;
    }
  });

  it("ignores malformed and legacy icon values", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({
            title: rich("Object icon"),
            icon: { bad: true } as unknown as PageSummary["icon"],
          }),
      },
    });
    const first = renderPage();
    const firstInput = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    expect(firstInput.value).toBe("Object icon");
    expect(screen.queryByText("[object Object]")).toBeNull();
    first.unmount();

    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({
            title: rich("Array icon"),
            icon: ["x"] as unknown as PageSummary["icon"],
          }),
      },
    });
    const second = renderPage();
    const secondInput = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    expect(secondInput.value).toBe("Array icon");
    expect(screen.queryByText(/\[object/)).toBeNull();
    second.unmount();

    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({
            title: rich("Legacy icon"),
            icon: "📄" as unknown as PageSummary["icon"],
          }),
      },
    });
    renderPage();
    const thirdInput = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    expect(thirdInput.value).toBe("Legacy icon");
    expect(screen.queryByText("📄")).toBeNull();
  });
});

describe("page shell load failures and races", () => {
  it("shows the not-found view for a 404 and handles malformed page ids safely", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/missing-1": () => standardError(404, "object_not_found", "Page not found."),
      },
    });
    const view = renderPage("/p/missing-1");
    expect(await screen.findByRole("heading", { name: "Page not found", level: 1 })).toBeDefined();
    const homeLink = screen.getByRole("link", { name: "Go to Home" });
    expect(homeLink.getAttribute("href")).toBe("/");
    expect(screen.queryByRole("textbox", { name: "Page title" })).toBeNull();
    expect(getCalls(stub, "missing-1")).toHaveLength(1);
    view.unmount();

    const malformed = stubAppFetch({
      overrides: {
        "GET /api/pages/100%25": () => standardError(404, "object_not_found", "Page not found."),
      },
    });
    renderPage("/p/100%");
    expect(await screen.findByRole("heading", { name: "Page not found", level: 1 })).toBeDefined();
    expect(getCalls(malformed, "100%25")).toHaveLength(1);
  });

  it("shows a safe retryable alert for a non-404 load failure", async () => {
    let failing = true;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => {
          if (failing)
            return standardError(403, "restricted_resource", "You do not have permission.");
          return pageResponse({ title: rich("Recovered") });
        },
      },
    });
    renderPage();
    expect(
      await screen.findByRole("heading", { name: "Could not load page", level: 1 }),
    ).toBeDefined();
    expect(screen.getByRole("alert").textContent).toBe("You do not have permission.");

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(input.value).toBe("Recovered");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(getCalls(stub)).toHaveLength(2);
  });

  it("shows a fixed safe message for a network load failure", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => {
          throw new TypeError("raw network secret sql");
        },
      },
    });
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not reach the server.");
    expect(alert.textContent).not.toContain("raw network secret");
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  it("aborts a pending load on page id change and ignores the late response", async () => {
    const pendingA = deferred<Response>();
    let signalA: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/pages/a": (call) => {
          signalA = call.signal;
          return pendingA.promise;
        },
        "GET /api/pages/b": () => pageResponse({ id: "b", title: rich("Page B") }),
      },
    });
    renderPageSwitcher("/p/a");
    expect(screen.getByText("Loading page…")).toBeDefined();
    await waitFor(() => expect(signalA).toBeDefined());
    expect(signalA?.aborted).toBe(false);

    fireEvent.click(screen.getByRole("link", { name: "Go to B" }));
    await waitFor(() => expect(signalA?.aborted).toBe(true));
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(input.value).toBe("Page B");

    await act(async () => {
      pendingA.resolve(pageResponse({ id: "a", title: rich("Page A") }));
    });
    await waitFor(() => expect(input.value).toBe("Page B"));
  });

  it("aborts a pending load on unmount without state-update warnings", async () => {
    let captured: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": (call) => {
          captured = call.signal;
          return new Promise<Response>((_resolve, reject) => {
            call.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        },
      },
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const view = renderPage();
      await waitFor(() => expect(captured).toBeDefined());
      expect(captured?.aborted).toBe(false);
      view.unmount();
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

describe("page options menu", () => {
  it("opens and closes the accessible options dialog via button, Escape and outside click", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ icon: { type: "emoji", emoji: "📄" } }),
      },
    });
    renderPage();
    const toggle = await screen.findByRole("button", { name: "Page options" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-haspopup")).toBe("dialog");
    expect(screen.queryByRole("dialog", { name: "Page options" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const dialog = screen.getByRole("dialog", { name: "Page options" });
    expect(dialog).toBeDefined();
    const emojiInput = screen.getByLabelText("Emoji") as HTMLInputElement;
    expect(emojiInput.value).toBe("📄");
    expect(emojiInput.maxLength).toBe(32);
    expect(screen.getByLabelText("Upload cover").getAttribute("accept")).toBe("image/*");
    expect(screen.getByRole("checkbox", { name: "Full width" })).toBeDefined();
    expect(screen.getByRole("checkbox", { name: "Small text" })).toBeDefined();
    const font = screen.getByRole("combobox", { name: "Font" }) as HTMLSelectElement;
    expect(font.value).toBe("default");

    fireEvent.mouseDown(dialog);
    expect(screen.getByRole("dialog", { name: "Page options" })).toBeDefined();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog", { name: "Page options" })).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByRole("dialog", { name: "Page options" })).toBeDefined();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog", { name: "Page options" })).toBeNull();

    fireEvent.click(toggle);
    fireEvent.mouseDown(toggle);
    expect(screen.getByRole("dialog", { name: "Page options" })).toBeDefined();
    fireEvent.click(toggle);
    expect(screen.queryByRole("dialog", { name: "Page options" })).toBeNull();
  });

  it("sets and removes canonical icons with exact PATCH bodies", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ icon: { type: "emoji", emoji: "📄" } }),
        "PATCH /api/pages/abc-123": (call) => {
          const body = call.body as { icon?: PageSummary["icon"] } | null;
          return pageResponse({ icon: body?.icon ?? null });
        },
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const input = screen.getByLabelText("Emoji") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "  🚀  " } });
    fireEvent.click(screen.getByRole("button", { name: "Set icon" }));
    await waitFor(() =>
      expect(patchBodies(stub)).toEqual([{ icon: { type: "emoji", emoji: "🚀" } }]),
    );
    await waitFor(() => expect(input.value).toBe("🚀"));
    expect(screen.getByText("🚀")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Remove icon" }));
    await waitFor(() => expect(patchBodies(stub)).toHaveLength(2));
    expect(patchBodies(stub)[1]).toEqual({ icon: null });
    await waitFor(() => expect(screen.queryByText("🚀")).toBeNull());
    expect(input.value).toBe("");
  });

  it("rejects empty and oversized emoji input without a request", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({}),
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const input = screen.getByLabelText("Emoji") as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: "Set icon" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Enter a valid emoji of 1 to 32 characters.");
    expect(patchCalls(stub)).toHaveLength(0);

    fireEvent.change(input, { target: { value: "a".repeat(33) } });
    fireEvent.click(screen.getByRole("button", { name: "Set icon" }));
    await waitFor(() => expect(patchCalls(stub)).toHaveLength(0));
    expect(screen.getByRole("alert").textContent).toBe(
      "Enter a valid emoji of 1 to 32 characters.",
    );
  });

  it("uploads an image cover through the file client and PATCHes the canonical cover", async () => {
    const upload = deferred<Response>();
    const patch = deferred<Response>();
    const file = new File(["png-bytes"], "cover.png", { type: "image/png" });
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ cover: null }),
        "POST /api/files": () => upload.promise,
        "PATCH /api/pages/abc-123": () => patch.promise,
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const fileInput = screen.getByLabelText("Upload cover") as HTMLInputElement;
    selectFile(fileInput, [file]);
    expect(fileInput.value).toBe("");
    expect(await screen.findByText("Uploading cover…")).toBeDefined();
    await waitFor(() =>
      expect(stub.calls.some((call) => call.method === "POST" && call.path === "/api/files")).toBe(
        true,
      ),
    );
    const uploadCall = stub.calls.find(
      (call) => call.method === "POST" && call.path === "/api/files",
    );
    expect(uploadCall?.search).toBe("?name=cover.png&pageId=abc-123");
    expect(uploadCall?.body).toBe(file);
    expect(uploadCall?.credentials).toBe("same-origin");
    expect(uploadCall?.headers["content-type"]).toBe("image/png");

    for (const control of [
      screen.getByLabelText("Emoji"),
      screen.getByRole("button", { name: "Set icon" }),
      screen.getByRole("button", { name: "Remove icon" }),
      fileInput,
      screen.getByRole("button", { name: "Remove cover" }),
      screen.getByRole("checkbox", { name: "Full width" }),
      screen.getByRole("checkbox", { name: "Small text" }),
      screen.getByRole("combobox", { name: "Font" }),
    ]) {
      expect((control as HTMLInputElement).disabled).toBe(true);
    }
    expect(screen.getByRole("button", { name: "Page options" }).hasAttribute("disabled")).toBe(
      false,
    );

    await act(async () => {
      upload.resolve(fileResponse());
    });
    await waitFor(() => expect(patchCalls(stub)).toHaveLength(1));
    expect(patchCalls(stub)[0]?.body).toEqual({
      cover: { type: "file", fileId: "file-1", url: "/api/files/file-1" },
    });
    expect(screen.getByText("Uploading cover…")).toBeDefined();

    await act(async () => {
      patch.resolve(
        pageResponse({ cover: { type: "file", fileId: "file-1", url: "/api/files/file-1" } }),
      );
    });
    const image = await screen.findByRole("img", { name: "Page cover" });
    expect(image.getAttribute("src")).toBe("/api/files/file-1");
    await waitFor(() => expect(screen.queryByText("Uploading cover…")).toBeNull());
    expect((screen.getByLabelText("Emoji") as HTMLInputElement).disabled).toBe(false);
  });

  it("rejects non-image cover files without upload or PATCH", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({}),
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const fileInput = screen.getByLabelText("Upload cover") as HTMLInputElement;
    selectFile(fileInput, [new File(["text"], "notes.txt", { type: "text/plain" })]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Choose an image file for the cover.");
    expect(fileInput.value).toBe("");
    expect(stub.calls.some((call) => call.path === "/api/files")).toBe(false);
    expect(patchCalls(stub)).toHaveLength(0);

    selectFile(fileInput, [new File(["x"], "unknown", { type: "" })]);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("Choose an image file for the cover."),
    );
    expect(stub.calls.some((call) => call.path === "/api/files")).toBe(false);
    expect(patchCalls(stub)).toHaveLength(0);
  });

  it("keeps the previous cover and shows safe alerts on upload and PATCH failures", async () => {
    const previousCover = { type: "file", fileId: "old", url: "/api/files/old" };
    let mode: "upload" | "patch" = "upload";
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ cover: previousCover }),
        "POST /api/files": () => {
          if (mode === "upload") throw new TypeError("raw upload secret");
          return fileResponse({ id: "file-2" });
        },
        "PATCH /api/pages/abc-123": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    renderPage();
    const initialImage = await screen.findByRole("img", { name: "Page cover" });
    expect(initialImage.getAttribute("src")).toBe("/api/files/old");
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const fileInput = screen.getByLabelText("Upload cover") as HTMLInputElement;

    selectFile(fileInput, [new File(["x"], "cover.png", { type: "image/png" })]);
    const uploadAlert = await screen.findByRole("alert");
    expect(uploadAlert.textContent).toContain("Could not reach the server.");
    expect(uploadAlert.textContent).not.toContain("raw upload secret");
    expect(screen.getByRole("img", { name: "Page cover" }).getAttribute("src")).toBe(
      "/api/files/old",
    );
    await waitFor(() => expect(fileInput.disabled).toBe(false));

    mode = "patch";
    selectFile(fileInput, [new File(["x"], "cover.png", { type: "image/png" })]);
    await waitFor(() => expect(patchCalls(stub)).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("You do not have permission."),
    );
    expect(screen.getByRole("img", { name: "Page cover" }).getAttribute("src")).toBe(
      "/api/files/old",
    );
  });

  it("removes the cover with { cover: null }", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({ cover: { type: "file", fileId: "old", url: "/api/files/old" } }),
        "PATCH /api/pages/abc-123": (call) => {
          const body = call.body as { cover?: PageSummary["cover"] } | null;
          return pageResponse({ cover: body?.cover ?? null });
        },
      },
    });
    renderPage();
    await screen.findByRole("img", { name: "Page cover" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove cover" }));
    await waitFor(() => expect(patchBodies(stub)).toEqual([{ cover: null }]));
    await waitFor(() => expect(screen.queryByRole("img", { name: "Page cover" })).toBeNull());
  });

  it("sends merged properties for full width, small text and font changes and applies classes", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({
            properties: { custom: "keep", nested: { n: 1 }, fullWidth: true, font: "serif" },
          }),
        "PATCH /api/pages/abc-123": (call) => {
          const body = call.body as { properties?: Record<string, unknown> } | null;
          return pageResponse({ properties: body?.properties ?? {} });
        },
      },
    });
    const view = renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    const article = view.container.querySelector("article");
    const content = screen.getByTestId("page-editor-slot");
    expect(article?.className).toMatch(/fullWidth/);
    expect(article?.className).toMatch(/fontSerif/);
    expect(content.className).toMatch(/fullWidth/);
    expect(content.className).toMatch(/fontSerif/);

    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const fullWidth = screen.getByRole("checkbox", { name: "Full width" }) as HTMLInputElement;
    expect(fullWidth.checked).toBe(true);
    const smallText = screen.getByRole("checkbox", { name: "Small text" }) as HTMLInputElement;
    fireEvent.click(smallText);
    await waitFor(() =>
      expect(patchBodies(stub)).toEqual([
        {
          properties: {
            custom: "keep",
            nested: { n: 1 },
            fullWidth: true,
            smallText: true,
            font: "serif",
          },
        },
      ]),
    );
    await waitFor(() => expect(smallText.checked).toBe(true));
    expect(article?.className).toMatch(/smallText/);
    expect(content.className).toMatch(/smallText/);

    fireEvent.change(screen.getByRole("combobox", { name: "Font" }), {
      target: { value: "mono" },
    });
    await waitFor(() => expect(patchBodies(stub)).toHaveLength(2));
    expect(patchBodies(stub)[1]).toEqual({
      properties: {
        custom: "keep",
        nested: { n: 1 },
        fullWidth: true,
        smallText: true,
        font: "mono",
      },
    });
    await waitFor(() => expect(content.className).toMatch(/fontMono/));

    fireEvent.click(fullWidth);
    await waitFor(() => expect(patchBodies(stub)).toHaveLength(3));
    expect(patchBodies(stub)[2]).toEqual({
      properties: {
        custom: "keep",
        nested: { n: 1 },
        fullWidth: false,
        smallText: true,
        font: "mono",
      },
    });
    await waitFor(() => expect(fullWidth.checked).toBe(false));
    expect(article?.className).not.toMatch(/fullWidth/);
  });

  it("renders safe defaults for invalid stored options", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({ properties: { fullWidth: "yes", smallText: 1, font: "comic" } }),
      },
    });
    const view = renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    const article = view.container.querySelector("article");
    const content = screen.getByTestId("page-editor-slot");
    expect(article?.className).toMatch(/fontDefault/);
    expect(article?.className).not.toMatch(/fullWidth/);
    expect(article?.className).not.toMatch(/smallText/);
    expect(content.className).toMatch(/fontDefault/);
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    expect((screen.getByRole("checkbox", { name: "Full width" }) as HTMLInputElement).checked).toBe(
      false,
    );
    expect((screen.getByRole("checkbox", { name: "Small text" }) as HTMLInputElement).checked).toBe(
      false,
    );
    expect((screen.getByRole("combobox", { name: "Font" }) as HTMLSelectElement).value).toBe(
      "default",
    );
  });

  it("shows a safe alert and keeps prior UI state when an options PATCH fails", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ properties: {} }),
        "PATCH /api/pages/abc-123": () =>
          standardError(403, "restricted_resource", "You do not have permission."),
      },
    });
    const view = renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const fullWidth = screen.getByRole("checkbox", { name: "Full width" }) as HTMLInputElement;
    fireEvent.click(fullWidth);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You do not have permission.");
    expect(fullWidth.checked).toBe(false);
    expect(view.container.querySelector("article")?.className).not.toMatch(/fullWidth/);
    expect(fullWidth.disabled).toBe(false);
    expect((screen.getByRole("combobox", { name: "Font" }) as HTMLSelectElement).disabled).toBe(
      false,
    );
  });

  it("maps options PATCH network failures to a safe alert without raw details", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ properties: {} }),
        "PATCH /api/pages/abc-123": () => {
          throw new TypeError("raw options secret");
        },
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Small text" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not reach the server.");
    expect(alert.textContent).not.toContain("raw options secret");
  });

  it("disables metadata controls while an options PATCH is pending and applies the response", async () => {
    const pending = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ properties: {} }),
        "PATCH /api/pages/abc-123": () => pending.promise,
      },
    });
    const view = renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const fullWidth = screen.getByRole("checkbox", { name: "Full width" }) as HTMLInputElement;
    fireEvent.click(fullWidth);
    await waitFor(() => expect(patchCalls(stub)).toHaveLength(1));
    expect(patchCalls(stub)[0]?.body).toEqual({
      properties: { fullWidth: true, smallText: false, font: "default" },
    });
    for (const control of [
      screen.getByLabelText("Emoji"),
      screen.getByRole("button", { name: "Set icon" }),
      screen.getByRole("button", { name: "Remove icon" }),
      screen.getByLabelText("Upload cover"),
      screen.getByRole("button", { name: "Remove cover" }),
      fullWidth,
      screen.getByRole("checkbox", { name: "Small text" }),
      screen.getByRole("combobox", { name: "Font" }),
    ]) {
      expect((control as HTMLInputElement).disabled).toBe(true);
    }
    expect(screen.getByRole("button", { name: "Page options" }).hasAttribute("disabled")).toBe(
      false,
    );

    await act(async () => {
      pending.resolve(
        pageResponse({ properties: { fullWidth: true, smallText: false, font: "default" } }),
      );
    });
    await waitFor(() => expect(fullWidth.checked).toBe(true));
    await waitFor(() => expect(fullWidth.disabled).toBe(false));
    await waitFor(() =>
      expect(view.container.querySelector("article")?.className).toMatch(/fullWidth/),
    );
    expect(screen.getByTestId("page-editor-slot").className).toMatch(/fullWidth/);
  });

  it("keeps title saves limited to the title field after options changes", async () => {
    let storedProperties: Record<string, unknown> = {};
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({ title: rich("Hello"), properties: storedProperties }),
        "PATCH /api/pages/abc-123": (call) => {
          const body = call.body as {
            title?: string;
            properties?: Record<string, unknown>;
          } | null;
          if (body?.properties !== undefined) {
            storedProperties = body.properties;
            return pageResponse({ title: rich("Hello"), properties: storedProperties });
          }
          const title = body?.title ?? "";
          return pageResponse({ title: rich(title), properties: storedProperties });
        },
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Small text" }));
    await waitFor(() => expect(patchBodies(stub)).toHaveLength(1));
    fireEvent.change(input, { target: { value: "Changed" } });
    fireEvent.blur(input);
    await waitFor(() => expect(patchBodies(stub)).toHaveLength(2));
    expect(patchBodies(stub)[1]).toEqual({ title: "Changed" });
    expect(storedProperties).toEqual({ fullWidth: false, smallText: true, font: "default" });
  });

  it("aborts an in-flight metadata PATCH on page change and ignores the late result", async () => {
    const pendingPatch = deferred<Response>();
    let patchSignal: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/pages/a": () => pageResponse({ id: "a", title: rich("Page A") }),
        "GET /api/pages/b": () => pageResponse({ id: "b", title: rich("Page B") }),
        "PATCH /api/pages/a": (call) => {
          patchSignal = call.signal;
          return pendingPatch.promise;
        },
      },
    });
    renderPageSwitcher("/p/a");
    await screen.findByRole("textbox", { name: "Page title" });
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    fireEvent.change(screen.getByLabelText("Emoji"), { target: { value: "🚀" } });
    fireEvent.click(screen.getByRole("button", { name: "Set icon" }));
    await waitFor(() => expect(patchSignal).toBeDefined());
    expect(patchSignal?.aborted).toBe(false);

    fireEvent.click(screen.getByRole("link", { name: "Go to B" }));
    const nextInput = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    await waitFor(() => expect(nextInput.value).toBe("Page B"));
    expect(patchSignal?.aborted).toBe(true);

    await act(async () => {
      pendingPatch.resolve(pageResponse({ id: "a", icon: { type: "emoji", emoji: "🚀" } }));
    });
    await waitFor(() => expect(nextInput.value).toBe("Page B"));
    expect(screen.queryByText("🚀")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("aborts an in-flight metadata PATCH on unmount without state-update errors", async () => {
    const pendingPatch = deferred<Response>();
    let patchSignal: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Hello") }),
        "PATCH /api/pages/abc-123": (call) => {
          patchSignal = call.signal;
          return pendingPatch.promise;
        },
      },
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const view = renderPage();
      await screen.findByRole("textbox", { name: "Page title" });
      fireEvent.click(screen.getByRole("button", { name: "Page options" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Full width" }));
      await waitFor(() => expect(patchSignal).toBeDefined());
      expect(patchSignal?.aborted).toBe(false);

      view.unmount();
      expect(patchSignal?.aborted).toBe(true);
      await act(async () => {
        pendingPatch.resolve(pageResponse({ properties: { fullWidth: true } }));
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("Move to dialog", () => {
  function moveTree(): PageTreeNode[] {
    return [
      treeNode({ id: "root-1", title: rich("Root one") }, [
        treeNode(
          { id: "abc-123", parentType: "page", parentId: "root-1", title: rich("Current") },
          [
            treeNode({
              id: "grandchild",
              parentType: "page",
              parentId: "abc-123",
              title: rich("Grandchild"),
            }),
          ],
        ),
        treeNode(
          { id: "sibling", parentType: "page", parentId: "root-1", title: rich("Sibling") },
          [
            treeNode({
              id: "nephew",
              parentType: "page",
              parentId: "sibling",
              title: rich("Nephew"),
            }),
          ],
        ),
      ]),
      treeNode({ id: "root-2", title: rich("Root two") }),
    ];
  }

  async function openMoveDialog(): Promise<HTMLElement> {
    fireEvent.click(await screen.findByRole("button", { name: "Page options" }));
    fireEvent.click(screen.getByRole("button", { name: /^Move to/ }));
    return screen.getByRole("dialog", { name: "Move page" });
  }

  it("opens from page options, loads the tree and lists allowed destinations with nesting", async () => {
    let fetched = 0;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          fetched += 1;
          return treeResponse(moveTree());
        },
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() => expect(fetched).toBeGreaterThanOrEqual(1));
    const treeCallsBefore = treeCalls(stub).length;

    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const moveButton = screen.getByRole("button", { name: /^Move to/ });
    expect(moveButton.getAttribute("aria-haspopup")).toBe("dialog");
    fireEvent.click(moveButton);

    const dialog = screen.getByRole("dialog", { name: "Move page" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(screen.queryByRole("dialog", { name: "Page options" })).toBeNull();
    await waitFor(() => expect(treeCalls(stub).length).toBe(treeCallsBefore + 1));

    const radios = await screen.findAllByRole("radio");
    const names = radios.map((radio) => radio.closest("label")?.textContent?.trim());
    expect(names).toEqual(["Workspace root", "Root one", "Sibling", "Nephew", "Root two"]);
    expect(screen.queryByRole("radio", { name: "Current" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Grandchild" })).toBeNull();

    const labels = radios.map((radio) => radio.closest("label"));
    expect(labels[0]?.getAttribute("data-depth")).toBe("0");
    expect(labels[0]?.style.paddingLeft).toBe("0px");
    expect(labels[1]?.getAttribute("data-depth")).toBe("0");
    expect(labels[2]?.getAttribute("data-depth")).toBe("1");
    expect(labels[2]?.style.paddingLeft).toBe("16px");
    expect(labels[3]?.getAttribute("data-depth")).toBe("2");
    expect(labels[3]?.style.paddingLeft).toBe("32px");
    expect(labels[4]?.getAttribute("data-depth")).toBe("0");

    const moveAction = screen.getByRole("button", { name: "Move" }) as HTMLButtonElement;
    expect(moveAction.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect((radios[0] as HTMLInputElement).checked).toBe(false);
    fireEvent.click(radios[2] as HTMLElement);
    expect((radios[2] as HTMLInputElement).checked).toBe(true);
    expect(moveAction.disabled).toBe(false);
    expect(treeCalls(stub).at(-1)?.signal?.aborted).toBe(false);
  });

  it("sends a workspace-root move, adopts the response and preserves the title draft", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => treeResponse(moveTree()),
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Original") }),
        "POST /api/pages/abc-123/move": () =>
          pageResponse({
            title: rich("Original"),
            parentType: "workspace",
            parentId: null,
            icon: { type: "emoji", emoji: "🚀" },
          }),
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    await waitFor(() => expect(treeCalls(stub).length).toBeGreaterThanOrEqual(1));
    fireEvent.change(input, { target: { value: "Draft title" } });
    expect(input.value).toBe("Draft title");

    const dialog = await openMoveDialog();
    fireEvent.click(await screen.findByRole("radio", { name: "Workspace root" }));
    fireEvent.click(screen.getByRole("button", { name: "Move" }));

    await waitFor(() => expect(moveCalls(stub)).toHaveLength(1));
    const call = moveCalls(stub)[0];
    expect(call?.body).toEqual({ parentType: "workspace" });
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.credentials).toBe("same-origin");
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.signal?.aborted).toBe(false);

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.value).toBe("Draft title");
    expect(screen.getByText("🚀")).toBeDefined();
    expect(patchCalls(stub)).toHaveLength(0);
    expect(dialog.isConnected).toBe(false);
  });

  it("sends a nested page move with the selected parent id", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => treeResponse(moveTree()),
        "POST /api/pages/abc-123/move": () =>
          pageResponse({ parentType: "page", parentId: "sibling" }),
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() => expect(treeCalls(stub).length).toBeGreaterThanOrEqual(1));

    await openMoveDialog();
    fireEvent.click(await screen.findByRole("radio", { name: "Sibling" }));
    fireEvent.click(screen.getByRole("button", { name: "Move" }));

    await waitFor(() => expect(moveCalls(stub)).toHaveLength(1));
    expect(moveCalls(stub)[0]?.body).toEqual({ parentType: "page", parentId: "sibling" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull());
  });

  it("disables Move and Cancel while a move is pending and ignores repeat actions", async () => {
    const pending = deferred<Response>();
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => treeResponse(moveTree()),
        "POST /api/pages/abc-123/move": () => pending.promise,
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() => expect(treeCalls(stub).length).toBeGreaterThanOrEqual(1));

    await openMoveDialog();
    const rootRadio = (await screen.findByRole("radio", {
      name: "Workspace root",
    })) as HTMLInputElement;
    const moveButton = screen.getByRole("button", { name: "Move" }) as HTMLButtonElement;
    const cancelButton = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect(moveButton.disabled).toBe(true);
    expect(cancelButton.disabled).toBe(false);
    fireEvent.click(rootRadio);
    expect(moveButton.disabled).toBe(false);

    fireEvent.click(moveButton);
    await waitFor(() => expect(moveCalls(stub)).toHaveLength(1));
    expect(moveButton.disabled).toBe(true);
    expect(cancelButton.disabled).toBe(true);
    expect(rootRadio.closest("fieldset")?.hasAttribute("disabled")).toBe(true);
    expect(rootRadio.disabled).toBe(true);

    fireEvent.click(moveButton);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Move page" })).toBeDefined();
    expect(moveCalls(stub)).toHaveLength(1);

    await act(async () => {
      pending.resolve(pageResponse({ parentType: "workspace" }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull());
    expect(moveCalls(stub)).toHaveLength(1);
  });

  it("disables Move to for trashed pages without fetching destinations", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () =>
          pageResponse({
            title: rich("In trash"),
            inTrash: true,
            trashedAt: "2026-12-22T12:00:00.000Z",
          }),
        "GET /api/pages/tree": () => treeResponse(moveTree()),
      },
    });
    renderPage();
    expect(await screen.findByText("This page is in Trash")).toBeDefined();
    await screen.findByRole("textbox", { name: "Page title" });
    expect(treeCalls(stub)).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const moveButton = screen.getByRole("button", { name: /^Move to/ }) as HTMLButtonElement;
    expect(moveButton.disabled).toBe(true);
    fireEvent.click(moveButton);
    expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull();
    expect(treeCalls(stub)).toHaveLength(0);
  });

  it("shows a safe alert when the move tree fails to load", async () => {
    let calls = 0;
    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          calls += 1;
          if (calls === 1) return treeResponse(moveTree());
          throw new TypeError("raw tree secret");
        },
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(1));

    await openMoveDialog();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Could not reach the server. Check your connection and try again.",
    );
    expect(alert.textContent).not.toContain("raw tree secret");
    expect(document.body.textContent).not.toContain("raw tree secret");
    expect(screen.getByRole("dialog", { name: "Move page" })).toBeDefined();
    expect((screen.getByRole("button", { name: "Move" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull();
  });

  it("shows safe move failure alerts and keeps the dialog open for retry", async () => {
    let mode: "network" | "http" = "network";
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => treeResponse(moveTree()),
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Original") }),
        "POST /api/pages/abc-123/move": () => {
          if (mode === "network") throw new TypeError("raw move secret");
          return standardError(400, "validation_error", "Target parent page is not available.");
        },
      },
    });
    renderPage();
    const input = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    await waitFor(() => expect(treeCalls(stub).length).toBeGreaterThanOrEqual(1));

    await openMoveDialog();
    fireEvent.click(await screen.findByRole("radio", { name: "Workspace root" }));
    const moveButton = screen.getByRole("button", { name: "Move" }) as HTMLButtonElement;
    fireEvent.click(moveButton);

    let alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Could not reach the server. Check your connection and try again.",
    );
    expect(alert.textContent).not.toContain("raw move secret");
    expect(input.value).toBe("Original");
    expect(screen.getByRole("dialog", { name: "Move page" })).toBeDefined();
    await waitFor(() => expect(moveButton.disabled).toBe(false));
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    mode = "http";
    fireEvent.click(moveButton);
    await waitFor(() => expect(moveCalls(stub)).toHaveLength(2));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("Target parent page is not available."),
    );
    alert = screen.getByRole("alert");
    expect(alert.textContent).not.toContain("raw move secret");
    expect(screen.getByRole("dialog", { name: "Move page" })).toBeDefined();
    expect(input.value).toBe("Original");
  });

  it("closes with Escape and Cancel and aborts pending tree loads", async () => {
    const pendingTrees: Array<{
      resolve: (response: Response) => void;
      signal?: AbortSignal | null;
    }> = [];
    let callCount = 0;
    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": (call) => {
          callCount += 1;
          if (callCount === 1) return treeResponse(moveTree());
          let resolve!: (response: Response) => void;
          const promise = new Promise<Response>((res) => {
            resolve = res;
          });
          pendingTrees.push({ resolve, signal: call.signal });
          return promise;
        },
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() => expect(callCount).toBe(1));

    await openMoveDialog();
    await waitFor(() => expect(pendingTrees).toHaveLength(1));
    expect(screen.getByText("Loading pages…")).toBeDefined();
    expect(pendingTrees[0]?.signal?.aborted).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull();
    expect(pendingTrees[0]?.signal?.aborted).toBe(true);
    await act(async () => {
      pendingTrees[0]?.resolve(treeResponse(moveTree()));
    });
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Workspace root" })).toBeNull();

    await openMoveDialog();
    await waitFor(() => expect(pendingTrees).toHaveLength(2));
    expect(pendingTrees[1]?.signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull();
    expect(pendingTrees[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      pendingTrees[1]?.resolve(treeResponse(moveTree()));
    });
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull();
  });

  it("aborts a pending tree load on unmount without late state updates", async () => {
    const pendingTree = deferred<Response>();
    let treeCallCount = 0;
    let treeSignal: AbortSignal | null | undefined;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      stubAppFetch({
        overrides: {
          "GET /api/pages/tree": (call) => {
            treeCallCount += 1;
            if (treeCallCount === 1) return treeResponse(moveTree());
            treeSignal = call.signal;
            return pendingTree.promise;
          },
        },
      });
      const view = renderPage();
      await screen.findByRole("textbox", { name: "Page title" });
      await waitFor(() => expect(treeCallCount).toBe(1));
      await openMoveDialog();
      await waitFor(() => expect(treeSignal).toBeDefined());
      expect(treeSignal?.aborted).toBe(false);

      view.unmount();
      expect(treeSignal?.aborted).toBe(true);
      await act(async () => {
        pendingTree.resolve(treeResponse(moveTree()));
      });
      await act(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("aborts a pending move request on unmount without late state updates", async () => {
    const pendingMove = deferred<Response>();
    let moveSignal: AbortSignal | null | undefined;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const stub = stubAppFetch({
        overrides: {
          "GET /api/pages/tree": () => treeResponse(moveTree()),
          "POST /api/pages/abc-123/move": (call) => {
            moveSignal = call.signal;
            return pendingMove.promise;
          },
        },
      });
      const view = renderPage();
      await screen.findByRole("textbox", { name: "Page title" });
      await waitFor(() => expect(treeCalls(stub).length).toBeGreaterThanOrEqual(1));
      await openMoveDialog();
      fireEvent.click(await screen.findByRole("radio", { name: "Workspace root" }));
      fireEvent.click(screen.getByRole("button", { name: "Move" }));
      await waitFor(() => expect(moveSignal).toBeDefined());
      expect(moveSignal?.aborted).toBe(false);

      view.unmount();
      expect(moveSignal?.aborted).toBe(true);
      await act(async () => {
        pendingMove.resolve(pageResponse({}));
      });
      await act(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("ignores a stale tree response after closing and reopening the dialog", async () => {
    const deferredTrees: Array<ReturnType<typeof deferred<Response>>> = [];
    let calls = 0;
    stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          calls += 1;
          if (calls === 1) return treeResponse(moveTree());
          const next = deferred<Response>();
          deferredTrees.push(next);
          return next.promise;
        },
      },
    });
    renderPage();
    await screen.findByRole("textbox", { name: "Page title" });
    await waitFor(() => expect(calls).toBe(1));

    await openMoveDialog();
    await waitFor(() => expect(deferredTrees).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Move page" })).toBeNull();

    await openMoveDialog();
    await waitFor(() => expect(deferredTrees).toHaveLength(2));
    expect(screen.getByText("Loading pages…")).toBeDefined();
    await act(async () => {
      deferredTrees[0]?.resolve(
        treeResponse([treeNode({ id: "stale", title: rich("Stale destination") })]),
      );
    });
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(screen.queryByRole("radio", { name: "Stale destination" })).toBeNull();
    expect(screen.getByText("Loading pages…")).toBeDefined();

    await act(async () => {
      deferredTrees[1]?.resolve(treeResponse(moveTree()));
    });
    const radios = await screen.findAllByRole("radio");
    expect(radios.map((radio) => radio.closest("label")?.textContent?.trim())).toEqual([
      "Workspace root",
      "Root one",
      "Sibling",
      "Nephew",
      "Root two",
    ]);
  });
});

describe("auth-guarded routing via App", () => {
  it("redirects signed-out and setup-required visitors without fetching the page", async () => {
    const signedOut = stubAppFetch({ setupRequired: false, session: null });
    const first = renderApp(["/p/abc-123"]);
    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();
    await waitFor(() =>
      expect(signedOut.calls.some((call) => call.path === "/api/auth/me")).toBe(true),
    );
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(getCalls(signedOut)).toHaveLength(0);
    first.unmount();

    const setup = stubAppFetch({ setupRequired: true, session: null });
    renderApp(["/p/abc-123"]);
    expect(
      await screen.findByRole("heading", { name: "Set up your workspace", level: 1 }),
    ).toBeDefined();
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(getCalls(setup)).toHaveLength(0);
  });

  it("renders the page shell inside the signed-in app shell with no prototype calls or secrets", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/abc-123": () => pageResponse({ title: rich("Integrated") }),
      },
    });
    renderApp(["/p/abc-123"]);
    const input = (await screen.findByRole("textbox", { name: "Page title" })) as HTMLInputElement;
    expect(input.value).toBe("Integrated");
    expect(screen.getByTestId("page-editor-slot")).toBeDefined();
    expect(screen.getByTestId("production-editor").getAttribute("data-page-id")).toBe("abc-123");
    expect(screen.getByTestId("production-editor").getAttribute("data-user-name")).toBe(
      "Olivia Owner",
    );
    expect(screen.getByRole("banner")).toBeDefined();
    expect(screen.getByRole("complementary", { name: "Sidebar" })).toBeDefined();
    expect(screen.getByRole("main")).toBeDefined();
    await waitFor(() =>
      expect(stub.calls.some((call) => call.path === "/api/pages/tree")).toBe(true),
    );
    for (const call of stub.calls) {
      expect(call.path.startsWith("/api/prototype")).toBe(false);
      expect(call.path.startsWith("/prototype")).toBe(false);
    }
    // Visiting an active page records only its id in the non-secret `oo.recent`
    // list; no session, token or other secrets are stored by the web app.
    expect([
      ...Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)),
    ]).toEqual(["oo.recent"]);
    expect(JSON.parse(localStorage.getItem("oo.recent") ?? "null")).toContain("abc-123");
    expect(localStorage.getItem("oo.recent")).not.toContain("token");
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");
  });

  it("keeps prototype routes unguarded for signed-out visitors", async () => {
    stubAppFetch({ setupRequired: false, session: null });
    renderApp(["/prototype/editor"]);
    expect(await screen.findByText("Prototype editor")).toBeDefined();
  });
});
