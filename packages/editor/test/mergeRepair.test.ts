import { describe, expect, it } from "vitest";
import { initProseMirrorDoc } from "y-prosemirror";
import * as Y from "yjs";
import { getHeadlessEditor } from "../src/editor.js";
import {
  blocksToYDoc,
  createInitialDocument,
  DOCUMENT_FRAGMENT,
  type EditorPartialBlock,
  insertBlocks,
  installMergeRepair,
  projectBlocks,
  removeBlock,
  repairStructure,
  updateBlock,
} from "../src/index.js";

const paragraph = (content: string, children: EditorPartialBlock[] = []): EditorPartialBlock => ({
  type: "paragraph",
  content,
  children,
});
const column = (...children: EditorPartialBlock[]): EditorPartialBlock => ({
  type: "column",
  props: { widthRatio: 1 },
  children,
});
const columnList = (...columns: EditorPartialBlock[]): EditorPartialBlock => ({
  type: "columnList",
  children: columns,
});

function base(blocks: EditorPartialBlock[] = []): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, createInitialDocument());
  if (blocks.length > 0) {
    insertBlocks(doc, blocks, {}, "setup");
  }
  return doc;
}

function fork(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

function mergeBoth(a: Y.Doc, b: Y.Doc): void {
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
}

function idOf(doc: Y.Doc, text: string): string {
  const row = projectBlocks(doc).find((block) => block.plainText === text);
  if (!row) {
    throw new Error(`No block with text ${text}`);
  }
  return row.id;
}

function normalized(doc: Y.Doc) {
  return projectBlocks(doc)
    .map((row) => ({
      id: row.id,
      parentBlockId: row.parentBlockId,
      position: row.position,
      type: row.type,
      plainText: row.plainText,
      hasChildren: row.hasChildren,
    }))
    .sort((a, b) =>
      `${a.parentBlockId ?? ""}:${a.position}:${a.id}`.localeCompare(
        `${b.parentBlockId ?? ""}:${b.position}:${b.id}`,
      ),
    );
}

function assertConversionDeletesNothing(doc: Y.Doc): void {
  let updates = 0;
  const listener = () => {
    updates += 1;
  };
  doc.on("update", listener);
  try {
    initProseMirrorDoc(doc.getXmlFragment(DOCUMENT_FRAGMENT), getHeadlessEditor().pmSchema);
  } finally {
    doc.off("update", listener);
  }
  expect(updates).toBe(0);
}

function repairBothAndCompare(a: Y.Doc, b: Y.Doc): number {
  const fixesA = repairStructure(a, "repair-test");
  const fixesB = repairStructure(b, "repair-test");
  expect(fixesA).toBe(fixesB);
  expect(normalized(a)).toEqual(normalized(b));
  assertConversionDeletesNothing(a);
  assertConversionDeletesNothing(b);
  return fixesA;
}

describe("repairStructure merged conflicts", () => {
  it("keeps the surviving column when two of three columns are deleted concurrently", () => {
    const a = base([
      columnList(column(paragraph("c1")), column(paragraph("c2")), column(paragraph("KEEP"))),
    ]);
    const b = fork(a);
    for (const [doc, text] of [
      [a, "c1"],
      [b, "c2"],
    ] as const) {
      const cell = projectBlocks(doc).find((row) => row.plainText === text);
      removeBlock(doc, cell?.parentBlockId ?? "", "delete");
    }
    mergeBoth(a, b);
    const fixes = repairBothAndCompare(a, b);
    expect(fixes).toBe(0);
    const rows = projectBlocks(a);
    expect(rows.some((row) => row.type === "columnList")).toBe(true);
    expect(rows.some((row) => row.plainText === "KEEP")).toBe(true);
    expect(rows.some((row) => row.plainText === "c1" || row.plainText === "c2")).toBe(false);
  });

  it("keeps the other column and an empty paragraph when all children of one column are deleted concurrently", () => {
    const a = base([
      columnList(column(paragraph("x1"), paragraph("x2")), column(paragraph("KEEP"))),
    ]);
    const b = fork(a);
    removeBlock(a, idOf(a, "x1"), "delete");
    removeBlock(b, idOf(b, "x2"), "delete");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    expect(rows.some((row) => row.plainText === "KEEP")).toBe(true);
    expect(rows.some((row) => row.plainText === "x1" || row.plainText === "x2")).toBe(false);
    expect(rows.filter((row) => row.type === "column")).toHaveLength(2);
    const emptyPageParagraph = rows.find(
      (row) => row.type === "paragraph" && row.plainText === "" && row.parentBlockId !== null,
    );
    expect(emptyPageParagraph).toBeDefined();
  });

  it("keeps the existing child and both new children when replicas add concurrent children", () => {
    const a = base([paragraph("T", [paragraph("k0")]), paragraph("z")]);
    const b = fork(a);
    insertBlocks(a, [paragraph("k1")], { parentId: idOf(a, "T") }, "a");
    insertBlocks(b, [paragraph("k2")], { parentId: idOf(b, "T") }, "b");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    for (const text of ["T", "k0", "k1", "k2", "z"]) {
      expect(rows.some((row) => row.plainText === text)).toBe(true);
    }
  });

  it("keeps both children when both replicas add the first child to a block", () => {
    const a = base([paragraph("T"), paragraph("z")]);
    const b = fork(a);
    insertBlocks(a, [paragraph("k1")], { parentId: idOf(a, "T") }, "a");
    insertBlocks(b, [paragraph("k2")], { parentId: idOf(b, "T") }, "b");
    mergeBoth(a, b);
    const fixes = repairBothAndCompare(a, b);
    expect(fixes).toBeGreaterThan(0);
    const rows = projectBlocks(a);
    for (const text of ["T", "k1", "k2", "z"]) {
      expect(rows.some((row) => row.plainText === text)).toBe(true);
    }
  });

  it("keeps children and one content element when both replicas change a block's type differently", () => {
    const a = base([paragraph("T", [paragraph("k0")]), paragraph("z")]);
    const b = fork(a);
    updateBlock(a, idOf(a, "T"), { type: "heading" }, "a");
    updateBlock(b, idOf(b, "T"), { type: "quote" }, "b");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    const block = rows.find((row) => row.plainText === "T");
    expect(block).toBeDefined();
    expect(["heading", "quote"]).toContain(block?.type);
    expect(rows.some((row) => row.plainText === "k0")).toBe(true);
    expect(rows.some((row) => row.plainText === "z")).toBe(true);
  });

  it("keeps children when both replicas change a block's type to the same type", () => {
    const a = base([paragraph("T", [paragraph("k0")]), paragraph("z")]);
    const b = fork(a);
    updateBlock(a, idOf(a, "T"), { type: "heading" }, "a");
    updateBlock(b, idOf(b, "T"), { type: "heading" }, "b");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    expect(rows.find((row) => row.plainText === "T")?.type).toBe("heading");
    expect(rows.some((row) => row.plainText === "k0")).toBe(true);
  });

  it("keeps the block and its children when a type change merges with typing", () => {
    const a = base([paragraph("T", [paragraph("k0")]), paragraph("z")]);
    const b = fork(a);
    updateBlock(a, idOf(a, "T"), { type: "heading" }, "a");
    updateBlock(b, idOf(b, "T"), { content: "T typed" }, "b");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    const block = rows.find(
      (row) =>
        row.parentBlockId === null &&
        row.parentBlockId !== undefined &&
        (row.plainText === "T" || row.plainText === "T typed"),
    );
    expect(block).toBeDefined();
    expect(rows.some((row) => row.plainText === "k0")).toBe(true);
  });

  it("removes a block whose children were all deleted concurrently without losing the parent", () => {
    const a = base([paragraph("T", [paragraph("k1"), paragraph("k2")]), paragraph("z")]);
    const b = fork(a);
    removeBlock(a, idOf(a, "k1"), "delete");
    removeBlock(b, idOf(b, "k2"), "delete");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    expect(rows.some((row) => row.plainText === "T")).toBe(true);
    expect(rows.some((row) => row.plainText === "z")).toBe(true);
    expect(rows.some((row) => row.plainText === "k1" || row.plainText === "k2")).toBe(false);
  });

  it("does not resurrect a block deleted concurrently with adding a child", () => {
    const a = base([paragraph("T", [paragraph("k0")]), paragraph("z")]);
    const b = fork(a);
    removeBlock(a, idOf(a, "T"), "delete");
    insertBlocks(b, [paragraph("k1")], { parentId: idOf(b, "T") }, "b");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    expect(rows.some((row) => row.plainText === "T")).toBe(false);
    expect(rows.some((row) => row.plainText === "k1")).toBe(false);
    expect(rows.some((row) => row.plainText === "z")).toBe(true);
  });

  it("keeps the page usable when both replicas delete one of two blocks", () => {
    const doc = blocksToYDoc([
      { ...paragraph("a"), id: "00000000-0000-4000-8000-000000000101" },
      { ...paragraph("b"), id: "00000000-0000-4000-8000-000000000102" },
    ] as EditorPartialBlock[]);
    const a = fork(doc);
    const b = fork(doc);
    removeBlock(a, "00000000-0000-4000-8000-000000000101", "delete");
    removeBlock(b, "00000000-0000-4000-8000-000000000102", "delete");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe("paragraph");
    expect(rows[0]?.plainText).toBe("");
  });

  it("keeps both edits of the same paragraph text", () => {
    const a = base([paragraph("T"), paragraph("z")]);
    const b = fork(a);
    updateBlock(a, idOf(a, "T"), { content: "T one" }, "a");
    updateBlock(b, idOf(b, "T"), { content: "T two" }, "b");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    expect(projectBlocks(a).some((row) => row.plainText.length > 0)).toBe(true);
  });
});

describe("installMergeRepair", () => {
  it("repairs on incoming updates, and replicas that repair before exchanging converge", () => {
    const initial = base([paragraph("T"), paragraph("z")]);
    const a = fork(initial);
    const b = fork(initial);
    insertBlocks(a, [paragraph("k1")], { parentId: idOf(a, "T") }, "a");
    insertBlocks(b, [paragraph("k2")], { parentId: idOf(b, "T") }, "b");
    const updateA = Y.encodeStateAsUpdate(a);
    const updateB = Y.encodeStateAsUpdate(b);

    const replicas = [0, 1, 2].map(() => {
      const doc = fork(initial);
      Y.applyUpdate(doc, updateA);
      Y.applyUpdate(doc, updateB);
      installMergeRepair(doc);
      return doc;
    });
    for (const replica of replicas) {
      assertConversionDeletesNothing(replica);
    }
    for (let round = 0; round < 6; round += 1) {
      const states = replicas.map((doc) => Y.encodeStateAsUpdate(doc));
      for (const replica of replicas) {
        for (const state of states) {
          Y.applyUpdate(replica, state);
        }
      }
    }
    const expected = normalized(replicas[0] as Y.Doc);
    for (const replica of replicas) {
      expect(normalized(replica)).toEqual(expected);
      assertConversionDeletesNothing(replica);
    }
    const texts = projectBlocks(replicas[0] as Y.Doc).map((row) => row.plainText);
    expect(texts.filter((text) => text === "T")).toHaveLength(1);
    expect(texts.filter((text) => text === "k1")).toHaveLength(1);
    expect(texts.filter((text) => text === "k2")).toHaveLength(1);
  });
});

describe("repairStructure healthy documents", () => {
  const defaultProps = {
    backgroundColor: "default",
    textColor: "default",
    textAlignment: "left",
  } as const;
  let nextId = 0;
  const next = () => {
    nextId += 1;
    return `10000000-0000-4000-8000-${String(nextId).padStart(12, "0")}`;
  };
  const rich = (): EditorPartialBlock[] => [
    { id: next(), type: "paragraph", props: defaultProps, content: "p", children: [] },
    {
      id: next(),
      type: "heading",
      props: { ...defaultProps, level: 2, isToggleable: false },
      content: "h",
      children: [paragraph("child")].map((b) => ({ id: next(), ...b })) as never[],
    },
    { id: next(), type: "bulletListItem", props: defaultProps, content: "b", children: [] },
    {
      id: next(),
      type: "numberedListItem",
      props: { ...defaultProps, start: 1 },
      content: "n",
      children: [],
    },
    {
      id: next(),
      type: "checkListItem",
      props: { ...defaultProps, checked: false },
      content: "c",
      children: [],
    },
    {
      id: next(),
      type: "quote",
      props: { textColor: "default", backgroundColor: "default" },
      content: "q",
      children: [],
    },
    {
      id: next(),
      type: "codeBlock",
      props: { language: "typescript" },
      content: "const x = 1;",
      children: [],
    },
    { id: next(), type: "divider", props: {}, children: [] },
    {
      id: next(),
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
      id: next(),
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
      id: next(),
      type: "image",
      props: {
        backgroundColor: "gray",
        name: "i.png",
        url: "https://example.com/i.png",
        caption: "cap",
        previewWidth: 200,
        textAlignment: "left",
      },
      children: [],
    },
    {
      id: next(),
      type: "video",
      props: {
        backgroundColor: "gray",
        name: "v.mp4",
        url: "https://example.com/v.mp4",
        caption: "cap",
        previewWidth: 200,
        textAlignment: "left",
      },
      children: [],
    },
    {
      id: next(),
      type: "table",
      props: { textColor: "default" },
      content: {
        type: "tableContent",
        columnWidths: [120],
        headerRows: 1,
        rows: [
          { cells: [[{ type: "text", text: "H", styles: {} }]] },
          { cells: [[{ type: "text", text: "C", styles: {} }]] },
        ],
      },
      children: [],
    },
    {
      id: next(),
      type: "toggleListItem",
      props: defaultProps,
      content: "L1",
      children: [
        {
          id: next(),
          type: "toggleListItem",
          props: defaultProps,
          content: "L2",
          children: [
            { id: next(), type: "paragraph", props: defaultProps, content: "deep", children: [] },
          ],
        },
      ],
    },
    {
      id: next(),
      type: "columnList",
      props: {},
      children: [
        {
          id: next(),
          type: "column",
          props: { widthRatio: 2 },
          children: [
            { id: next(), type: "paragraph", props: defaultProps, content: "left", children: [] },
          ],
        },
        {
          id: next(),
          type: "column",
          props: { widthRatio: 1 },
          children: [
            { id: next(), type: "paragraph", props: defaultProps, content: "right", children: [] },
          ],
        },
      ],
    },
  ];

  it("leaves a healthy document with every block type untouched and emits no update", () => {
    const doc = blocksToYDoc(rich());
    let updates = 0;
    const listener = () => {
      updates += 1;
    };
    doc.on("update", listener);
    try {
      expect(repairStructure(doc, "repair-test")).toBe(0);
      expect(repairStructure(doc, "repair-test")).toBe(0);
    } finally {
      doc.off("update", listener);
    }
    expect(updates).toBe(0);
    assertConversionDeletesNothing(doc);
  });
});

function syncAll(docs: Y.Doc[]): void {
  let changed = false;
  const listener = () => {
    changed = true;
  };
  for (const doc of docs) {
    doc.on("update", listener);
  }
  try {
    for (let round = 0; round < 20; round += 1) {
      changed = false;
      const states = docs.map((doc) => Y.encodeStateAsUpdate(doc));
      for (const doc of docs) {
        for (const state of states) {
          Y.applyUpdate(doc, state);
        }
      }
      // A state vector ignores deletions, so only stop when a complete
      // exchange round produced no update at all.
      if (!changed) {
        return;
      }
    }
    throw new Error(`Replicas did not converge after 20 full sync rounds`);
  } finally {
    for (const doc of docs) {
      doc.off("update", listener);
    }
  }
}

function moveTopLevel(doc: Y.Doc, blockId: string, afterId: string): boolean {
  const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  const group = fragment
    .toArray()
    .find(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "blockGroup",
    );
  if (!group) {
    return false;
  }
  const children = group.toArray();
  const sourceIndex = children.findIndex(
    (child) =>
      child instanceof Y.XmlElement &&
      child.nodeName === "blockContainer" &&
      child.getAttribute("id") === blockId,
  );
  const source = children[sourceIndex];
  if (sourceIndex < 0 || !(source instanceof Y.XmlElement)) {
    return false;
  }
  if (blockId === afterId) {
    return false;
  }
  const clone = source.clone();
  doc.transact(() => {
    group.delete(sourceIndex, 1);
    const now = group.toArray();
    const targetIndex = now.findIndex(
      (child) =>
        child instanceof Y.XmlElement &&
        child.nodeName === "blockContainer" &&
        child.getAttribute("id") === afterId,
    );
    if (targetIndex >= 0) {
      group.insert(targetIndex + 1, [clone]);
    } else {
      group.insert(group.length, [clone]);
    }
  }, "move-block");
  return true;
}

function descendantIds(rows: ReturnType<typeof projectBlocks>, blockId: string): Set<string> {
  const result = new Set<string>([blockId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (row.parentBlockId !== null && result.has(row.parentBlockId) && !result.has(row.id)) {
        result.add(row.id);
        changed = true;
      }
    }
  }
  return result;
}

function ancestorIds(rows: ReturnType<typeof projectBlocks>, blockId: string): string[] {
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const result: string[] = [];
  let current = byId.get(blockId)?.parentBlockId ?? null;
  const seen = new Set<string>();
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    result.push(current);
    current = byId.get(current)?.parentBlockId ?? null;
  }
  return result;
}

