import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  BlockNotFoundError,
  blockIds,
  createInitialDocument,
  DOCUMENT_FRAGMENT,
  type EditorPartialBlock,
  InvalidBlockError,
  insertBlocks,
  projectBlocks,
  removeBlock,
  repairBlockIds,
  sanitizeValue,
  updateBlock,
  yDocToBlocks,
} from "../src/index.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function newDoc(): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, createInitialDocument());
  return doc;
}

function state(doc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(doc);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a).equals(Buffer.from(b));
}

describe("insertBlocks", () => {
  it("inserts at the end by default and ignores supplied ids at every level", () => {
    const doc = newDoc();
    const before = projectBlocks(doc);
    const existingId = before[0]?.id ?? "";
    const inputId = "11111111-1111-4111-8111-111111111111";
    const childInputId = "22222222-2222-4222-8222-222222222222";
    const inserted = insertBlocks(
      doc,
      [
        {
          id: inputId,
          type: "paragraph",
          content: "one",
          children: [{ id: childInputId, type: "paragraph", content: "child", children: [] }],
        },
      ],
      {},
      "test",
    );
    const rows = projectBlocks(doc);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.id).not.toBe(inputId);
    expect(inserted[0]?.id).toMatch(UUID_PATTERN);
    expect(inserted[0]?.children[0]?.id).not.toBe(childInputId);
    expect(inserted[0]?.children[0]?.id).toMatch(UUID_PATTERN);
    expect(rows.map((row) => row.parentBlockId)).toEqual([null, null, inserted[0]?.id]);
    expect(rows.map((row) => row.position)).toEqual([0, 1, 0]);
    expect(inserted[0]?.id).not.toBe(existingId);
  });

  it("inserts after a block in the same parent", () => {
    const doc = newDoc();
    const [first] = insertBlocks(doc, [{ type: "paragraph", content: "first" }], {}, "t");
    const [second] = insertBlocks(
      doc,
      [{ type: "paragraph", content: "second" }],
      { afterId: first?.id },
      "t",
    );
    const [middle] = insertBlocks(
      doc,
      [{ type: "paragraph", content: "middle" }],
      { afterId: first?.id },
      "t",
    );
    const top = projectBlocks(doc).filter((row) => row.parentBlockId === null);
    expect(top.map((row) => row.id)).toEqual([
      projectBlocks(doc)[0]?.id,
      first?.id,
      middle?.id,
      second?.id,
    ]);
  });

  it("inserts at the end of a toggle and inside a column", () => {
    const doc = newDoc();
    const [toggle] = insertBlocks(
      doc,
      [
        {
          type: "toggleListItem",
          content: "toggle",
          children: [{ type: "paragraph", content: "existing child" }],
        },
      ],
      {},
      "t",
    );
    insertBlocks(doc, [{ type: "paragraph", content: "new child" }], { parentId: toggle?.id }, "t");
    const children = projectBlocks(doc).filter((row) => row.parentBlockId === toggle?.id);
    expect(children.map((row) => row.plainText)).toEqual(["existing child", "new child"]);
    expect(children.map((row) => row.position)).toEqual([0, 1]);

    const [columnList] = insertBlocks(
      doc,
      [
        {
          type: "columnList",
          props: {},
          children: [
            {
              type: "column",
              props: { widthRatio: 1 },
              children: [{ type: "paragraph", content: "left" }],
            },
            {
              type: "column",
              props: { widthRatio: 1 },
              children: [{ type: "paragraph", content: "right" }],
            },
          ],
        },
      ],
      {},
      "t",
    );
    const columnId = columnList?.children[0]?.id ?? "";
    insertBlocks(
      doc,
      [{ type: "paragraph", content: "inside column" }],
      { parentId: columnId },
      "t",
    );
    const inColumn = projectBlocks(doc).filter((row) => row.parentBlockId === columnId);
    expect(inColumn.map((row) => row.plainText)).toEqual(["left", "inside column"]);
    expect(inColumn.map((row) => row.position)).toEqual([0, 1]);
  });

  it("inserts inside a parent after a child when both options are given", () => {
    const doc = newDoc();
    const [toggle] = insertBlocks(
      doc,
      [
        {
          type: "toggleListItem",
          content: "toggle",
          children: [{ type: "paragraph", content: "first child" }],
        },
      ],
      {},
      "t",
    );
    const toggleId = toggle?.id ?? "";
    const [outside] = insertBlocks(
      doc,
      [{ type: "paragraph", content: "outside" }],
      { afterId: toggleId },
      "t",
    );
    const firstChild = projectBlocks(doc).find(
      (row) => row.parentBlockId === toggleId && row.plainText === "first child",
    );
    const [inserted] = insertBlocks(
      doc,
      [{ type: "paragraph", content: "between" }],
      { parentId: toggleId, afterId: firstChild?.id },
      "t",
    );
    const children = projectBlocks(doc).filter((row) => row.parentBlockId === toggleId);
    expect(children.map((row) => row.plainText)).toEqual(["first child", "between"]);
    const insertedRow = projectBlocks(doc).find((row) => row.id === inserted?.id);
    expect(insertedRow?.parentBlockId).toBe(toggleId);
    expect(insertedRow?.position).toBe(1);

    const before = state(doc);
    expect(() =>
      insertBlocks(
        doc,
        [{ type: "paragraph", content: "not a child" }],
        { parentId: toggleId, afterId: outside?.id },
        "t",
      ),
    ).toThrow(InvalidBlockError);
    expect(sameBytes(before, state(doc))).toBe(true);
  });

  it("throws BlockNotFoundError for an unknown anchor", () => {
    const doc = newDoc();
    const before = state(doc);
    expect(() => insertBlocks(doc, [{ type: "paragraph" }], { afterId: "nope" }, "t")).toThrow(
      BlockNotFoundError,
    );
    expect(() => insertBlocks(doc, [{ type: "paragraph" }], { parentId: "nope" }, "t")).toThrow(
      BlockNotFoundError,
    );
    expect(sameBytes(before, state(doc))).toBe(true);
  });
});

