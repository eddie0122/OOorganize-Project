// @vitest-environment happy-dom
import { BlockNoteEditor, filterSuggestionItems } from "@blocknote/core";
import { editorSchema } from "@ooorganize/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSlashMenuItems } from "../src/editor/slashMenu.js";

type Editor = typeof editorSchema.BlockNoteEditor;

const editors: Editor[] = [];

function createEditor(): Editor {
  const editor = BlockNoteEditor.create({ schema: editorSchema });
  editors.push(editor);
  return editor;
}

function itemsByTitle(editor: Editor, title: string) {
  return getSlashMenuItems(editor).filter((item) => item.title === title);
}

function mustItem(editor: Editor, title: string) {
  const items = itemsByTitle(editor, title);
  expect(items, `expected exactly one ${title} item`).toHaveLength(1);
  const item = items[0];
  if (!item) throw new Error(`Missing slash menu item ${title}`);
  return item;
}

function focusFirstBlock(editor: Editor): string {
  const first = editor.document[0];
  if (!first) throw new Error("Editor has no blocks");
  editor.setTextCursorPosition(first.id, "start");
  return first.id;
}

afterEach(() => {
  for (const editor of editors.splice(0)) {
    editor._tiptapEditor.destroy();
  }
});

describe("main block slash menu items", () => {
  it("lists each main block type exactly once with Korean aliases", () => {
    const editor = createEditor();
    const items = getSlashMenuItems(editor);
    const titles = [
      "Paragraph",
      "Heading 1",
      "Heading 2",
      "Heading 3",
      "Heading 4",
      "Bullet List",
      "Numbered List",
      "Check List",
      "Toggle List",
      "Toggle Heading 1",
      "Quote",
      "Callout",
      "Divider",
      "Code Block",
      "Equation",
      "Table",
      "2 columns",
      "3 columns",
    ];
    for (const title of titles) {
      expect(
        items.filter((item) => item.title === title),
        title,
      ).toHaveLength(1);
    }

    expect(mustItem(editor, "Heading 4").aliases).toEqual(
      expect.arrayContaining(["heading 4", "h4", "제목 4"]),
    );
    expect(mustItem(editor, "Callout").aliases).toEqual(
      expect.arrayContaining(["callout", "콜아웃"]),
    );
    expect(mustItem(editor, "Equation").aliases).toEqual(
      expect.arrayContaining(["equation", "math", "formula", "수식", "방정식"]),
    );
    expect(mustItem(editor, "2 columns").aliases).toEqual(
      expect.arrayContaining(["2 columns", "2단"]),
    );
    expect(mustItem(editor, "3 columns").aliases).toEqual(
      expect.arrayContaining(["3 columns", "3단"]),
    );

    expect(filterSuggestionItems(items, "제목 4").map((item) => item.title)).toContain("Heading 4");
    expect(filterSuggestionItems(items, "콜아웃").map((item) => item.title)).toContain("Callout");
    expect(filterSuggestionItems(items, "수식").map((item) => item.title)).toContain("Equation");
  });
});

