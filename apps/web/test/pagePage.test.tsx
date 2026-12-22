// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import type { PageSummary } from "../src/api/pages.js";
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
          page: makePageSummary({ id: "abc-123", title: richParts("Hel", "lo"), icon: "📄" }),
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

  it("ignores non-string icon values", async () => {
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
    renderPage();
    const secondInput = (await screen.findByRole("textbox", {
      name: "Page title",
    })) as HTMLInputElement;
    expect(secondInput.value).toBe("Array icon");
    expect(screen.queryByText(/\[object/)).toBeNull();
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
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("oo_session");
  });

  it("keeps prototype routes unguarded for signed-out visitors", async () => {
    stubAppFetch({ setupRequired: false, session: null });
    renderApp(["/prototype/editor"]);
    expect(await screen.findByText("Prototype editor")).toBeDefined();
  });
});
