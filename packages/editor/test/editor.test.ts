// biome-ignore-all lint/style/noNonNullAssertion: tests assert lengths before indexing
import { BlockNoteEditor } from "@blocknote/core";
import { parseId } from "@ooorganize/core";
import { describe, expect, it } from "vitest";
import {
  blocksToYDoc,
  DOCUMENT_FRAGMENT,
  type EditorPartialBlock,
  editorSchema,
  yDocToBlocks,
} from "../src/index.js";

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let nextId = 0;
function id(): string {
  nextId += 1;
  return `00000000-0000-4000-8000-${String(nextId).padStart(12, "0")}`;
}

const defaultProps = {
  backgroundColor: "default",
  textColor: "default",
  textAlignment: "left",
} as const;

/** A document with every default block type, a three-level toggle and columns with a toggle. */
function richDocument(): EditorPartialBlock[] {
  return [
    {
      id: id(),
      type: "paragraph",
      props: { textColor: "red", backgroundColor: "blue", textAlignment: "center" },
      content: [
        {
          type: "text",
          text: "Styled",
          styles: {
            bold: true,
            italic: true,
            underline: true,
            strike: true,
            textColor: "orange",
            backgroundColor: "pink",
          },
        },
        { type: "text", text: "code", styles: { code: true } },
        {
          type: "link",
          href: "https://example.com",
          content: [{ type: "text", text: "link", styles: {} }],
        },
      ],
      children: [],
    },
    {
      id: id(),
      type: "heading",
      props: {
        level: 2,
        isToggleable: true,
        textColor: "green",
        backgroundColor: "yellow",
        textAlignment: "right",
      },
      content: [{ type: "text", text: "Heading", styles: {} }],
      children: [
        {
          id: id(),
          type: "paragraph",
          props: defaultProps,
          content: "child",
          children: [],
        },
      ],
    },
    {
      id: id(),
      type: "bulletListItem",
      props: defaultProps,
      content: "bullet",
      children: [],
    },
    {
      id: id(),
      type: "numberedListItem",
      props: { ...defaultProps, start: 3 },
      content: "numbered",
      children: [],
    },
    {
      id: id(),
      type: "checkListItem",
      props: { ...defaultProps, checked: true },
      content: "checked",
      children: [],
    },
    {
      id: id(),
      type: "quote",
      props: { textColor: "default", backgroundColor: "default" },
      content: "quote",
      children: [],
    },
    {
      id: id(),
      type: "codeBlock",
      props: { language: "typescript" },
      content: [{ type: "text", text: "const x = 1;", styles: {} }],
      children: [],
    },
    { id: id(), type: "divider", props: {}, children: [] },
    {
      id: id(),
      type: "audio",
      props: {
        backgroundColor: "gray",
        name: "a.mp3",
        url: "https://example.com/a.mp3",
        caption: "cap",
      },
      children: [],
    },
    {
      id: id(),
      type: "file",
      props: {
        backgroundColor: "gray",
        name: "f.txt",
        url: "https://example.com/f.txt",
        caption: "cap",
      },
      children: [],
    },
    {
      id: id(),
      type: "image",
      props: {
        backgroundColor: "gray",
        name: "i.png",
        url: "https://example.com/i.png",
        caption: "cap",
        previewWidth: 250,
        textAlignment: "center",
      },
      children: [],
    },
    {
      id: id(),
      type: "video",
      props: {
        backgroundColor: "gray",
        name: "v.mp4",
        url: "https://example.com/v.mp4",
        caption: "cap",
        previewWidth: 300,
        textAlignment: "right",
      },
      children: [],
    },
    {
      id: id(),
      type: "table",
      props: { textColor: "default" },
      content: {
        type: "tableContent",
        columnWidths: [120, undefined],
        headerRows: 1,
        rows: [
          {
            cells: [
              [{ type: "text", text: "A1", styles: { bold: true } }],
              [{ type: "text", text: "B1", styles: {} }],
            ],
          },
          {
            cells: [
              [{ type: "text", text: "A2", styles: {} }],
              [{ type: "text", text: "B2", styles: {} }],
            ],
          },
        ],
      },
      children: [],
    },
    {
      id: id(),
      type: "toggleListItem",
      props: defaultProps,
      content: "L1",
      children: [
        {
          id: id(),
          type: "toggleListItem",
          props: defaultProps,
          content: "L2",
          children: [
            {
              id: id(),
              type: "toggleListItem",
              props: defaultProps,
              content: "L3",
              children: [
                {
                  id: id(),
                  type: "paragraph",
                  props: defaultProps,
                  content: "deep",
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      id: id(),
      type: "columnList",
      props: {},
      children: [
        {
          id: id(),
          type: "column",
          props: { widthRatio: 2 },
          children: [
            {
              id: id(),
              type: "toggleListItem",
              props: defaultProps,
              content: "in column",
              children: [
                {
                  id: id(),
                  type: "paragraph",
                  props: defaultProps,
                  content: "toggle child",
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: id(),
          type: "column",
          props: { widthRatio: 1 },
          children: [
            {
              id: id(),
              type: "paragraph",
              props: defaultProps,
              content: "right",
              children: [],
            },
          ],
        },
      ],
    },
  ];
}

interface BlockLike {
  id?: string;
  children?: readonly BlockLike[];
}

function collectIds(blocks: readonly BlockLike[]): string[] {
  const ids: string[] = [];
  for (const block of blocks) {
    if (!block.id) {
      throw new Error("expected a block id");
    }
    ids.push(block.id);
    ids.push(...collectIds(block.children ?? []));
  }
  return ids;
}

describe("document round trip", () => {
  it("keeps ids, props, styles and nesting for every default block type, a three-level toggle and columns with a toggle", () => {
    const source = richDocument();
    const editor = BlockNoteEditor.create({ schema: editorSchema, initialContent: source });
    const original = editor.document;

    const roundTripped = yDocToBlocks(blocksToYDoc(original));

    expect(roundTripped).toEqual(original);
    expect(collectIds(roundTripped)).toEqual(collectIds(original));
    expect(collectIds(roundTripped)).toEqual(collectIds(source));

    const types = new Set<string>();
    editor.forEachBlock((block) => {
      types.add(block.type);
      return true;
    });
    for (const type of [
      "paragraph",
      "heading",
      "bulletListItem",
      "numberedListItem",
      "checkListItem",
      "quote",
      "codeBlock",
      "divider",
      "audio",
      "file",
      "image",
      "video",
      "table",
      "toggleListItem",
      "columnList",
      "column",
    ]) {
      expect(types.has(type)).toBe(true);
    }
  });

  it("writes the document into the named fragment", () => {
    const doc = blocksToYDoc([{ id: id(), type: "paragraph", content: "hello" }]);

    expect(doc.getXmlFragment(DOCUMENT_FRAGMENT).length).toBe(1);
    expect(doc.getXmlFragment("other").length).toBe(0);
  });
});

describe("generated block ids", () => {
  it("are valid, unique UUID v4 values", () => {
    const editor = BlockNoteEditor.create({
      schema: editorSchema,
      initialContent: Array.from({ length: 20 }, (_, index) => ({
        type: "paragraph" as const,
        content: `block ${index}`,
      })),
    });
    const fromEditor = collectIds(editor.document);

    const fromYjs = collectIds(
      yDocToBlocks(
        blocksToYDoc(
          Array.from({ length: 20 }, (_, index) => ({
            type: "paragraph" as const,
            content: `block ${index}`,
          })),
        ),
      ),
    );
    const fromInsert = editor.insertBlocks(
      [{ type: "paragraph", content: "inserted" }],
      editor.document[0]!, // initialContent always has at least one block
      "after",
    );

    const ids = [...fromEditor, ...fromYjs, ...fromInsert.map((block) => block.id)];

    expect(ids).toHaveLength(41);
    expect(new Set(ids).size).toBe(ids.length);
    for (const blockId of ids) {
      expect(parseId(blockId)).not.toBeNull();
      expect(blockId).toMatch(UUID_V4_PATTERN);
    }
  });
});

describe("column placement", () => {
  it("rejects a column outside a columnList (rejected, not repaired)", () => {
    expect(() =>
      BlockNoteEditor.create({
        schema: editorSchema,
        initialContent: [
          {
            id: id(),
            type: "column",
            props: { widthRatio: 1 },
            children: [
              { id: id(), type: "paragraph", props: defaultProps, content: "x", children: [] },
            ],
          },
        ],
      }),
    ).toThrow(/Error creating document from blocks passed/);
  });

  it("keeps a columnList with two columns", () => {
    const editor = BlockNoteEditor.create({
      schema: editorSchema,
      initialContent: richDocument(),
    });
    const list = editor.document.find((block) => block.type === "columnList");
    expect(list?.type).toBe("columnList");
    if (list?.type !== "columnList") {
      throw new Error("expected a columnList");
    }

    expect(list.children.map((column) => column.type)).toEqual(["column", "column"]);
  });
});
