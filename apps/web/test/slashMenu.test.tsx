// @vitest-environment happy-dom
import { BlockNoteEditor, filterSuggestionItems } from "@blocknote/core";
import { editorSchema } from "@ooorganize/editor";
import { afterEach, describe, expect, it } from "vitest";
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
