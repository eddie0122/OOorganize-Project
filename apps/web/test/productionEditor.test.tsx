// @vitest-environment happy-dom
import { WebSocketStatus } from "@hocuspocus/provider";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "../src/api/auth.js";
import { FileApiError, type FileSummary } from "../src/api/files.js";
import type { PageTreeNode } from "../src/api/pages.js";
import {
  collabDocumentName,
  collabUrl,
  editorUserFromAuth,
  flattenMentionPages,
  ProductionEditor,
} from "../src/live/ProductionEditor.js";
import { makePageSummary, type StubHandler, stubAppFetch, stubJsonResponse } from "./support.js";

const hoisted = vi.hoisted(() => {
  type Listener = (payload?: unknown) => void;

  class FakePageProvider {
    static instances: FakePageProvider[] = [];
    static failNext = false;
    readonly configuration: {
      name: string;
      document: { destroy: () => void };
      url: string;
      websocketProvider: { disconnect: ReturnType<typeof vi.fn> };
    };
    readonly awareness = { clientID: 123 };
    readonly #listeners = new Map<string, Set<Listener>>();
    destroyed = false;
    readonly on = vi.fn((event: string, listener: Listener) => {
      let set = this.#listeners.get(event);
      if (!set) {
        set = new Set();
        this.#listeners.set(event, set);
      }
      set.add(listener);
      return this;
    });
    readonly off = vi.fn((event: string, listener: Listener) => {
      this.#listeners.get(event)?.delete(listener);
      return this;
    });
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
    });

    constructor(configuration: {
      name: string;
      document: { destroy: () => void };
      url: string;
    }) {
      if (FakePageProvider.failNext) {
        FakePageProvider.failNext = false;
        throw new Error("raw constructor failure");
      }
      this.configuration = {
        ...configuration,
        websocketProvider: { disconnect: vi.fn() },
      };
      FakePageProvider.instances.push(this);
    }

    emit(event: string, payload?: unknown): void {
      for (const listener of [...(this.#listeners.get(event) ?? [])]) {
        listener(payload);
      }
    }

    listenerCount(event?: string): number {
      if (event !== undefined) return this.#listeners.get(event)?.size ?? 0;
      let total = 0;
      for (const set of this.#listeners.values()) total += set.size;
      return total;
    }
  }

  interface CapturedPageEditorProps {
    doc: { destroy: () => void };
    provider?: { awareness?: unknown };
    user: { name: string; color: string };
    uploadFile?: (file: File) => Promise<string>;
    mentionPages?: Array<{ id: string; title: string }>;
    breadcrumbText?: string;
  }

  const pageEditorProps: CapturedPageEditorProps[] = [];
  const repairs: Array<{ doc: unknown; stop: ReturnType<typeof vi.fn> }> = [];
  const uploadFileForPage = vi.fn();

  return { FakePageProvider, pageEditorProps, repairs, uploadFileForPage };
});

vi.mock("../src/live/PageProvider.js", () => ({
  PageProvider: hoisted.FakePageProvider,
}));

vi.mock("../src/editor/PageEditor.js", () => ({
  PageEditor: (props: {
    doc: { destroy: () => void };
    provider?: { awareness?: unknown };
    user: { name: string; color: string };
    uploadFile?: (file: File) => Promise<string>;
    mentionPages?: Array<{ id: string; title: string }>;
    breadcrumbText?: string;
  }) => {
    hoisted.pageEditorProps.push(props);
    return (
      <p
        data-testid="production-page-editor"
        data-user-name={props.user.name}
        data-breadcrumb-text={props.breadcrumbText ?? ""}
      >
        Editor {props.user.name}
      </p>
    );
  },
}));

vi.mock("../src/api/files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/files.js")>();
  return {
    ...actual,
    uploadFileForPage: hoisted.uploadFileForPage,
  };
});

vi.mock("@ooorganize/editor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ooorganize/editor")>();
  return {
    ...actual,
    installMergeRepair: (doc: Parameters<typeof actual.installMergeRepair>[0]) => {
      const stop = actual.installMergeRepair(doc);
      const wrapped = vi.fn(stop);
      hoisted.repairs.push({ doc, stop: wrapped });
      return wrapped;
    },
  };
});

const PAGE_ID = "AAAAAAAAAAAA4AAA8AAAAAAAAAAAAAAA";
const CANONICAL_PAGE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = { name: "Ada Lovelace", color: "#2563eb" };
const ISO_DATE = "2026-12-23T10:00:00.000Z";

