// @vitest-environment happy-dom
// biome-ignore-all lint/style/noNonNullAssertion: tests assert lengths before indexing
import { BlockNoteEditor } from "@blocknote/core";
import { editorSchema } from "@ooorganize/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getTurnIntoItems,
  isSafeLinkHref,
  PARITY_PASTE_OPTIONS,
  parityPasteHandler,
  safeLinkHref,
  TURN_INTO_TARGETS,
  turnIntoBlock,
} from "../src/editor/editorParity.js";

type Editor = typeof editorSchema.BlockNoteEditor;

const editors: Editor[] = [];

function createEditor(): Editor {
  const editor = BlockNoteEditor.create({ schema: editorSchema });
  editors.push(editor);
  return editor;
}

afterEach(() => {
  for (const editor of editors.splice(0)) {
    editor._tiptapEditor.destroy();
  }
});

describe("safeLinkHref", () => {
  it("accepts http, https, mailto and relative references", () => {
    expect(safeLinkHref("https://example.com/path?q=1#frag")).toBe(
      "https://example.com/path?q=1#frag",
    );
    expect(safeLinkHref("  http://example.com/ ")).toBe("http://example.com/");
    expect(safeLinkHref("mailto:ada@example.test")).toBe("mailto:ada@example.test");
    expect(safeLinkHref("HTTPS://Example.com")).toBe("HTTPS://Example.com");
    expect(safeLinkHref("/docs/page")).toBe("/docs/page");
    expect(safeLinkHref("#section")).toBe("#section");
    expect(safeLinkHref("?query=1")).toBe("?query=1");
    expect(isSafeLinkHref("https://example.com/")).toBe(true);
  });

  it("rejects empty input, control characters and unsafe or unknown schemes", () => {
    for (const unsafe of [
      "",
      "   ",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "  javascript:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "java script:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "DATA:text/html,hi",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "tel:+1234",
      "//evil.example/path",
      "\u0000https://example.com",
      "https://example.com/\u0007",
      "/path\u0001",
    ]) {
      expect(safeLinkHref(unsafe), JSON.stringify(unsafe)).toBeNull();
      expect(isSafeLinkHref(unsafe), JSON.stringify(unsafe)).toBe(false);
    }
  });
});

describe("turn-into helpers", () => {
  it("lists every target and all are supported by the shared schema", () => {
    const editor = createEditor();
    const items = getTurnIntoItems(editor);
    expect(items.map((item) => item.id)).toEqual(TURN_INTO_TARGETS.map((target) => target.id));
    expect(items.map((item) => item.label)).toEqual([
      "Paragraph",
      "Heading 1",
      "Heading 2",
      "Heading 3",
      "Heading 4",
      "Bullet List",
      "Numbered List",
      "To-do List",
      "Toggle List",
      "Quote",
      "Code Block",
      "Callout",
      "Equation",
    ]);
  });

  it("converts a paragraph with text and a child to every target, preserving content", () => {
    const editor = createEditor();
    expect(editor.document[0]?.type).toBe("paragraph");

    const expectedTypes: Array<[string, string, Record<string, unknown>?]> = [
      ["paragraph", "paragraph"],
      ["heading-1", "heading", { level: 1 }],
      ["heading-2", "heading", { level: 2 }],
      ["heading-3", "heading", { level: 3 }],
      ["heading-4", "heading", { level: 4 }],
      ["bullet-list", "bulletListItem"],
      ["numbered-list", "numberedListItem"],
      ["to-do-list", "checkListItem"],
      ["toggle-list", "toggleListItem"],
      ["quote", "quote"],
      ["code", "codeBlock"],
      ["callout", "callout", { icon: "💡" }],
      ["equation", "equation"],
    ];

    for (const [targetId, expectedType, expectedProps] of expectedTypes) {
      // Start each iteration from a fresh paragraph with text and a child.
      editor.replaceBlocks(editor.document, [
        {
          type: "paragraph",
          content: "Hello parity",
          children: [{ type: "paragraph", content: "Nested child" }],
        },
      ]);
      const blockId = editor.document[0]!.id;
      editor.setTextCursorPosition(blockId, "start");

      const converted = turnIntoBlock(editor, targetId);
      expect(converted, targetId).toBeDefined();
      const current = editor.getBlock(blockId);
      expect(current?.type, targetId).toBe(expectedType);
      if (expectedProps) {
        expect(current?.props, targetId).toMatchObject(expectedProps);
      }
      expect(JSON.stringify(current?.content), targetId).toContain("Hello parity");
      // Children are preserved where the target supports them.
      const supportsChildren = ["equation", "codeBlock"].includes(expectedType) === false;
      if (supportsChildren) {
        expect(current?.children.length, targetId).toBeGreaterThanOrEqual(1);
        expect(JSON.stringify(current?.children), targetId).toContain("Nested child");
      }
      // The converted block is still a valid top-level document block.
      expect(editor.document.some((block) => block.id === blockId)).toBe(true);
    }
  });

  it("returns undefined for unknown targets and leaves the document unchanged", () => {
    const editor = createEditor();
    const id = editor.document[0]!.id;
    editor.setTextCursorPosition(id, "start");
    expect(turnIntoBlock(editor, "not-a-target")).toBeUndefined();
    expect(editor.getBlock(id)?.type).toBe("paragraph");
  });
});

describe("paste configuration", () => {
  it("delegates to BlockNote's default handler with HTML preferred over Markdown", () => {
    const defaultPasteHandler = vi.fn(() => true);
    const result = parityPasteHandler({ defaultPasteHandler });
    expect(result).toBe(true);
    expect(defaultPasteHandler).toHaveBeenCalledTimes(1);
    expect(defaultPasteHandler).toHaveBeenCalledWith({ prioritizeMarkdownOverHTML: false });
    expect(PARITY_PASTE_OPTIONS).toEqual({ prioritizeMarkdownOverHTML: false });
    expect(PARITY_PASTE_OPTIONS.plainTextAsMarkdown).toBeUndefined();
  });
});