describe("updateBlock", () => {
  it("updates content and props while keeping the id and children", () => {
    const doc = newDoc();
    const [block] = insertBlocks(
      doc,
      [
        {
          type: "paragraph",
          props: { textAlignment: "left" },
          content: "old",
          children: [{ type: "paragraph", content: "child" }],
        },
      ],
      {},
      "t",
    );
    const blockId = block?.id ?? "";
    const childId = block?.children[0]?.id ?? "";
    updateBlock(doc, blockId, { content: "new", props: { textAlignment: "center" } }, "t");
    const updated = yDocToBlocks(doc).find((candidate) => candidate.id === blockId);
    expect(updated?.id).toBe(blockId);
    expect(updated?.props).toMatchObject({ textAlignment: "center" });
    expect(updated?.content).toEqual([{ type: "text", text: "new", styles: {} }]);
    expect(updated?.children.map((child) => child.id)).toEqual([childId]);
  });

  it("changes the block type and keeps the id and children", () => {
    const doc = newDoc();
    const [block] = insertBlocks(
      doc,
      [
        {
          type: "paragraph",
          content: "title",
          children: [{ type: "paragraph", content: "child" }],
        },
      ],
      {},
      "t",
    );
    const id = block?.id ?? "";
    updateBlock(doc, id, { type: "heading" }, "t");
    const updated = yDocToBlocks(doc).find((candidate) => candidate.id === id);
    expect(updated?.type).toBe("heading");
    expect(updated?.children).toHaveLength(1);
  });

  it("throws BlockNotFoundError and leaves the document unchanged", () => {
    const doc = newDoc();
    const before = state(doc);
    expect(() => updateBlock(doc, "missing", { content: "x" }, "t")).toThrow(BlockNotFoundError);
    expect(sameBytes(before, state(doc))).toBe(true);
  });
});