function makeFileSummary(overrides: Partial<FileSummary> = {}): FileSummary {
  return {
    id: "file-1",
    workspaceId: "workspace-test",
    pageId: PAGE_ID,
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
    checksum: "checksum-abc",
    createdBy: "user-owner",
    createdAt: ISO_DATE,
    updatedAt: ISO_DATE,
    ...overrides,
  };
}

async function catchError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

function renderEditor(pageId = PAGE_ID) {
  return render(<ProductionEditor pageId={pageId} user={USER} />);
}

const pendingTreeHandler: StubHandler = () => new Promise<Response>(() => {});

function treeNode(id: string, title: string, overrides: Partial<PageTreeNode> = {}): PageTreeNode {
  const { children, ...rest } = overrides;
  return {
    ...makePageSummary({
      id,
      title: title.length > 0 ? [{ type: "text", text: { content: title, link: null } }] : [],
    }),
    ...rest,
    children: children ?? [],
  };
}

beforeEach(() => {
  stubAppFetch({ overrides: { "GET /api/pages/tree": pendingTreeHandler } });
});

function lastProvider() {
  const provider = hoisted.FakePageProvider.instances.at(-1);
  if (!provider) throw new Error("No PageProvider was created");
  return provider;
}

function lastEditorProps() {
  const props = hoisted.pageEditorProps.at(-1);
  if (!props) throw new Error("PageEditor was not rendered");
  return props;
}

afterEach(() => {
  cleanup();
  hoisted.FakePageProvider.failNext = false;
  for (const provider of hoisted.FakePageProvider.instances.splice(0)) {
    provider.destroy();
  }
  hoisted.pageEditorProps.length = 0;
  hoisted.repairs.length = 0;
  hoisted.uploadFileForPage.mockReset();
});

describe("ProductionEditor connection lifecycle", () => {
  it("shows Connecting… without an editor until synced, then mounts with doc, awareness and user", () => {
    renderEditor();
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
    expect(screen.queryByTestId("production-page-editor")).toBeNull();
    expect(hoisted.pageEditorProps).toHaveLength(0);

    const provider = lastProvider();
    expect(provider.configuration.name).toBe(CANONICAL_PAGE_ID);
    expect(provider.configuration.url).toBe(
      collabUrl(window.location.protocol, window.location.host),
    );
    expect(provider.configuration.url).not.toContain("token");
    expect(provider.configuration.url).not.toContain("prototype");

    act(() => {
      provider.emit("synced", { state: false });
      provider.emit("status", { status: WebSocketStatus.Connected });
    });
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
    expect(screen.queryByTestId("production-page-editor")).toBeNull();

    act(() => {
      provider.emit("synced", { state: true });
    });
    expect(screen.getByRole("status").textContent).toBe("Connected");
    expect(screen.getByTestId("production-page-editor")).toBeDefined();
    expect(screen.getByText("Editor Ada Lovelace")).toBeDefined();
    const props = lastEditorProps();
    expect(props.doc).toBe(provider.configuration.document);
    expect(props.user).toEqual(USER);
    expect(props.provider).toEqual({ awareness: provider.awareness });
  });

  it("keeps the editor mounted and shows Reconnecting… for transient status and close", () => {
    renderEditor();
    const provider = lastProvider();
    act(() => {
      provider.emit("synced", { state: true });
    });
    const firstProps = lastEditorProps();

    act(() => {
      provider.emit("status", { status: WebSocketStatus.Disconnected });
    });
    expect(screen.getByRole("status").textContent).toBe("Reconnecting…");
    expect(screen.getByTestId("production-page-editor")).toBeDefined();

    act(() => {
      provider.emit("close");
    });
    expect(screen.getByRole("status").textContent).toBe("Reconnecting…");
    expect(screen.getByTestId("production-page-editor")).toBeDefined();

    act(() => {
      provider.emit("status", { status: WebSocketStatus.Connected });
    });
    expect(screen.getByRole("status").textContent).toBe("Connected");
    expect(screen.getByTestId("production-page-editor")).toBeDefined();
    expect(lastEditorProps().doc).toBe(firstProps.doc);
  });
});