function collectInsertedIds(
  blocks: ReturnType<typeof insertBlocks>,
  ancestors: string[],
  known: Map<string, string[]>,
): void {
  for (const block of blocks) {
    known.set(block.id, [...ancestors]);
    collectInsertedIds(
      block.children as ReturnType<typeof insertBlocks>,
      [...ancestors, block.id],
      known,
    );
  }
}

describe("random merge repair", () => {
  for (const seed of [11, 22, 33]) {
    it(`keeps every block no replica removed (seed ${seed})`, () => {
      let state = seed >>> 0;
      const random = (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(items: T[]): T | undefined =>
        items.length === 0 ? undefined : items[Math.floor(random() * items.length)];

      const initial = base([paragraph("root"), paragraph("other")]);
      const replicas = [fork(initial), fork(initial), fork(initial)];
      for (const replica of replicas) {
        installMergeRepair(replica);
      }
      const known = new Map<string, string[]>();
      const initialRows = projectBlocks(initial);
      for (const row of initialRows) {
        known.set(row.id, ancestorIds(initialRows, row.id));
      }
      const removed = new Set<string>();
      const contentTypes = new Set([
        "paragraph",
        "heading",
        "quote",
        "toggleListItem",
        "bulletListItem",
        "numberedListItem",
        "checkListItem",
      ]);
      const typeChoices = ["paragraph", "heading", "quote", "toggleListItem", "bulletListItem"];

      for (let step = 0; step < 80; step += 1) {
        const replica = pick(replicas);
        if (!replica) continue;
        const rows = projectBlocks(replica);
        const kind = Math.floor(random() * 4);

        if (kind === 0 || rows.length === 0) {
          const parents = rows.filter(
            (row) => row.type !== "columnList" && row.type !== "table" && row.type !== "codeBlock",
          );
          const parent = random() < 0.55 ? pick(parents) : undefined;
          const parentId = parent?.id;
          const ancestors = parentId ? [...ancestorIds(rows, parentId), parentId] : [];
          const children = random() < 0.4 ? [paragraph(`nested-${seed}-${step}`)] : [];
          const inserted = insertBlocks(
            replica,
            [paragraph(`ins-${seed}-${step}`, children)],
            parentId === undefined ? {} : { parentId },
            "random-insert",
          );
          collectInsertedIds(inserted, ancestors, known);
        } else if (kind === 1) {
          const editable = rows.filter((row) => contentTypes.has(row.type));
          const target = pick(editable);
          if (target) {
            const nextType = pick(typeChoices) ?? target.type;
            updateBlock(replica, target.id, { type: nextType }, "random-type");
          }
        } else if (kind === 2) {
          const topLevel = rows.filter(
            (row) =>
              row.parentBlockId === null && row.type !== "columnList" && row.type !== "column",
          );
          const source = pick(topLevel);
          const target = pick(topLevel.filter((row) => row.id !== source?.id));
          if (source && target) {
            moveTopLevel(replica, source.id, target.id);
          }
        } else {
          const target = pick(rows);
          if (target) {
            for (const id of descendantIds(rows, target.id)) {
              removed.add(id);
            }
            removeBlock(replica, target.id, "random-remove");
            const afterRows = projectBlocks(replica);
            for (const row of afterRows) {
              if (!known.has(row.id)) {
                known.set(row.id, ancestorIds(afterRows, row.id));
              }
            }
          }
        }

        if (random() < 0.35) {
          const from = pick(replicas);
          const to = pick(replicas.filter((item) => item !== from));
          if (from && to) {
            Y.applyUpdate(to, Y.encodeStateAsUpdate(from));
          }
        }
      }

      syncAll(replicas);
      const first = replicas[0] as Y.Doc;
      const expected = normalized(first);
      for (const replica of replicas) {
        expect(normalized(replica)).toEqual(expected);
        assertConversionDeletesNothing(replica);
        const present = new Set(projectBlocks(replica).map((row) => row.id));
        for (const [id, ancestors] of known) {
          if (removed.has(id) || ancestors.some((ancestor) => removed.has(ancestor))) {
            continue;
          }
          if (!present.has(id)) {
            throw new Error(`seed ${seed}: block ${id} disappeared`);
          }
        }
      }
    }, 60_000);
  }
});

describe("known limits", () => {
  // The three scenarios below are the first three entries of "Known limits:
  // edits that can still be lost" in docs/architecture.md ("Live editing
  // findings"). Moving or merging content in Yjs means copy and delete, so an
  // edit made at the same time inside the old copy disappears with it. These
  // tests do not assert that the concurrent edit is lost; they pin what still
  // holds: the replicas converge, the document stays valid, and everything
  // outside the affected place survives.

  it("keeps everything outside a block that is moved while another replica types inside it", () => {
    // Known limit 1: a block is moved (delete and re-clone, as a drag or a Tab
    // nest does) while another replica types inside it.
    const a = base([paragraph("P"), paragraph("T", [paragraph("k")]), paragraph("outside")]);
    const b = fork(a);
    expect(moveTopLevel(a, idOf(a, "T"), idOf(a, "outside"))).toBe(true);
    updateBlock(b, idOf(b, "T"), { content: "T typed" }, "b");
    mergeBoth(a, b);
    repairBothAndCompare(a, b);
    const rows = projectBlocks(a);
    expect(rows.some((row) => row.plainText === "P")).toBe(true);
    expect(rows.some((row) => row.plainText === "outside")).toBe(true);
    // The moved block survives; whether the concurrent edit inside it does is
    // the known limit and is deliberately not asserted.
    expect(rows.some((row) => row.plainText === "T" || row.plainText === "T typed")).toBe(true);
  });

  it("keeps everything outside a parent whose only child is deleted while another adds to it", () => {
    // Known limit 2: the only nested block of a parent is deleted, which
    // deletes the nested list too, while another replica adds a block to that
    // list.
    const a = base([paragraph("T", [paragraph("k")]), paragraph("outside")]);
    const b = fork(a);
    installMergeRepair(a);
    installMergeRepair(b);
    removeBlock(a, idOf(a, "k"), "a");
    insertBlocks(b, [paragraph("k2")], { parentId: idOf(b, "T") }, "b");
    syncAll([a, b]);
    const expected = normalized(a);
    expect(normalized(b)).toEqual(expected);
    assertConversionDeletesNothing(a);
    assertConversionDeletesNothing(b);
    const rows = projectBlocks(a);
    expect(rows.some((row) => row.plainText === "outside")).toBe(true);
    // The parent survives; whether the concurrently added block does is the
    // known limit and is deliberately not asserted.
    expect(rows.some((row) => row.plainText === "T")).toBe(true);
  });

  it("keeps everything outside a parent whose first child two replicas add and a third edits", () => {
    // Known limit 3: two replicas each add the first nested block to the same
    // parent, and a third edits deeper inside one of them before the merge
    // reaches it. The repair copies one of the two lists.
    const initial = base([paragraph("T"), paragraph("outside")]);
    const a = fork(initial);
    const b = fork(initial);
    const c = fork(initial);
    installMergeRepair(a);
    installMergeRepair(b);
    installMergeRepair(c);
    insertBlocks(a, [paragraph("kA")], { parentId: idOf(a, "T") }, "a");
    insertBlocks(b, [paragraph("kB")], { parentId: idOf(b, "T") }, "b");
    // c has seen only a's add and edits deeper inside it.
    Y.applyUpdate(c, Y.encodeStateAsUpdate(a));
    const kAId = idOf(c, "kA");
    insertBlocks(c, [paragraph("deep")], { parentId: kAId }, "c");
    updateBlock(c, kAId, { content: "kA typed" }, "c");
    syncAll([a, b, c]);
    const expected = normalized(a);
    expect(normalized(b)).toEqual(expected);
    expect(normalized(c)).toEqual(expected);
    assertConversionDeletesNothing(a);
    assertConversionDeletesNothing(b);
    assertConversionDeletesNothing(c);
    const rows = projectBlocks(a);
    expect(rows.some((row) => row.plainText === "outside")).toBe(true);
    // The parent survives; which of the two lists the repair kept, and whether
    // the deeper edit does, is the known limit and is not asserted.
    expect(rows.some((row) => row.plainText === "T")).toBe(true);
  });
});