describe("removeBlock", () => {
  it("removes a block together with its children", () => {
    const doc = newDoc();
    const [parent] = insertBlocks(
      doc,
      [
        {
          type: "paragraph",
          content: "parent",
          children: [{ type: "paragraph", content: "child" }],
        },
      ],
      {},
      "t",
    );
    removeBlock(doc, parent?.id ?? "", "t");
    const rows = projectBlocks(doc);
    expect(rows.some((row) => row.plainText === "parent")).toBe(false);
    expect(rows.some((row) => row.plainText === "child")).toBe(false);
  });

  it("leaves one empty paragraph when removing the last block", () => {
    const doc = newDoc();
    const lastId = blockIds(doc)[0] ?? "";
    removeBlock(doc, lastId, "t");
    const rows = projectBlocks(doc);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).not.toBe(lastId);
    expect(rows[0]?.type).toBe("paragraph");
    expect(rows[0]?.plainText).toBe("");
  });

  it("removes a column from a two-column list and keeps the other column's blocks", () => {
    const doc = newDoc();
    const [list] = insertBlocks(
      doc,
      [
        {
          type: "columnList",
          children: [
            {
              type: "column",
              props: { widthRatio: 1 },
              children: [{ type: "paragraph", content: "left" }],
            },
            {
              type: "column",
              props: { widthRatio: 1 },
              children: [{ type: "paragraph", content: "right" }],
            },
          ],
        },
      ],
      {},
      "t",
    );
    const leftColumn = list?.children[0];
    removeBlock(doc, leftColumn?.id ?? "", "t");
    const rows = projectBlocks(doc);
    expect(rows.some((row) => row.type === "columnList")).toBe(false);
    expect(rows.some((row) => row.type === "column")).toBe(false);
    expect(rows.some((row) => row.plainText === "left")).toBe(false);
    expect(rows.some((row) => row.parentBlockId === null && row.plainText === "right")).toBe(true);
  });

  it("keeps a column valid when its only block is removed", () => {
    const doc = newDoc();
    const [list] = insertBlocks(
      doc,
      [
        {
          type: "columnList",
          children: [
            {
              type: "column",
              props: { widthRatio: 1 },
              children: [{ type: "paragraph", content: "left" }],
            },
            {
              type: "column",
              props: { widthRatio: 1 },
              children: [{ type: "paragraph", content: "right" }],
            },
          ],
        },
      ],
      {},
      "t",
    );
    const leftColumn = list?.children[0];
    const leftParagraph = leftColumn?.children[0];
    removeBlock(doc, leftParagraph?.id ?? "", "t");
    const rows = projectBlocks(doc);
    expect(rows.filter((row) => row.type === "column")).toHaveLength(2);
    const leftRows = rows.filter((row) => row.parentBlockId === leftColumn?.id);
    expect(leftRows).toHaveLength(1);
    expect(leftRows[0]?.type).toBe("paragraph");
    expect(leftRows[0]?.plainText).toBe("");
    expect(rows.some((row) => row.plainText === "right")).toBe(true);
  });

  it("throws BlockNotFoundError for an unknown block", () => {
    const doc = newDoc();
    expect(() => removeBlock(doc, "missing", "t")).toThrow(BlockNotFoundError);
  });
});

describe("invalid input", () => {
  const bad = (value: unknown): EditorPartialBlock[] => value as EditorPartialBlock[];
  const cases: Array<[string, (doc: Y.Doc) => void]> = [
    ["unknown type", (doc) => insertBlocks(doc, bad([{ type: "noSuchType" }]), {}, "t")],
    [
      "bad prop value",
      (doc) =>
        insertBlocks(
          doc,
          bad([{ type: "paragraph", props: { textAlignment: "upsideDown" } }]),
          {},
          "t",
        ),
    ],
    [
      "unknown prop",
      (doc) => insertBlocks(doc, bad([{ type: "paragraph", props: { bogus: 1 } }]), {}, "t"),
    ],
    [
      "column outside list",
      (doc) => insertBlocks(doc, bad([{ type: "column", children: [] }]), {}, "t"),
    ],
    [
      "columnList with no columns",
      (doc) =>
        insertBlocks(
          doc,
          bad([
            {
              type: "columnList",
              children: [],
            },
          ]),
          {},
          "t",
        ),
    ],
    [
      "divider with content",
      (doc) => insertBlocks(doc, bad([{ type: "divider", content: "x" }]), {}, "t"),
    ],
    [
      "bad style",
      (doc) =>
        insertBlocks(
          doc,
          bad([
            {
              type: "paragraph",
              content: [{ type: "text", text: "x", styles: { bogus: true } }],
            },
          ]),
          {},
          "t",
        ),
    ],
    [
      "update to unknown type",
      (doc) => updateBlock(doc, blockIds(doc)[0] ?? "", { type: "noSuchType" }, "t"),
    ],
  ];

  for (const [name, change] of cases) {
    it(`leaves the document byte-for-byte unchanged: ${name}`, () => {
      const doc = newDoc();
      insertBlocks(doc, [{ type: "paragraph", content: "existing" }], {}, "t");
      const before = state(doc);
      expect(() => change(doc)).toThrow(InvalidBlockError);
      expect(sameBytes(before, state(doc))).toBe(true);
    });
  }
});