describe("ProductionEditor failures and retry", () => {
  it("shows a safe auth failure, disconnects and retries with a fresh doc and provider", () => {
    const view = renderEditor();
    const first = lastProvider();
    act(() => {
      first.emit("synced", { state: true });
    });
    const oldDoc = first.configuration.document;
    const oldDocDestroy = vi.spyOn(oldDoc, "destroy");

    act(() => {
      first.emit("authenticationFailed", new Error("raw server secret"));
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("You do not have access to this page, or it no longer exists.");
    expect(alert.textContent).not.toContain("raw server secret");
    expect(first.configuration.websocketProvider.disconnect).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("production-page-editor")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(oldDocDestroy).toHaveBeenCalledTimes(1);
    expect(hoisted.repairs[0]?.stop).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(hoisted.FakePageProvider.instances).toHaveLength(2);

    const second = lastProvider();
    expect(second.configuration.document).not.toBe(oldDoc);
    expect(second.configuration.name).toBe(CANONICAL_PAGE_ID);

    act(() => {
      first.emit("synced", { state: true });
    });
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
    expect(screen.queryByTestId("production-page-editor")).toBeNull();

    act(() => {
      second.emit("synced", { state: true });
    });
    expect(screen.getByRole("status").textContent).toBe("Connected");
    expect(lastEditorProps().doc).toBe(second.configuration.document);
    view.unmount();
  });

  it("shows a safe connection failure when the connection closes before the first sync", () => {
    renderEditor();
    const provider = lastProvider();
    act(() => {
      provider.emit("close");
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe(
      "Could not connect to the live editor. Check your connection and try again.",
    );
    expect(provider.configuration.websocketProvider.disconnect).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("production-page-editor")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  it("ignores synced and failure events after a failure has stopped the session", () => {
    renderEditor();
    const provider = lastProvider();
    act(() => {
      provider.emit("authenticationFailed");
      provider.emit("synced", { state: true });
      provider.emit("status", { status: WebSocketStatus.Connected });
      provider.emit("close");
    });
    expect(screen.getByRole("alert").textContent).toBe(
      "You do not have access to this page, or it no longer exists.",
    );
    expect(screen.queryByTestId("production-page-editor")).toBeNull();
  });
});

describe("ProductionEditor cleanup and page changes", () => {
  it("removes listeners, stops repair and destroys provider and doc on unmount", () => {
    const view = renderEditor();
    const provider = lastProvider();
    act(() => {
      provider.emit("synced", { state: true });
    });
    const doc = provider.configuration.document;
    const docDestroy = vi.spyOn(doc, "destroy");
    expect(hoisted.repairs).toHaveLength(1);

    view.unmount();
    expect(provider.off).toHaveBeenCalledWith("synced", expect.any(Function));
    expect(provider.off).toHaveBeenCalledWith("status", expect.any(Function));
    expect(provider.off).toHaveBeenCalledWith("close", expect.any(Function));
    expect(provider.off).toHaveBeenCalledWith("authenticationFailed", expect.any(Function));
    expect(provider.listenerCount()).toBe(0);
    expect(provider.destroy).toHaveBeenCalledTimes(1);
    expect(docDestroy).toHaveBeenCalledTimes(1);
    expect(hoisted.repairs[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it("recreates the provider and doc on page id change and ignores stale events", () => {
    const view = renderEditor("page-a");
    const first = lastProvider();
    expect(first.configuration.name).toBe("page-a");
    act(() => {
      first.emit("synced", { state: true });
    });
    expect(screen.getByRole("status").textContent).toBe("Connected");
    const firstDoc = first.configuration.document;
    const firstDocDestroy = vi.spyOn(firstDoc, "destroy");

    view.rerender(<ProductionEditor pageId="page-b" user={USER} />);
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
    expect(screen.queryByTestId("production-page-editor")).toBeNull();
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(firstDocDestroy).toHaveBeenCalledTimes(1);
    expect(hoisted.repairs[0]?.stop).toHaveBeenCalledTimes(1);
    expect(hoisted.FakePageProvider.instances).toHaveLength(2);

    const second = lastProvider();
    expect(second.configuration.name).toBe("page-b");
    act(() => {
      first.emit("synced", { state: true });
      first.emit("status", { status: WebSocketStatus.Connected });
    });
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
    expect(screen.queryByTestId("production-page-editor")).toBeNull();

    act(() => {
      second.emit("synced", { state: true });
    });
    expect(screen.getByRole("status").textContent).toBe("Connected");
    expect(lastEditorProps().doc).toBe(second.configuration.document);
    view.unmount();
  });
});

describe("ProductionEditor uploads", () => {
  it("passes a per-page uploadFile callback that uploads and returns an encoded file URL", async () => {
    renderEditor();
    const provider = lastProvider();
    act(() => {
      provider.emit("synced", { state: true });
    });
    const uploadFile = lastEditorProps().uploadFile;
    expect(uploadFile).toBeDefined();
    if (!uploadFile) throw new Error("expected uploadFile prop");

    hoisted.uploadFileForPage.mockResolvedValue(makeFileSummary({ id: "file/id 1" }));
    const file = new File(["bytes"], "a.txt", { type: "text/plain" });
    const url = await uploadFile(file);

    expect(hoisted.uploadFileForPage).toHaveBeenCalledWith(file, PAGE_ID);
    expect(url).toBe("/api/files/file%2Fid%201");
  });

  it("rejects with safe messages for FileApiError and unexpected failures", async () => {
    renderEditor();
    const provider = lastProvider();
    act(() => {
      provider.emit("synced", { state: true });
    });
    const uploadFile = lastEditorProps().uploadFile;
    if (!uploadFile) throw new Error("expected uploadFile prop");
    const file = new File(["bytes"], "a.txt", { type: "text/plain" });

    hoisted.uploadFileForPage.mockRejectedValueOnce(
      new FileApiError("http", "Upload was rejected.", {
        status: 400,
        code: "validation_error",
      }),
    );
    const safeError = await catchError(uploadFile(file));
    expect(safeError).toBeInstanceOf(FileApiError);
    expect((safeError as FileApiError).message).toBe("Upload was rejected.");

    hoisted.uploadFileForPage.mockRejectedValueOnce(new Error("raw secret"));
    const unexpected = await catchError(uploadFile(file));
    expect(unexpected).toBeInstanceOf(Error);
    expect((unexpected as Error).message).toBe("Could not upload this file. Please try again.");
    expect((unexpected as Error).message).not.toContain("raw secret");
  });

  it("keeps the upload callback stable for the same page and recreates it for a new page", async () => {
    const view = renderEditor("page-a");
    const firstProvider = lastProvider();
    act(() => {
      firstProvider.emit("synced", { state: true });
    });
    const firstUpload = lastEditorProps().uploadFile;
    expect(firstUpload).toBeDefined();

    view.rerender(<ProductionEditor pageId="page-a" user={USER} />);
    expect(lastEditorProps().uploadFile).toBe(firstUpload);

    view.rerender(<ProductionEditor pageId="page-b" user={USER} />);
    const secondProvider = lastProvider();
    act(() => {
      secondProvider.emit("synced", { state: true });
    });
    const secondUpload = lastEditorProps().uploadFile;
    if (!secondUpload) throw new Error("expected uploadFile prop");
    expect(secondUpload).not.toBe(firstUpload);

    hoisted.uploadFileForPage.mockResolvedValue(makeFileSummary());
    const file = new File(["bytes"], "a.txt", { type: "text/plain" });
    await secondUpload(file);
    expect(hoisted.uploadFileForPage).toHaveBeenCalledWith(file, "page-b");
  });
});

describe("ProductionEditor helpers", () => {
  it("builds same-origin ws(s) URLs, canonical names and deterministic users", () => {
    expect(collabUrl("https:", "app.example.test")).toBe("wss://app.example.test/collab");
    expect(collabUrl("http:", "localhost:7788")).toBe("ws://localhost:7788/collab");
    expect(collabUrl("https:", "app.example.test")).not.toContain("token");
    expect(collabDocumentName(PAGE_ID)).toBe(CANONICAL_PAGE_ID);
    expect(collabDocumentName("plain-page-id")).toBe("plain-page-id");

    const full: AuthUser = {
      id: "user-1",
      email: "ada@example.test",
      name: "  Ada Lovelace  ",
      avatarUrl: null,
    };
    expect(editorUserFromAuth(full)).toEqual({ name: "Ada Lovelace", color: expect.any(String) });
    expect(editorUserFromAuth(full)).toEqual(editorUserFromAuth({ ...full }));
    expect(editorUserFromAuth(full).color).toMatch(/^#[0-9a-f]{6}$/);
    expect(editorUserFromAuth({ ...full, name: "   " }).name).toBe("ada@example.test");
    expect(editorUserFromAuth({ ...full, name: null, email: "  " }).name).toBe("User");
    expect(editorUserFromAuth(null).name).toBe("User");
    expect(editorUserFromAuth(null).color).toMatch(/^#[0-9a-f]{6}$/);
    expect(editorUserFromAuth({ ...full, id: "user-2" }).color).not.toBe(
      editorUserFromAuth({ ...full, id: "user-1" }).color,
    );

    const unsafe = editorUserFromAuth({
      ...full,
      id: "user-3",
      name: "<img src=x onerror=alert(1)>",
    });
    expect(unsafe.name).toBe("<img src=x onerror=alert(1)>");
  });

  it("shows a safe connection failure when the provider cannot be constructed", () => {
    hoisted.FakePageProvider.failNext = true;
    renderEditor();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe(
      "Could not connect to the live editor. Check your connection and try again.",
    );
    expect(alert.textContent).not.toContain("raw constructor failure");
    expect(screen.queryByTestId("production-page-editor")).toBeNull();
    expect(hoisted.repairs).toHaveLength(1);
    expect(hoisted.repairs[0]?.stop).toHaveBeenCalledTimes(1);
    expect(hoisted.FakePageProvider.instances).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });
});

describe("ProductionEditor mention pages", () => {
  function treeCalls(stub: ReturnType<typeof stubAppFetch>) {
    return stub.calls.filter((call) => call.path === "/api/pages/tree");
  }

  it("flattens active nested pages with Untitled fallback and skips malformed entries", () => {
    const cyclic = treeNode("cycle", "Cycle");
    (cyclic.children as PageTreeNode[]).push(cyclic);
    const nodes: PageTreeNode[] = [
      treeNode("root-1", "Root One"),
      treeNode("root-2", "", {
        children: [
          treeNode("child-1", "Child One", { children: [cyclic] }),
          treeNode("dup", "Duplicate"),
        ],
      }),
      treeNode("root-1", "Duplicate Root"),
      treeNode("trashed", "Trashed", { inTrash: true }),
      treeNode("dup", "Duplicate Again"),
      null as unknown as PageTreeNode,
    ];
    expect(flattenMentionPages(nodes)).toEqual([
      { id: "root-1", title: "Root One" },
      { id: "root-2", title: "Untitled" },
      { id: "child-1", title: "Child One" },
      { id: "cycle", title: "Cycle" },
      { id: "dup", title: "Duplicate" },
    ]);
  });

  it("loads the tree without blocking the editor and passes mentionPages", async () => {
    let resolveTree!: (value: Response) => void;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () =>
          new Promise<Response>((resolve) => {
            resolveTree = resolve;
          }),
      },
    });
    renderEditor();
    const provider = lastProvider();
    act(() => {
      provider.emit("synced", { state: true });
    });
    expect(screen.getByTestId("production-page-editor")).toBeDefined();
    expect(lastEditorProps().mentionPages).toEqual([]);
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(1));

    await act(async () => {
      resolveTree(
        stubJsonResponse({
          pages: [
            treeNode("root-1", "Root One", {
              children: [treeNode("child-1", "Child One")],
            }),
            treeNode("root-2", ""),
          ],
        }),
      );
    });
    await waitFor(() =>
      expect(lastEditorProps().mentionPages).toEqual([
        { id: "root-1", title: "Root One" },
        { id: "child-1", title: "Child One" },
        { id: "root-2", title: "Untitled" },
      ]),
    );
  });

  it("swallows tree failures without alerts or affecting the connection", async () => {
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          throw new TypeError("raw secret socket detail");
        },
      },
    });
    renderEditor();
    const provider = lastProvider();
    act(() => {
      provider.emit("synced", { state: true });
    });
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Connected");
    expect(lastEditorProps().mentionPages).toEqual([]);
  });

  it("aborts tree loads on page change, retry and unmount and refetches per attempt", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const stub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": (call) => {
          signals.push(call.signal);
          return new Promise<Response>(() => {});
        },
      },
    });
    const view = renderEditor("page-a");
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(1));
    expect(signals[0]?.aborted).toBe(false);

    view.rerender(<ProductionEditor pageId="page-b" user={USER} />);
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(2));
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    const provider = lastProvider();
    act(() => {
      provider.emit("authenticationFailed");
    });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(3));
    expect(signals[1]?.aborted).toBe(true);
    expect(signals[2]?.aborted).toBe(false);

    view.unmount();
    expect(signals[2]?.aborted).toBe(true);
  });
});

describe("ProductionEditor breadcrumb text", () => {
  it("forwards breadcrumbText and updates it without recreating the doc or provider", () => {
    const view = render(
      <ProductionEditor pageId={PAGE_ID} user={USER} breadcrumbText={"Root\nChild"} />,
    );
    const provider = lastProvider();
    act(() => {
      provider.emit("synced", { state: true });
    });
    expect(lastEditorProps().breadcrumbText).toBe("Root\nChild");
    expect(screen.getByTestId("production-page-editor").getAttribute("data-breadcrumb-text")).toBe(
      "Root\nChild",
    );
    const firstDoc = lastEditorProps().doc;

    view.rerender(
      <ProductionEditor pageId={PAGE_ID} user={USER} breadcrumbText={"Root\nChild\nGrandchild"} />,
    );
    expect(hoisted.FakePageProvider.instances).toHaveLength(1);
    expect(lastProvider()).toBe(provider);
    expect(lastEditorProps().doc).toBe(firstDoc);
    expect(lastEditorProps().breadcrumbText).toBe("Root\nChild\nGrandchild");
    expect(lastEditorProps().mentionPages).toEqual([]);
  });
});