describe("slash menu block insertion", () => {
  it("converts the current paragraph to Heading 4, Callout and Equation and focuses it", () => {
    const editor = createEditor();
    const headingId = focusFirstBlock(editor);
    mustItem(editor, "Heading 4").onItemClick();
    const heading = editor.getBlock(headingId);
    expect(heading?.type).toBe("heading");
    expect(heading?.props).toMatchObject({ level: 4 });
    expect(editor.getTextCursorPosition().block.id).toBe(headingId);

    const calloutId = focusFirstBlock(editor);
    mustItem(editor, "Callout").onItemClick();
    const callout = editor.getBlock(calloutId);
    expect(callout?.type).toBe("callout");
    expect(callout?.props).toMatchObject({ icon: "💡" });
    expect(editor.getTextCursorPosition().block.id).toBe(calloutId);

    const equationId = focusFirstBlock(editor);
    mustItem(editor, "Equation").onItemClick();
    const equation = editor.getBlock(equationId);
    expect(equation?.type).toBe("equation");
    expect(editor.getTextCursorPosition().block.id).toBe(equationId);
  });

  it("inserts a divider without throwing even though it has no text cursor", () => {
    const editor = createEditor();
    focusFirstBlock(editor);
    expect(() => mustItem(editor, "Divider").onItemClick()).not.toThrow();
    expect(editor.document.some((block) => block.type === "divider")).toBe(true);
  });

  it("keeps 2 and 3 column insertion and focuses the first column paragraph", () => {
    const editor = createEditor();
    focusFirstBlock(editor);
    mustItem(editor, "2 columns").onItemClick();
    const twoColumns = editor.document.find((block) => block.type === "columnList");
    expect(twoColumns?.children.map((column) => column.type)).toEqual(["column", "column"]);
    expect(twoColumns?.children[0]?.children[0]?.type).toBe("paragraph");
    expect(editor.getTextCursorPosition().block.id).toBe(twoColumns?.children[0]?.children[0]?.id);

    const secondEditor = createEditor();
    focusFirstBlock(secondEditor);
    mustItem(secondEditor, "3 columns").onItemClick();
    const threeColumns = secondEditor.document.find((block) => block.type === "columnList");
    expect(threeColumns?.children.map((column) => column.type)).toEqual([
      "column",
      "column",
      "column",
    ]);
    expect(secondEditor.getTextCursorPosition().block.id).toBe(
      threeColumns?.children[0]?.children[0]?.id,
    );
  });

  it("inserts columns after an enclosing column list when the cursor is inside a column", () => {
    const editor = createEditor();
    focusFirstBlock(editor);
    mustItem(editor, "2 columns").onItemClick();
    const firstColumn = editor.getTextCursorPosition().block;
    editor.setTextCursorPosition(firstColumn.id, "start");
    mustItem(editor, "3 columns").onItemClick();
    const columnLists = editor.document.filter((block) => block.type === "columnList");
    expect(columnLists).toHaveLength(2);
    expect(columnLists[1]?.children.map((column) => column.type)).toEqual([
      "column",
      "column",
      "column",
    ]);
  });

  it("supports Toggle List and Toggle Heading entries", () => {
    const editor = createEditor();
    const toggleId = focusFirstBlock(editor);
    mustItem(editor, "Toggle List").onItemClick();
    expect(editor.getBlock(toggleId)?.type).toBe("toggleListItem");

    const toggleHeadingId = focusFirstBlock(editor);
    mustItem(editor, "Toggle Heading 1").onItemClick();
    const toggleHeading = editor.getBlock(toggleHeadingId);
    expect(toggleHeading?.type).toBe("heading");
    expect(toggleHeading?.props).toMatchObject({ level: 1, isToggleable: true });
  });
});