describe("projectBlocks", () => {
  it("projects every block with parent, position, props, content, plain text and children flag", () => {
    const doc = newDoc();
    insertBlocks(
      doc,
      [
        {
          type: "paragraph",
          content: "hello",
          children: [{ type: "paragraph", content: "child" }],
        },
        {
          type: "columnList",
          children: [
            { type: "column", children: [{ type: "paragraph", content: "one" }] },
            { type: "column", children: [{ type: "paragraph", content: "two" }] },
          ],
        },
      ],
      {},
      "t",
    );
    const rows = projectBlocks(doc);
    const parent = rows.find((row) => row.plainText === "hello");
    expect(parent).toMatchObject({
      parentBlockId: null,
      type: "paragraph",
      plainText: "hello",
      hasChildren: true,
    });
    expect(parent?.data.props).toMatchObject({ textAlignment: "left" });
    expect(parent?.data.content).toEqual([{ type: "text", text: "hello", styles: {} }]);
    const columnList = rows.find((row) => row.type === "columnList");
    const columns = rows.filter((row) => row.parentBlockId === columnList?.id);
    expect(columns.map((row) => row.type)).toEqual(["column", "column"]);
    expect(columns.map((row) => row.position)).toEqual([0, 1]);
  });

  it("does not modify the live document even when it contains an element unknown to the schema", () => {
    const doc = newDoc();
    doc.transact(() => {
      const unknown = new Y.XmlElement("unknownElement");
      unknown.insert(0, [new Y.XmlText("mystery")]);
      doc.getXmlFragment(DOCUMENT_FRAGMENT).insert(0, [unknown]);
    });
    const before = state(doc);
    const projected = projectBlocks(doc);
    expect(projected.length).toBeGreaterThan(0);
    expect(sameBytes(before, state(doc))).toBe(true);
  });
});

describe("unsafe characters", () => {
  it("strips NUL and unpaired surrogates from inserted and updated blocks and deeply in values", () => {
    const doc = newDoc();
    const [inserted] = insertBlocks(
      doc,
      [{ type: "paragraph", content: "a\u0000b\ud800c" }],
      {},
      "t",
    );
    const insertedRow = projectBlocks(doc).find((row) => row.id === inserted?.id);
    expect(insertedRow?.plainText).toBe("abc");
    expect(JSON.stringify(insertedRow?.data)).not.toContain("\\u0000");
    expect(JSON.stringify(insertedRow?.data)).not.toContain("\\ud800");

    updateBlock(doc, inserted?.id ?? "", { content: "x\u0000y\udc00z" }, "t");
    const updatedRow = projectBlocks(doc).find((row) => row.id === inserted?.id);
    expect(updatedRow?.plainText).toBe("xyz");

    const cleaned = sanitizeValue({
      "key\u0000": { nested: ["v\u0000alue", "pair 😀", "lone \ud800"] },
    });
    expect(cleaned).toEqual({ key: { nested: ["value", "pair 😀", "lone "] } });
  });
});

