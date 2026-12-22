// @vitest-environment happy-dom
import { BlockNoteEditor } from "@blocknote/core";
import {
  blocksToYDoc,
  type EditorBlock,
  type EditorPartialBlock,
  editorSchema,
  projectBlocks,
} from "@ooorganize/editor";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageTreeNode } from "../src/api/pages.js";
import { PagePickerDialog, UrlBlockDialog } from "../src/editor/ExtraBlockDialogs.js";
import {
  collectTableOfContents,
  insertExtraBlock,
  insertPageSelection,
  insertUrlBlock,
  syncTableOfContents,
} from "../src/editor/extraBlockActions.js";
import { getSlashMenuItems } from "../src/editor/slashMenu.js";
import { Breadcrumbs } from "../src/pages/Breadcrumbs.js";
import { makePageSummary, type StubAppFetch, stubAppFetch, stubJsonResponse } from "./support.js";

type Editor = typeof editorSchema.BlockNoteEditor;

const editors: Editor[] = [];

function createEditor(): Editor {
  const editor = BlockNoteEditor.create({ schema: editorSchema });
  editors.push(editor);
  return editor;
}

function focusFirstBlock(editor: Editor): string {
  const first = editor.document[0];
  if (!first) throw new Error("Editor has no blocks");
  editor.setTextCursorPosition(first.id, "start");
  return first.id;
}

function mustFocusFirst(editor: Editor): string {
  return focusFirstBlock(editor);
}

function treeNode(
  overrides: Partial<ReturnType<typeof makePageSummary>> = {},
  children: PageTreeNode[] = [],
): PageTreeNode {
  return { ...makePageSummary({ id: "node", ...overrides }), children };
}

function rich(text: string) {
  return text.length === 0 ? [] : [{ type: "text" as const, text: { content: text, link: null } }];
}

function treeCalls(stub: StubAppFetch) {
  return stub.calls.filter((call) => call.method === "GET" && call.path === "/api/pages/tree");
}

afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) {
    editor._tiptapEditor.destroy();
  }
});

