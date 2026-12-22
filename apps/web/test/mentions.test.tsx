// @vitest-environment happy-dom
import { BlockNoteEditor, filterSuggestionItems } from "@blocknote/core";
import {
  blocksToYDoc,
  type EditorPartialBlock,
  editorSchema,
  projectBlocks,
} from "@ooorganize/editor";
import { afterEach, describe, expect, it } from "vitest";
import { getMentionMenuItems, type MentionPage } from "../src/editor/slashMenu.js";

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

function projection(editor: Editor) {
  const doc = blocksToYDoc(editor.document as unknown as EditorPartialBlock[]);
  try {
    return projectBlocks(doc);
  } finally {
    doc.destroy();
  }
}

afterEach(() => {
  for (const editor of editors.splice(0)) {
    editor._tiptapEditor.destroy();
  }
});

describe("mention menu items", () => {
  it("offers Today, Tomorrow and Yesterday with local ISO dates in the Dates group", () => {
    const editor = createEditor();
    const items = getMentionMenuItems(editor, [], new Date(2026, 11, 31, 23, 59));
    expect(items.map((item) => item.title)).toEqual(["Today", "Tomorrow", "Yesterday"]);
    expect(items.map((item) => item.group)).toEqual(["Dates", "Dates", "Dates"]);
    expect(items.map((item) => item.subtext)).toEqual(["2026-12-31", "2027-01-01", "2026-12-30"]);
    expect(items[0]?.aliases).toEqual(expect.arrayContaining(["today", "2026-12-31"]));
    expect(filterSuggestionItems(items, "tomorrow").map((item) => item.title)).toEqual([
      "Tomorrow",
    ]);
  });

  it("handles month boundaries using local calendar components", () => {
    const editor = createEditor();
    const items = getMentionMenuItems(editor, [], new Date(2026, 2, 1, 0, 30));
    expect(items.map((item) => item.subtext)).toEqual(["2026-03-01", "2026-03-02", "2026-02-28"]);
  });

  it("lists supplied pages after dates in order and skips malformed entries", () => {
    const editor = createEditor();
    const pages = [
      { id: "p1", title: "Alpha" },
      { id: "", title: "Empty Id" },
      { id: "   ", title: "Blank Id" },
      { id: "p2", title: "" },
      { id: "p3", title: "Gamma" },
      null as unknown as MentionPage,
    ] as readonly MentionPage[];
    const items = getMentionMenuItems(editor, pages, new Date(2026, 0, 1));
    expect(items.map((item) => item.title)).toEqual([
      "Today",
      "Tomorrow",
      "Yesterday",
      "Alpha",
      "Untitled",
      "Gamma",
    ]);
    expect(items.slice(3).map((item) => item.group)).toEqual(["Pages", "Pages", "Pages"]);
    expect(filterSuggestionItems(items, "gam").map((item) => item.title)).toEqual(["Gamma"]);
    expect(filterSuggestionItems(items, "alpha").map((item) => item.title)).toEqual(["Alpha"]);
  });
});

describe("mention insertion and projection", () => {
  it("inserts a date mention at the cursor and projects its label", () => {
    const editor = createEditor();
    const blockId = focusFirstBlock(editor);
    const items = getMentionMenuItems(editor, [], new Date(2026, 11, 23));
    const today = items.find((item) => item.title === "Today");
    if (!today) throw new Error("Today item missing");
    today.onItemClick();
    const block = editor.getBlock(blockId);
    expect(block?.content).toEqual([
      { type: "dateMention", props: { date: "2026-12-23", label: "Today" } },
    ]);
    expect(projection(editor)[0]?.plainText).toBe("Today");
  });

  it("inserts a page mention with id and title and projects the plain title", () => {
    const editor = createEditor();
    const blockId = focusFirstBlock(editor);
    const items = getMentionMenuItems(editor, [{ id: "page-1", title: "Alpha" }]);
    const pageItem = items.find((item) => item.title === "Alpha");
    if (!pageItem) throw new Error("Alpha item missing");
    pageItem.onItemClick();
    const block = editor.getBlock(blockId);
    expect(block?.content).toEqual([
      { type: "pageMention", props: { pageId: "page-1", title: "Alpha" } },
    ]);
    expect(projection(editor)[0]?.plainText).toBe("Alpha");
  });

  it("keeps dates available with no pages and preserves surrounding text", () => {
    const editor = createEditor();
    const blockId = focusFirstBlock(editor);
    editor.updateBlock(blockId, { content: "see " });
    editor.setTextCursorPosition(blockId, "end");
    const items = getMentionMenuItems(editor, []);
    const yesterday = items.find((item) => item.title === "Yesterday");
    if (!yesterday) throw new Error("Yesterday item missing");
    yesterday.onItemClick();
    expect(projection(editor)[0]?.plainText).toBe("see Yesterday");
  });
});