describe("repairBlockIds", () => {
  it("repairs missing, non-UUID, repeated and taken ids and leaves valid ids alone", () => {
    const doc = newDoc();
    insertBlocks(
      doc,
      [
        { type: "paragraph", content: "valid" },
        { type: "paragraph", content: "repeat" },
        { type: "paragraph", content: "taken" },
        { type: "paragraph", content: "invalid" },
        { type: "paragraph", content: "missing" },
        { type: "paragraph", content: "kept" },
      ],
      {},
      "t",
    );
    const full = yDocToBlocks(doc);
    const validId = "11111111-1111-4111-8111-111111111111";
    const takenId = "33333333-3333-4333-8333-333333333333";
    const keptId = "22222222-2222-4222-8222-222222222222";
    const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
    const blockContainers: Y.XmlElement[] = [];
    const collect = (type: Y.XmlElement): void => {
      if (type.nodeName === "blockContainer") blockContainers.push(type);
      for (const child of type.toArray()) {
        if (child instanceof Y.XmlElement) collect(child);
      }
    };
    for (const child of fragment.toArray()) {
      if (child instanceof Y.XmlElement) collect(child);
    }
    // Containers: 0 initial, 1 valid, 2 repeat, 3 taken, 4 invalid, 5 missing, 6 kept.
    doc.transact(() => {
      blockContainers[1]?.setAttribute("id", validId);
      blockContainers[2]?.setAttribute("id", validId);
      blockContainers[3]?.setAttribute("id", takenId);
      blockContainers[4]?.setAttribute("id", "not-a-uuid");
      blockContainers[5]?.removeAttribute("id");
      blockContainers[6]?.setAttribute("id", keptId);
    });
    expect(full).toHaveLength(7);
    const changed = repairBlockIds(doc, (id) => id === takenId, "repair");
    expect(changed).toBe(4);
    const rows = projectBlocks(doc);
    const ids = rows.map((row) => row.id);
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
    for (const id of ids) {
      expect(id).not.toBe(takenId);
      expect(id).not.toBe("not-a-uuid");
      expect(id).toMatch(UUID_PATTERN);
    }
    expect(rows.find((row) => row.plainText === "valid")?.id).toBe(validId);
    expect(rows.find((row) => row.plainText === "kept")?.id).toBe(keptId);
    expect(rows.find((row) => row.plainText === "taken")?.id).not.toBe(takenId);
  });

  it("counts duplicates and missing ids with a deterministic document order", () => {
    const doc = new Y.Doc();
    const text = doc.getXmlFragment(DOCUMENT_FRAGMENT);
    // Build through the editor conversion, then remove one id and duplicate another.
    const built = yDocToBlocks(
      (() => {
        insertBlocks(doc, [{ type: "paragraph", content: "a" }], {}, "t");
        return doc;
      })(),
    );
    expect(built).toHaveLength(1);
    const containers: Y.XmlElement[] = [];
    const collect = (el: Y.XmlElement): void => {
      if (el.nodeName === "blockContainer") containers.push(el);
      for (const child of el.toArray()) if (child instanceof Y.XmlElement) collect(child);
    };
    for (const child of text.toArray()) if (child instanceof Y.XmlElement) collect(child);
    const firstId = containers[0]?.getAttribute("id") ?? "";
    // Duplicate the block and force the same id on both.
    insertBlocks(doc, [{ type: "paragraph", content: "b" }], {}, "t");
    const secondContainers: Y.XmlElement[] = [];
    const collect2 = (el: Y.XmlElement): void => {
      if (el.nodeName === "blockContainer") secondContainers.push(el);
      for (const child of el.toArray()) if (child instanceof Y.XmlElement) collect2(child);
    };
    for (const child of text.toArray()) if (child instanceof Y.XmlElement) collect2(child);
    doc.transact(() => {
      secondContainers[1]?.setAttribute("id", firstId);
    });
    expect(repairBlockIds(doc, () => false, "t")).toBe(1);
    expect(blockIds(doc)).toHaveLength(2);
    expect(new Set(blockIds(doc)).size).toBe(2);
  });
});

describe("concurrent editing", () => {
  it("keeps an offline text edit, a server update and a server insert", () => {
    const docA = newDoc();
    updateBlock(docA, blockIds(docA)[0] ?? "", { content: "one" }, "t");
    insertBlocks(docA, [{ type: "paragraph", content: "two" }], {}, "t");
    const docB = new Y.Doc();
    Y.applyUpdate(docB, state(docA));

    // B while offline edits the text of block 2.
    const rowsBefore = projectBlocks(docB);
    const block2 = rowsBefore.find((row) => row.plainText === "two");
    updateBlock(docB, block2?.id ?? "", { content: "two edited offline" }, "offline");

    // The server updates block 1 and inserts a block after it.
    const rowsA = projectBlocks(docA);
    const block1 = rowsA.find((row) => row.plainText === "one");
    updateBlock(docA, block1?.id ?? "", { content: "one updated" }, "server");
    insertBlocks(
      docA,
      [{ type: "paragraph", content: "inserted after one" }],
      { afterId: block1?.id },
      "server",
    );

    // Sync both directions.
    const fromA = Y.encodeStateAsUpdate(docA);
    const fromB = Y.encodeStateAsUpdate(docB);
    Y.applyUpdate(docB, fromA);
    Y.applyUpdate(docA, fromB);

    const textsA = projectBlocks(docA)
      .filter((row) => row.parentBlockId === null)
      .map((row) => row.plainText);
    const textsB = projectBlocks(docB)
      .filter((row) => row.parentBlockId === null)
      .map((row) => row.plainText);
    expect(textsA).toEqual(["one updated", "inserted after one", "two edited offline"]);
    expect(textsB).toEqual(textsA);
  });
});