describe("extra block dialogs", () => {
  it("renders an accessible page picker with fallback titles, focus and selection", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const pages = [
      { id: "p1", title: "Alpha" },
      { id: "", title: "Skipped" },
      { id: "p2", title: "" },
      null as unknown as { id: string; title: string },
      { id: "p3", title: "<img src=x onerror=alert(1)>" },
    ];
    render(<PagePickerDialog mode="link" pages={pages} onSelect={onSelect} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Link to page" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(within(dialog).getByRole("heading", { name: "Link to page" })).toBeDefined();
    const group = within(dialog).getByRole("group", { name: "Pages" });
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Alpha",
      "Untitled",
      "<img src=x onerror=alert(1)>",
    ]);
    expect(dialog.querySelector("img")).toBeNull();
    expect(document.activeElement).toBe(buttons[0]);

    fireEvent.click(buttons[1] as HTMLElement);
    expect(onSelect).toHaveBeenCalledWith({ id: "p2", title: "Untitled" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows No pages available, focuses Cancel and closes on Escape in child mode", () => {
    const onClose = vi.fn();
    render(
      <PagePickerDialog
        mode="child"
        pages={[{ id: " ", title: "Bad" }]}
        onSelect={vi.fn()}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Child page" });
    expect(within(dialog).getByRole("heading", { name: "Child page" })).toBeDefined();
    expect(within(dialog).getByText("No pages available")).toBeDefined();
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);

    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("validates bookmark URLs and titles in an accessible URL dialog", () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    render(<UrlBlockDialog kind="bookmark" onSubmit={onSubmit} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Bookmark" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const url = within(dialog).getByLabelText("URL") as HTMLInputElement;
    expect(document.activeElement).toBe(url);
    const title = within(dialog).getByLabelText("Title") as HTMLInputElement;

    fireEvent.change(url, { target: { value: "javascript:alert(1)" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Insert" }));
    expect(within(dialog).getByRole("alert").textContent).toBe("Enter a safe http(s) URL.");
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(url, { target: { value: " https://example.com/a " } });
    fireEvent.change(title, { target: { value: "  Card title  " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Insert" }));
    expect(onSubmit).toHaveBeenCalledWith({
      url: "https://example.com/a",
      title: "Card title",
    });
    expect(within(dialog).queryByRole("alert")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("rejects http URLs for embeds, omits Title and submits valid https", () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    render(<UrlBlockDialog kind="embed" onSubmit={onSubmit} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Embed" });
    expect(within(dialog).queryByLabelText("Title")).toBeNull();
    const url = within(dialog).getByLabelText("URL");

    fireEvent.change(url, { target: { value: "http://example.com/embed" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Insert" }));
    expect(within(dialog).getByRole("alert").textContent).toBe("Enter a safe https URL.");
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(url, { target: { value: "https://example.com/embed" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Insert" }));
    expect(onSubmit).toHaveBeenCalledWith({ url: "https://example.com/embed", title: "" });

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("extra block actions", () => {
  it("inserts extra blocks converting empty paragraphs and preserving non-empty ones", () => {
    const editor = createEditor();
    const emptyId = mustFocusFirst(editor);
    const insertedId = insertExtraBlock(editor, {
      type: "bookmark",
      props: { url: "https://example.com", title: "Card" },
    });
    expect(insertedId).toBe(emptyId);
    expect(editor.getBlock(emptyId)?.type).toBe("bookmark");

    const secondEditor = createEditor();
    const contentId = mustFocusFirst(secondEditor);
    secondEditor.updateBlock(contentId, { content: "keep me" });
    secondEditor.setTextCursorPosition(contentId, "end");
    const breadcrumbId = insertExtraBlock(secondEditor, {
      type: "breadcrumb",
      props: { items: "Home\nPath" },
    });
    expect(breadcrumbId).toBeDefined();
    expect(breadcrumbId).not.toBe(contentId);
    expect(secondEditor.getBlock(contentId)?.content).toEqual([
      { type: "text", text: "keep me", styles: {} },
    ]);
    expect(secondEditor.getBlock(breadcrumbId ?? "")?.type).toBe("breadcrumb");
  });

  it("falls back to document blocks when no text cursor is available", () => {
    const editor = createEditor();
    focusFirstBlock(editor);
    editor.insertBlocks(
      [{ type: "paragraph", content: "second" }],
      editor.document[0]?.id ?? "",
      "after",
    );
    const spy = vi.spyOn(editor, "getTextCursorPosition").mockImplementation(() => {
      throw new Error("no cursor");
    });
    const inserted = insertExtraBlock(editor, {
      type: "embed",
      props: { url: "https://example.com/e" },
    });
    spy.mockRestore();
    expect(inserted).toBeDefined();
    expect(editor.document.some((block) => block.type === "embed")).toBe(true);
  });

  it("inserts page mentions for link selection and childPage blocks for child selection", () => {
    const editor = createEditor();
    const blockId = focusFirstBlock(editor);
    insertPageSelection(editor, "link", { id: "page-1", title: "Alpha" });
    expect(editor.getBlock(blockId)?.content).toEqual([
      { type: "pageMention", props: { pageId: "page-1", title: "Alpha" } },
    ]);

    const childEditor = createEditor();
    const childBlockId = focusFirstBlock(childEditor);
    insertPageSelection(childEditor, "child", { id: "page 2", title: "Child" });
    const childBlock = childEditor.getBlock(childBlockId);
    expect(childBlock?.type).toBe("childPage");
    expect(childBlock?.props).toMatchObject({ pageId: "page 2", title: "Child" });
    expect(projectionRows(childEditor)[0]?.plainText).toBe("Child");

    const invalidEditor = createEditor();
    focusFirstBlock(invalidEditor);
    const before = JSON.stringify(invalidEditor.document);
    insertPageSelection(invalidEditor, "child", { id: " ", title: "Title" });
    insertPageSelection(invalidEditor, "link", { id: "page", title: "  " });
    insertPageSelection(invalidEditor, "link", null as unknown as { id: string; title: string });
    expect(JSON.stringify(invalidEditor.document)).toBe(before);
  });

  it("falls back to a childPage block when inline mention insertion fails", () => {
    const editor = createEditor();
    focusFirstBlock(editor);
    const spy = vi.spyOn(editor, "insertInlineContent").mockImplementation(() => {
      throw new Error("no cursor");
    });
    insertPageSelection(editor, "link", { id: "page-1", title: "Alpha" });
    spy.mockRestore();
    const childPage = editor.document.find((block) => block.type === "childPage");
    expect(childPage?.props).toMatchObject({ pageId: "page-1", title: "Alpha" });
  });

  it("validates bookmark and embed URLs before inserting blocks", () => {
    const editor = createEditor();
    const firstId = focusFirstBlock(editor);
    expect(insertUrlBlock(editor, "embed", { url: "http://example.com/embed" })).toBe(false);
    expect(editor.getBlock(firstId)?.type).toBe("paragraph");
    expect(insertUrlBlock(editor, "bookmark", { url: "javascript:alert(1)" })).toBe(false);
    expect(insertUrlBlock(editor, "bookmark", { url: "http://example.com", title: "Card" })).toBe(
      true,
    );
    expect(editor.getBlock(firstId)?.type).toBe("bookmark");
    expect(editor.getBlock(firstId)?.props).toMatchObject({
      url: "http://example.com",
      title: "Card",
    });

    const embedEditor = createEditor();
    const embedId = focusFirstBlock(embedEditor);
    expect(insertUrlBlock(embedEditor, "embed", { url: "https://example.com/embed" })).toBe(true);
    expect(embedEditor.getBlock(embedId)?.type).toBe("embed");
    expect(embedEditor.getBlock(embedId)?.props).toMatchObject({
      url: "https://example.com/embed",
    });
  });

  it("collects nested headings with mentions, equations and skips malformed or empty entries", () => {
    const editor = createEditor();
    const first = editor.document[0];
    if (!first) throw new Error("Editor has no blocks");
    editor.updateBlock(first.id, {
      type: "heading",
      props: { level: 1 },
      content: "Intro",
    });
    editor.insertBlocks(
      [
        { type: "heading", props: { level: 2 }, content: "" },
        {
          type: "heading",
          props: { level: 2 },
          content: [
            { type: "text", text: "See ", styles: {} },
            { type: "pageMention", props: { pageId: "p1", title: "Alpha" } },
            { type: "text", text: " ", styles: {} },
            { type: "inlineEquation", props: { formula: "x^2" } },
          ],
        },
        {
          type: "columnList",
          children: [
            {
              type: "column",
              props: { widthRatio: 1 },
              children: [{ type: "heading", props: { level: 3 }, content: "Column A" }],
            },
            {
              type: "column",
              props: { widthRatio: 1 },
              children: [{ type: "heading", props: { level: 3 }, content: "Column B" }],
            },
          ],
        },
      ] as unknown as EditorPartialBlock[],
      first.id,
      "after",
    );
    expect(collectTableOfContents(editor.document)).toEqual([
      "Intro",
      "See Alpha x^2",
      "Column A",
      "Column B",
    ]);

    const malformed = [
      null,
      { type: "heading", content: 42, children: "bad" },
      {
        type: "heading",
        content: [
          { type: "pageMention", props: null },
          { type: "dateMention", props: { date: "2026-12-23", label: "" } },
          { type: "text", text: " ok", styles: {} },
        ],
        children: [null, { type: "heading", content: "Nested" }],
      },
    ] as unknown as EditorBlock[];
    expect(() => collectTableOfContents(malformed)).not.toThrow();
    expect(collectTableOfContents(malformed)).toEqual(["2026-12-23 ok", "Nested"]);
  });

  it("synchronizes all TOC blocks once without changing other blocks or looping", () => {
    const editor = createEditor();
    const first = editor.document[0];
    if (!first) throw new Error("Editor has no blocks");
    editor.updateBlock(first.id, {
      type: "heading",
      props: { level: 1 },
      content: "Intro",
    });
    editor.insertBlocks(
      [
        { type: "tableOfContents", props: { items: "Old" } },
        { type: "paragraph", content: "keep" },
        { type: "tableOfContents", props: { items: "Other" } },
      ],
      first.id,
      "after",
    );
    const updateSpy = vi.spyOn(editor, "updateBlock");
    syncTableOfContents(editor);
    expect(updateSpy).toHaveBeenCalledTimes(2);
    const tocs = editor.document.filter((block) => block.type === "tableOfContents");
    expect(tocs.map((block) => block.props)).toEqual([{ items: "Intro" }, { items: "Intro" }]);
    expect(
      editor.document.some(
        (block) =>
          block.type === "paragraph" &&
          block.content.some((item) => item.type === "text" && item.text === "keep"),
      ),
    ).toBe(true);

    updateSpy.mockClear();
    syncTableOfContents(editor);
    expect(updateSpy).not.toHaveBeenCalled();

    let changes = 0;
    const stop = editor.onChange((current) => {
      changes += 1;
      syncTableOfContents(current);
    });
    syncTableOfContents(editor);
    stop();
    expect(changes).toBe(0);
  });

  it("keeps the default Table slash item and inserts a table block headlessly", () => {
    const editor = createEditor();
    const items = getSlashMenuItems(editor);
    const tables = items.filter((item) => item.title === "Table");
    expect(tables).toHaveLength(1);
    focusFirstBlock(editor);
    expect(() => tables[0]?.onItemClick()).not.toThrow();
    expect(editor.document.some((block) => block.type === "table")).toBe(true);
  });
});

function projectionRows(editor: Editor) {
  const doc = blocksToYDoc(editor.document as unknown as EditorPartialBlock[]);
  try {
    return projectBlocks(doc);
  } finally {
    doc.destroy();
  }
}

describe("breadcrumb text callback", () => {
  it("emits single-root and nested labels with Untitled fallback and keeps nav rendering", async () => {
    const rootTree = [treeNode({ id: "r1", title: rich("Root One") })];
    stubAppFetch({
      overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages: rootTree }) },
    });
    const onRoot = vi.fn();
    const rootView = render(
      <MemoryRouter>
        <Breadcrumbs pageId="r1" onBreadcrumbTextChange={onRoot} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(onRoot).toHaveBeenLastCalledWith("Root One"));
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
    rootView.unmount();
    cleanup();

    const nestedTree = [
      treeNode({ id: "r1", title: rich("") }, [
        treeNode({ id: "c1", title: rich("Child One"), parentType: "page", parentId: "r1" }),
      ]),
    ];
    const nestedStub = stubAppFetch({
      overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages: nestedTree }) },
    });
    const onNested = vi.fn();
    render(
      <MemoryRouter>
        <Breadcrumbs pageId="c1" onBreadcrumbTextChange={onNested} />
      </MemoryRouter>,
    );
    const nav = await screen.findByRole("navigation", { name: "Breadcrumbs" });
    await waitFor(() => expect(onNested).toHaveBeenLastCalledWith("Untitled\nChild One"));
    expect(within(nav).getByRole("link", { name: "Untitled" }).getAttribute("href")).toBe("/p/r1");
    expect(within(nav).getByText("Child One").getAttribute("aria-current")).toBe("page");
    expect(treeCalls(nestedStub)).toHaveLength(1);
  });

  it("emits empty text on failures and page changes without extra tree fetches", async () => {
    const failingStub = stubAppFetch({
      overrides: {
        "GET /api/pages/tree": () => {
          throw new TypeError("raw failure");
        },
      },
    });
    const onFail = vi.fn();
    const failView = render(
      <MemoryRouter>
        <Breadcrumbs pageId="r1" onBreadcrumbTextChange={onFail} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(treeCalls(failingStub)).toHaveLength(1));
    await waitFor(() => expect(onFail).toHaveBeenLastCalledWith(""));
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    failView.unmount();
    cleanup();

    const tree = [
      treeNode({ id: "r1", title: rich("Root One") }, [
        treeNode({ id: "c1", title: rich("Child One"), parentType: "page", parentId: "r1" }),
      ]),
    ];
    const stub = stubAppFetch({
      overrides: { "GET /api/pages/tree": () => stubJsonResponse({ pages: tree }) },
    });
    const onText = vi.fn();
    const view = render(
      <MemoryRouter>
        <Breadcrumbs pageId="c1" onBreadcrumbTextChange={onText} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(onText).toHaveBeenLastCalledWith("Root One\nChild One"));
    expect(treeCalls(stub)).toHaveLength(1);

    view.rerender(
      <MemoryRouter>
        <Breadcrumbs pageId="ghost" onBreadcrumbTextChange={onText} />
      </MemoryRouter>,
    );
    expect(onText).toHaveBeenLastCalledWith("");
    await waitFor(() => expect(treeCalls(stub)).toHaveLength(2));
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
  });
});

describe("dialog Escape cleanup", () => {
  it("removes the Escape listener when unmounted", () => {
    const onClose = vi.fn();
    const view = render(<UrlBlockDialog kind="bookmark" onSubmit={vi.fn()} onClose={onClose} />);
    view.unmount();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("dialog activity", () => {
  it("keeps selection callbacks inside the mounted dialog", () => {
    const onSelect = vi.fn();
    const view = render(
      <PagePickerDialog
        mode="link"
        pages={[{ id: "p1", title: "Alpha" }]}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Alpha" }));
    expect(onSelect).toHaveBeenCalledWith({ id: "p1", title: "Alpha" });
    view.unmount();
  });
});