describe("extra block slash menu items", () => {
  it("lists each extra item once with Korean aliases and keeps default Table once", () => {
    const editor = createEditor();
    const items = getSlashMenuItems(editor);
    const extraTitles = [
      "Link to page",
      "Child page",
      "Breadcrumb",
      "Table of contents",
      "Bookmark",
      "Embed",
    ];
    for (const title of extraTitles) {
      expect(
        items.filter((item) => item.title === title),
        title,
      ).toHaveLength(1);
    }
    expect(items.filter((item) => item.title === "Table")).toHaveLength(1);
    expect(mustItem(editor, "Link to page").aliases).toEqual(
      expect.arrayContaining(["link to page", "링크"]),
    );
    expect(mustItem(editor, "Child page").aliases).toEqual(
      expect.arrayContaining(["child page", "하위 페이지"]),
    );
    expect(mustItem(editor, "Breadcrumb").aliases).toEqual(
      expect.arrayContaining(["breadcrumb", "경로"]),
    );
    expect(mustItem(editor, "Table of contents").aliases).toEqual(
      expect.arrayContaining(["toc", "목차"]),
    );
    expect(mustItem(editor, "Bookmark").aliases).toEqual(
      expect.arrayContaining(["bookmark", "북마크"]),
    );
    expect(mustItem(editor, "Embed").aliases).toEqual(expect.arrayContaining(["embed", "임베드"]));
    expect(filterSuggestionItems(items, "링크").map((item) => item.title)).toContain(
      "Link to page",
    );
    expect(filterSuggestionItems(items, "목차").map((item) => item.title)).toContain(
      "Table of contents",
    );
  });

  it("invokes page picker and URL dialog callbacks and tolerates missing options", () => {
    const editor = createEditor();
    const openPagePicker = vi.fn();
    const openUrlDialog = vi.fn();
    const items = getSlashMenuItems(editor, { openPagePicker, openUrlDialog });
    items.find((item) => item.title === "Link to page")?.onItemClick();
    items.find((item) => item.title === "Child page")?.onItemClick();
    items.find((item) => item.title === "Bookmark")?.onItemClick();
    items.find((item) => item.title === "Embed")?.onItemClick();
    expect(openPagePicker.mock.calls).toEqual([["link"], ["child"]]);
    expect(openUrlDialog.mock.calls).toEqual([["bookmark"], ["embed"]]);

    const plainItems = getSlashMenuItems(editor);
    expect(() =>
      plainItems.find((item) => item.title === "Link to page")?.onItemClick(),
    ).not.toThrow();
    expect(() =>
      plainItems.find((item) => item.title === "Child page")?.onItemClick(),
    ).not.toThrow();
    expect(() => plainItems.find((item) => item.title === "Bookmark")?.onItemClick()).not.toThrow();
    expect(() => plainItems.find((item) => item.title === "Embed")?.onItemClick()).not.toThrow();
  });

  it("inserts breadcrumb with supplied normalized text, falls back to Home and preserves content", () => {
    const editor = createEditor();
    const firstId = focusFirstBlock(editor);
    const options = { breadcrumbText: "Root\n  Child  " };
    getSlashMenuItems(editor, options)
      .find((item) => item.title === "Breadcrumb")
      ?.onItemClick();
    const inserted = editor.getBlock(firstId);
    expect(inserted?.type).toBe("breadcrumb");
    expect(inserted?.props).toMatchObject({ items: "Root\nChild" });

    const fallbackEditor = createEditor();
    const fallbackId = focusFirstBlock(fallbackEditor);
    mustItem(fallbackEditor, "Breadcrumb").onItemClick();
    expect(fallbackEditor.getBlock(fallbackId)?.props).toMatchObject({ items: "Home" });

    const contentEditor = createEditor();
    const contentId = focusFirstBlock(contentEditor);
    contentEditor.updateBlock(contentId, { content: "keep me" });
    contentEditor.setTextCursorPosition(contentId, "end");
    getSlashMenuItems(contentEditor, { breadcrumbText: "Path" })
      .find((item) => item.title === "Breadcrumb")
      ?.onItemClick();
    expect(contentEditor.getBlock(contentId)?.content).toEqual([
      { type: "text", text: "keep me", styles: {} },
    ]);
    const breadcrumb = contentEditor.document.find((block) => block.type === "breadcrumb");
    expect(breadcrumb?.props).toMatchObject({ items: "Path" });
  });

  it("inserts table of contents and fills it from existing headings", () => {
    const editor = createEditor();
    const first = editor.document[0];
    if (!first) throw new Error("Editor has no blocks");
    editor.updateBlock(first.id, {
      type: "heading",
      props: { level: 1 },
      content: "Intro",
    });
    const [paragraph] = editor.insertBlocks(
      [{ type: "paragraph", content: "" }],
      first.id,
      "after",
    );
    if (!paragraph) throw new Error("Paragraph was not inserted");
    editor.setTextCursorPosition(paragraph.id, "start");
    mustItem(editor, "Table of contents").onItemClick();
    const toc = editor.document.find((block) => block.type === "tableOfContents");
    expect(toc?.props).toMatchObject({ items: "Intro" });
    expect(editor.getBlock(paragraph.id)?.type).toBe("tableOfContents");
  });
});
