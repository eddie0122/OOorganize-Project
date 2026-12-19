import { describe, expect, it } from "vitest";
import {
  initProseMirrorDoc,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror";
import * as Y from "yjs";
import { getHeadlessEditor } from "../src/editor.js";
import {
  applyUpdateWithRecovery,
  blocksToYDoc,
  createInitialDocument,
  DOCUMENT_FRAGMENT,
  deterministicUuid,
  type EditorPartialBlock,
  insertBlocks,
  installMergeRepair,
  projectBlocks,
  repairStructure,
} from "../src/index.js";

const schema = getHeadlessEditor().pmSchema;

interface JsonMark {
  type: string;
  attrs?: Record<string, unknown>;
}

interface JsonNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: JsonNode[];
  text?: string;
  marks?: JsonMark[];
}

type ProseMirrorDocument = ReturnType<typeof initProseMirrorDoc>["doc"];

interface EditorClient {
  doc: Y.Doc;
  updates: Uint8Array[];
  pm: ProseMirrorDocument;
  meta: ReturnType<typeof initProseMirrorDoc>["meta"];
  render(): void;
  write(json: JsonNode): ProseMirrorDocument;
  edit(fn: (json: JsonNode) => void): ProseMirrorDocument;
}

const fixedId = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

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

function serverWith(blocks: EditorPartialBlock[]): Y.Doc {
  const source = blocksToYDoc(blocks);
  const server = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(server, Y.encodeStateAsUpdate(source));
  } finally {
    source.destroy();
  }
  installMergeRepair(server);
  return server;
}

let nextClientId = 101;

function openClient(serverDoc: Y.Doc, clientId = nextClientId++): EditorClient {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(serverDoc));
  installMergeRepair(doc);
  const updates: Uint8Array[] = [];
  doc.on("update", (update, origin) => {
    if (origin !== "server") {
      updates.push(update);
    }
  });
  const client: EditorClient = {
    doc,
    updates,
    pm: undefined as unknown as ProseMirrorDocument,
    meta: undefined as unknown as EditorClient["meta"],
    render() {
      const parsed = initProseMirrorDoc(doc.getXmlFragment(DOCUMENT_FRAGMENT), schema);
      client.pm = parsed.doc;
      client.meta = parsed.meta;
    },
    write(json) {
      const next = schema.nodeFromJSON(stripEmptyGroups(json)) as ProseMirrorDocument;
      updateYFragment(doc, doc.getXmlFragment(DOCUMENT_FRAGMENT), next, client.meta);
      client.render();
      return next;
    },
    edit(fn) {
      const json = client.pm.toJSON() as JsonNode;
      fn(json);
      return client.write(json);
    },
  };
  client.render();
  return client;
}

function stripEmptyGroups(node: JsonNode): JsonNode {
  if (node.content !== undefined) {
    node.content = node.content.filter(
      (child) => !(child.type === "blockGroup" && (child.content ?? []).length === 0),
    );
    for (const child of node.content) {
      stripEmptyGroups(child);
    }
  }
  return node;
}

function deliver(server: Y.Doc, client: EditorClient): void {
  if (client.updates.length === 0) {
    return;
  }
  const update =
    client.updates.length === 1
      ? (client.updates[0] as Uint8Array)
      : Y.mergeUpdates(client.updates);
  client.updates.length = 0;
  applyUpdateWithRecovery(server, update, "client");
}

function receive(server: Y.Doc, client: EditorClient): void {
  Y.applyUpdate(
    client.doc,
    Y.encodeStateAsUpdate(server, Y.encodeStateVector(client.doc)),
    "server",
  );
  client.render();
}

function settle(server: Y.Doc, clients: EditorClient[]): void {
  for (let round = 0; round < 8; round += 1) {
    for (const client of clients) {
      deliver(server, client);
    }
    for (const client of clients) {
      receive(server, client);
    }
    const snapshot = JSON.stringify(projectBlocks(server));
    if (clients.every((client) => JSON.stringify(projectBlocks(client.doc)) === snapshot)) {
      return;
    }
  }
  throw new Error("Copies did not converge");
}

function rootGroup(json: JsonNode): JsonNode {
  const group = json.content?.[0];
  if (!group) {
    throw new Error("No root group");
  }
  return group;
}

function blockId(node: JsonNode): string | null {
  const id = node.attrs?.id;
  return typeof id === "string" ? id : null;
}

function locateBlock(
  json: JsonNode,
  id: string,
): { node: JsonNode; siblings: JsonNode[]; index: number } | null {
  const content = json.content ?? [];
  for (let index = 0; index < content.length; index += 1) {
    const node = content[index];
    if (!node) {
      continue;
    }
    if (node.type === "blockContainer" && blockId(node) === id) {
      return { node, siblings: content, index };
    }
    const found = locateBlock(node, id);
    if (found) {
      return found;
    }
  }
  return null;
}

function mustLocateBlock(
  json: JsonNode,
  id: string,
): { node: JsonNode; siblings: JsonNode[]; index: number } {
  const found = locateBlock(json, id);
  if (!found) {
    throw new Error(`Missing block ${id}`);
  }
  return found;
}

function moveBlock(
  json: JsonNode,
  movingId: string,
  relativeId: string,
  placement: "before" | "after",
): void {
  const source = mustLocateBlock(json, movingId);
  const [moving] = source.siblings.splice(source.index, 1);
  if (!moving) {
    throw new Error(`Missing moved block ${movingId}`);
  }
  const relative = mustLocateBlock(json, relativeId);
  relative.siblings.splice(relative.index + (placement === "after" ? 1 : 0), 0, moving);
}

function blockContent(json: JsonNode, id: string): JsonNode {
  const content = mustLocateBlock(json, id).node.content?.[0];
  if (!content) {
    throw new Error(`Missing block content ${id}`);
  }
  return content;
}

function setBlockText(json: JsonNode, id: string, text: string): void {
  const content = blockContent(json, id);
  if (text.length === 0) {
    delete content.content;
    return;
  }
  content.content = [{ type: "text", text }];
}

function setBlockContent(json: JsonNode, id: string, nodes: JsonNode[] | undefined): void {
  const content = blockContent(json, id);
  if (nodes === undefined || nodes.length === 0) {
    delete content.content;
    return;
  }
  content.content = nodes;
}

function appendBlockText(json: JsonNode, id: string, text: string): void {
  const content = blockContent(json, id);
  const nodes = content.content ?? [];
  const last = nodes[nodes.length - 1];
  if (last && last.type === "text") {
    last.text = `${last.text ?? ""}${text}`;
  } else {
    nodes.push({ type: "text", text });
  }
  content.content = nodes;
}

function yBlockContainers(doc: Y.Doc): Y.XmlElement[] {
  const result: Y.XmlElement[] = [];
  const walk = (parent: Y.XmlFragment | Y.XmlElement): void => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlElement) {
        if (child.nodeName === "blockContainer") {
          result.push(child);
        }
        walk(child);
      }
    }
  };
  walk(doc.getXmlFragment(DOCUMENT_FRAGMENT));
  return result;
}

function yBlockById(doc: Y.Doc, id: string): Y.XmlElement {
  const found = yBlockContainers(doc).find((element) => element.getAttribute("id") === id);
  if (!found) {
    throw new Error(`Missing Y block ${id}`);
  }
  return found;
}

function yTexts(doc: Y.Doc, id: string): string[] {
  const content = yBlockById(doc, id).toArray()[0];
  if (!(content instanceof Y.XmlElement)) {
    return [];
  }
  return content
    .toArray()
    .filter((child): child is Y.XmlText => child instanceof Y.XmlText)
    .map((text) => (text.toDelta() as { insert: string }[]).map((op) => op.insert).join(""));
}

function pmJsonOf(doc: Y.Doc): JsonNode {
  return yXmlFragmentToProseMirrorRootNode(
    doc.getXmlFragment(DOCUMENT_FRAGMENT),
    schema,
  ).toJSON() as JsonNode;
}

function contentText(node: JsonNode): string {
  return (node.content ?? [])
    .map((child) => (child.type === "text" ? (child.text ?? "") : "\n"))
    .join("");
}

function blockContentText(json: JsonNode, id: string): string {
  return contentText(blockContent(json, id));
}

function sortedCharacters(text: string): string {
  return [...text].sort().join("");
}

function expectRowsEqual(docs: Y.Doc[]): void {
  const expected = JSON.stringify(projectBlocks(docs[0] as Y.Doc));
  for (const doc of docs.slice(1)) {
    expect(JSON.stringify(projectBlocks(doc))).toBe(expected);
  }
}

function uniqueBlockIds(doc: Y.Doc): string[] {
  return yBlockContainers(doc).map((element) => String(element.getAttribute("id")));
}

function expectValidDocument(doc: Y.Doc): void {
  const clone = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc));
    expect(repairStructure(clone, "check")).toBe(0);
  } finally {
    clone.destroy();
  }
}

describe("real editor path", () => {
  it("keeps other block containers when a block moves", () => {
    const ids = [fixedId(1), fixedId(2), fixedId(3), fixedId(4)];
    const server = serverWith([
      { id: ids[0], type: "paragraph", content: "a" },
      { id: ids[1], type: "paragraph", content: "b" },
      { id: ids[2], type: "paragraph", content: "cat" },
      { id: ids[3], type: "paragraph", content: "ab" },
    ]);
    const client = openClient(server, 110);
    const before = new Map(ids.slice(1).map((id) => [id, yBlockById(client.doc, id)] as const));
    client.edit((json) => {
      const group = rootGroup(json);
      const blocks = group.content ?? [];
      const [first] = blocks.splice(0, 1);
      if (first) {
        blocks.push(first);
      }
      group.content = blocks;
    });
    for (const id of ids.slice(1)) {
      expect(yBlockById(client.doc, id)).toBe(before.get(id));
    }
    expect(projectBlocks(client.doc).map((row) => row.id)).toEqual([
      ids[1] as string,
      ids[2] as string,
      ids[3] as string,
      ids[0] as string,
    ]);
  });

  describe("typing in a block moved at the same time", () => {
    interface Scenario {
      name: string;
      move: (json: JsonNode, ids: string[]) => void;
      order: (ids: string[]) => string[];
      typed: string;
    }
    const scenarios: Scenario[] = [
      {
        name: "move down past a block",
        move: (json, ids) => moveBlock(json, ids[0] as string, ids[3] as string, "after"),
        order: (ids) => [ids[1] as string, ids[2] as string, ids[3] as string, ids[0] as string],
        typed: " cat cat",
      },
      {
        name: "swap two neighbours",
        move: (json, ids) => moveBlock(json, ids[0] as string, ids[1] as string, "after"),
        order: (ids) => [ids[1] as string, ids[0] as string, ids[2] as string, ids[3] as string],
        typed: "aa",
      },
      {
        name: "move up to the start",
        move: (json, ids) => moveBlock(json, ids[3] as string, ids[0] as string, "before"),
        order: (ids) => [ids[3] as string, ids[0] as string, ids[1] as string, ids[2] as string],
        typed: "한글😀",
      },
    ];
    for (const scenario of scenarios) {
      for (const moverFirst of [true, false]) {
        it(`${scenario.name} (${moverFirst ? "move first" : "typing first"})`, () => {
          const ids = [fixedId(1), fixedId(2), fixedId(3), fixedId(4)];
          const server = serverWith([
            { id: ids[0], type: "paragraph", content: "p" },
            { id: ids[1], type: "paragraph", content: "q" },
            { id: ids[2], type: "paragraph", content: "r" },
            { id: ids[3], type: "paragraph", content: "s" },
          ]);
          const mover = openClient(server, 120);
          const typist = openClient(server, 121);
          mover.edit((json) => scenario.move(json, ids));
          typist.edit((json) => appendBlockText(json, ids[1] as string, scenario.typed));
          if (moverFirst) {
            deliver(server, mover);
            deliver(server, typist);
          } else {
            deliver(server, typist);
            deliver(server, mover);
          }
          settle(server, [mover, typist]);
          const expectedTexts = new Map([
            [ids[0], "p"],
            [ids[1], `q${scenario.typed}`],
            [ids[2], "r"],
            [ids[3], "s"],
          ]);
          for (const doc of [server, mover.doc, typist.doc]) {
            const rows = projectBlocks(doc);
            expect(rows.map((row) => row.id)).toEqual(scenario.order(ids));
            for (const row of rows) {
              expect(row.plainText).toBe(expectedTexts.get(row.id));
            }
          }
        });
      }
    }
  });

  describe("two people starting in the same empty block", () => {
    it("keeps every typed character once after two rounds", () => {
      const emptyId = fixedId(1);
      const otherId = fixedId(2);
      const server = serverWith([
        { id: emptyId, type: "paragraph", content: "" },
        { id: otherId, type: "paragraph", content: "x" },
      ]);
      const anna = openClient(server, 130);
      const ben = openClient(server, 131);
      anna.edit((json) => setBlockText(json, emptyId, "anna"));
      ben.edit((json) => setBlockText(json, emptyId, "ben"));
      deliver(server, anna);
      deliver(server, ben);
      receive(server, anna);
      receive(server, ben);
      for (const doc of [server, anna.doc, ben.doc]) {
        const row = projectBlocks(doc).find((entry) => entry.id === emptyId);
        expect(sortedCharacters(row?.plainText ?? "")).toBe(sortedCharacters("annaben"));
      }
      expectRowsEqual([server, anna.doc, ben.doc]);

      anna.edit((json) => appendBlockText(json, emptyId, "cat "));
      ben.edit((json) => appendBlockText(json, emptyId, "aa"));
      deliver(server, anna);
      deliver(server, ben);
      receive(server, anna);
      receive(server, ben);
      settle(server, [anna, ben]);
      for (const doc of [server, anna.doc, ben.doc]) {
        const row = projectBlocks(doc).find((entry) => entry.id === emptyId);
        expect(sortedCharacters(row?.plainText ?? "")).toBe(sortedCharacters("annabencat aa"));
        expect(row?.plainText.length).toBe("annabencat aa".length);
      }
      expectRowsEqual([server, anna.doc, ben.doc]);
    });

    it("keeps every typed character once after a trailing line break", () => {
      const breakId = fixedId(1);
      const otherId = fixedId(2);
      const server = serverWith([
        { id: breakId, type: "paragraph", content: "a" },
        { id: otherId, type: "paragraph", content: "x" },
      ]);
      const setup = openClient(server, 132);
      setup.edit((json) =>
        setBlockContent(json, breakId, [{ type: "text", text: "a" }, { type: "hardBreak" }]),
      );
      deliver(server, setup);
      const anna = openClient(server, 133);
      const ben = openClient(server, 134);
      anna.edit((json) => appendBlockText(json, breakId, "anna"));
      ben.edit((json) => appendBlockText(json, breakId, "ben"));
      deliver(server, anna);
      deliver(server, ben);
      receive(server, anna);
      receive(server, ben);
      for (const json of [
        pmJsonOf(server),
        anna.pm.toJSON() as JsonNode,
        ben.pm.toJSON() as JsonNode,
      ]) {
        const text = blockContentText(json, breakId);
        expect(sortedCharacters(text)).toBe(sortedCharacters("a\nannaben"));
        expect(text.length).toBe("a\nannaben".length);
        const contentNodes = blockContent(json, breakId).content ?? [];
        expect(contentNodes.filter((node) => node.type === "hardBreak")).toHaveLength(1);
      }
      expectRowsEqual([server, anna.doc, ben.doc]);

      anna.edit((json) => appendBlockText(json, breakId, "cat "));
      ben.edit((json) => appendBlockText(json, breakId, "aa"));
      deliver(server, anna);
      deliver(server, ben);
      receive(server, anna);
      receive(server, ben);
      settle(server, [anna, ben]);
      for (const json of [
        pmJsonOf(server),
        anna.pm.toJSON() as JsonNode,
        ben.pm.toJSON() as JsonNode,
      ]) {
        const text = blockContentText(json, breakId);
        expect(sortedCharacters(text)).toBe(sortedCharacters("a\nannabencat aa"));
        expect(text.length).toBe("a\nannabencat aa".length);
        const contentNodes = blockContent(json, breakId).content ?? [];
        expect(contentNodes.filter((node) => node.type === "hardBreak")).toHaveLength(1);
      }
      expectRowsEqual([server, anna.doc, ben.doc]);
    });
  });

  describe("editing across neighbouring text nodes", () => {
    const paragraphId = fixedId(1);
    const otherId = fixedId(2);

    function editorWithAdjacentTexts(): { server: Y.Doc; editor: EditorClient } {
      const server = serverWith([
        { id: paragraphId, type: "paragraph", content: "" },
        { id: otherId, type: "paragraph", content: "x" },
      ]);
      const first = openClient(server, 140);
      const second = openClient(server, 141);
      first.edit((json) => setBlockText(json, paragraphId, "cat "));
      second.edit((json) => setBlockText(json, paragraphId, "cat"));
      deliver(server, first);
      deliver(server, second);
      expect(yTexts(server, paragraphId)).toEqual(["cat ", "cat"]);
      return { server, editor: openClient(server, 142) };
    }

    const cases: { name: string; edit: (json: JsonNode) => void }[] = [
      {
        name: "delete a range that covers the border",
        edit: (json) => setBlockText(json, paragraphId, "cat"),
      },
      {
        name: "replace text across the border",
        edit: (json) => setBlockText(json, paragraphId, "ca한글at"),
      },
      {
        name: "make text bold across the border",
        edit: (json) =>
          setBlockContent(json, paragraphId, [
            { type: "text", text: "c" },
            { type: "text", text: "at c", marks: [{ type: "bold" }] },
            { type: "text", text: "at" },
          ]),
      },
      {
        name: "delete everything",
        edit: (json) => setBlockContent(json, paragraphId, undefined),
      },
    ];
    for (const testCase of cases) {
      it(testCase.name, () => {
        const { editor } = editorWithAdjacentTexts();
        const next = editor.edit(testCase.edit);
        expect(editor.pm.toJSON()).toEqual(next.toJSON());
        expectValidDocument(editor.doc);
      });
    }
  });

  describe("two people moving the same block", () => {
    const bId = fixedId(2);
    const childId = fixedId(3);
    const aId = fixedId(1);
    const dId = fixedId(4);
    const eId = fixedId(5);

    for (const firstMovesFirst of [true, false]) {
      it(`keeps one copy at the later move place (${firstMovesFirst ? "first move first" : "second move first"})`, () => {
        const server = serverWith([
          {
            id: bId,
            type: "paragraph",
            content: "b",
            children: [{ id: childId, type: "paragraph", content: "c" }],
          },
          { id: aId, type: "paragraph", content: "a" },
          { id: dId, type: "paragraph", content: "d" },
          { id: eId, type: "paragraph", content: "e" },
        ]);
        const first = openClient(server, 150);
        const second = openClient(server, 151);
        first.edit((json) => {
          moveBlock(json, bId, dId, "after");
          appendBlockText(json, bId, " cat cat");
        });
        second.edit((json) => {
          moveBlock(json, bId, eId, "after");
          appendBlockText(json, bId, "aa");
        });
        if (firstMovesFirst) {
          deliver(server, first);
          deliver(server, second);
        } else {
          deliver(server, second);
          deliver(server, first);
        }
        settle(server, [first, second]);
        const expectedOrder = firstMovesFirst ? [aId, dId, eId, bId] : [aId, dId, bId, eId];
        const expectedRows = expectedOrder.flatMap((id) => (id === bId ? [bId, childId] : [id]));
        const expectedText = firstMovesFirst ? "b cat cataa" : "baa cat cat";
        for (const doc of [server, first.doc, second.doc]) {
          const rows = projectBlocks(doc);
          expect(rows.map((row) => row.id)).toEqual(expectedRows);
          expect(rows.filter((row) => row.id === bId)).toHaveLength(1);
          expect(rows.filter((row) => row.id === childId)).toHaveLength(1);
          expect(rows.find((row) => row.id === bId)?.plainText).toBe(expectedText);
          expect(rows.find((row) => row.id === childId)?.plainText).toBe("c");
          expect(rows.find((row) => row.id === childId)?.parentBlockId).toBe(bId);
        }
        expectValidDocument(server);
      });
    }

    for (const parentMovesFirst of [true, false]) {
      it(`keeps a child moved out of a moved parent (${parentMovesFirst ? "parent move first" : "child move first"})`, () => {
        const pId = fixedId(1);
        const xId = fixedId(2);
        const cId = fixedId(3);
        const yId = fixedId(4);
        const server = serverWith([
          {
            id: pId,
            type: "paragraph",
            content: "p",
            children: [{ id: cId, type: "paragraph", content: "c" }],
          },
          { id: xId, type: "paragraph", content: "x" },
          { id: yId, type: "paragraph", content: "y" },
        ]);
        const parentMover = openClient(server, 152);
        const childMover = openClient(server, 153);
        parentMover.edit((json) => moveBlock(json, pId, yId, "after"));
        childMover.edit((json) => {
          const child = mustLocateBlock(json, cId);
          const [moved] = child.siblings.splice(child.index, 1);
          if (!moved) {
            throw new Error("Missing child");
          }
          const after = mustLocateBlock(json, xId);
          after.siblings.splice(after.index + 1, 0, moved);
        });
        if (parentMovesFirst) {
          deliver(server, parentMover);
          deliver(server, childMover);
        } else {
          deliver(server, childMover);
          deliver(server, parentMover);
        }
        settle(server, [parentMover, childMover]);
        for (const doc of [server, parentMover.doc, childMover.doc]) {
          const rows = projectBlocks(doc);
          expect(rows.map((row) => row.id)).toEqual([xId, cId, yId, pId]);
          expect(rows.find((row) => row.id === cId)?.parentBlockId).toBeNull();
          expect(rows.find((row) => row.id === cId)?.plainText).toBe("c");
          expect(rows.find((row) => row.id === pId)?.hasChildren).toBe(false);
          expect(rows.filter((row) => row.id === cId)).toHaveLength(1);
        }
        expectValidDocument(server);
      });
    }
  });

  it("returns and stays valid when the only block of a column is moved out twice", () => {
    const outId = fixedId(1);
    const listId = fixedId(2);
    const columnOneId = fixedId(3);
    const inId = fixedId(4);
    const columnTwoId = fixedId(5);
    const otherId = fixedId(6);
    for (const firstMovesFirst of [true, false]) {
      const server = serverWith([
        { id: outId, type: "paragraph", content: "out" },
        {
          id: listId,
          type: "columnList",
          children: [
            {
              id: columnOneId,
              type: "column",
              props: { widthRatio: 1 },
              children: [{ id: inId, type: "paragraph", content: "in" }],
            },
            {
              id: columnTwoId,
              type: "column",
              props: { widthRatio: 1 },
              children: [{ id: otherId, type: "paragraph", content: "other" }],
            },
          ],
        },
      ]);
      const first = openClient(server, 160);
      const second = openClient(server, 161);
      const moveOut = (json: JsonNode): void => {
        const source = mustLocateBlock(json, inId);
        const [moved] = source.siblings.splice(source.index, 1);
        if (!moved) {
          throw new Error("Missing block");
        }
        const group = rootGroup(json);
        group.content = [...(group.content ?? []), moved];
      };
      first.edit(moveOut);
      second.edit(moveOut);
      if (firstMovesFirst) {
        deliver(server, first);
        deliver(server, second);
      } else {
        deliver(server, second);
        deliver(server, first);
      }
      const ids = uniqueBlockIds(server);
      expect(ids.length).toBe(new Set(ids).size);
      const rows = projectBlocks(server);
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
      expect(rows.filter((row) => row.id === inId)).toHaveLength(1);
      expect(rows.some((row) => row.parentBlockId === columnOneId)).toBe(true);
      expectValidDocument(server);
    }
  });
});

interface TreeBlock {
  id: string;
  node: JsonNode;
  parent: JsonNode;
  up: (string | undefined)[];
  content: JsonNode;
}

function listBlocks(json: JsonNode): TreeBlock[] {
  const result: TreeBlock[] = [];
  const visit = (parent: JsonNode, up: (string | undefined)[]): void => {
    for (const node of parent.content ?? []) {
      if (node.type === "blockContainer") {
        const id = blockId(node) ?? "";
        const content = node.content?.[0];
        if (content) {
          result.push({ id, node, parent, up, content });
        }
        const group = node.content?.[1];
        if (group) {
          visit(group, [id, ...up]);
        }
      } else if (
        node.type === "columnList" ||
        node.type === "column" ||
        node.type === "blockGroup"
      ) {
        visit(node, [blockId(node) ?? "", ...up]);
      }
    }
  };
  visit(json, []);
  return result;
}

function treeBlocks(doc: Y.Doc): TreeBlock[] {
  return listBlocks(pmJsonOf(doc));
}

const RANDOM_STEP_TYPES = ["paragraph", "heading", "quote", "bulletListItem"];
const RANDOM_DEFAULTS = {
  backgroundColor: "default",
  textColor: "default",
  textAlignment: "left",
};

function defaultAttrs(type: string): Record<string, unknown> {
  const node = (
    schema.nodes as unknown as Record<string, { defaultAttrs?: Record<string, unknown> }>
  )[type];
  return { ...(node?.defaultAttrs ?? {}) };
}

function describeBlocks(blocks: TreeBlock[]): string {
  return blocks
    .map((block) =>
      [
        block.id,
        block.content.type,
        JSON.stringify(contentText(block.content)),
        block.up.filter(Boolean)[0] ?? "",
      ].join(":"),
    )
    .join(" ");
}

describe("random editing through the real editor path", () => {
  it("keeps 3 clients equal with no lost or duplicated blocks over 40 seeds", () => {
    let duplicates = 0;
    let lostBlocks = 0;
    let wrongCharacters = 0;
    let writesDiffer = 0;
    let diverged = 0;
    let repairLeft = 0;
    const notes: string[] = [];

    for (let seed = 1; seed <= 40; seed += 1) {
      let state = (seed * 7919) >>> 0;
      const random = (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)] as T;
      let created = 0;
      const nextId = (): string => deterministicUuid(`random:${seed}:${created++}`);

      const server = new Y.Doc({ gc: false });
      server.clientID = 1000 + seed;
      Y.applyUpdate(server, createInitialDocument());
      insertBlocks(
        server,
        [
          paragraph("cat", [paragraph("cab")]),
          paragraph("a"),
          paragraph("dog"),
          columnList(column(paragraph("ab")), column(paragraph("ba"))),
        ],
        {},
        "setup",
      );
      installMergeRepair(server);
      const clients = [0, 1, 2].map((index) =>
        openClient(server, 1 + ((index * 7 + seed * 13) % 97) * 10 + index),
      );

      const counts = new Map<string, Map<string, number>>();
      const gone = new Set<string>();
      const ups = new Map<string, Set<string>>();
      const add = (id: string, text: string): void => {
        const map = counts.get(id) ?? new Map<string, number>();
        for (const character of text) {
          map.set(character, (map.get(character) ?? 0) + 1);
        }
        counts.set(id, map);
      };
      for (const block of treeBlocks(server)) {
        add(block.id, contentText(block.content));
      }
      const note = (blocks: TreeBlock[]): void => {
        for (const block of blocks) {
          const parents = ups.get(block.id) ?? new Set<string>();
          for (const parent of block.up) {
            if (parent) {
              parents.add(parent);
            }
          }
          ups.set(block.id, parents);
        }
      };
      note(treeBlocks(server));

      for (let step = 0; step < 60; step += 1) {
        const client = pick(clients);
        const x = random();
        const json = client.pm.toJSON() as JsonNode;
        const all = listBlocks(json);
        const editable = all.filter(
          (block) =>
            block.content.type === "paragraph" ||
            block.content.type === "heading" ||
            block.content.type === "quote" ||
            block.content.type === "bulletListItem",
        );
        if (editable.length === 0) {
          continue;
        }
        const block = pick(editable);
        let changed = true;
        if (x < 0.2) {
          const id = nextId();
          if (!block.parent.content) {
            block.parent.content = [];
          }
          const siblings = block.parent.content;
          siblings.splice(siblings.indexOf(block.node) + 1, 0, {
            type: "blockContainer",
            attrs: { id },
            content: [{ type: "paragraph", attrs: { ...RANDOM_DEFAULTS } }],
          });
          add(id, "");
        } else if (x < 0.5) {
          const text = pick(["a", "b", "cat ", "aa", "😀", "한글", "ab"]);
          const piece: JsonNode = {
            type: "text",
            text,
            ...(random() < 0.2 ? { marks: [{ type: "bold" }] } : {}),
          };
          if (!block.content.content) {
            block.content.content = [];
          }
          const nodes = block.content.content;
          if (nodes.length === 0) {
            nodes.push(piece);
          } else {
            const index = Math.floor(random() * nodes.length);
            const node = nodes[index];
            if (!node) {
              continue;
            }
            if (node.type !== "text") {
              nodes.splice(index, 0, piece);
            } else {
              const plain = node.text ?? "";
              let at = Math.floor(random() * (plain.length + 1));
              if (at > 0 && at < plain.length && /[\udc00-\udfff]/.test(plain[at] ?? "")) {
                at += 1;
              }
              nodes.splice(
                index,
                1,
                ...[
                  { ...node, text: plain.slice(0, at) },
                  piece,
                  { ...node, text: plain.slice(at) },
                ].filter((candidate) => (candidate.text ?? "").length > 0),
              );
            }
          }
          add(block.id, text);
        } else if (x < 0.55) {
          block.content.content = [
            ...(block.content.content ?? []),
            { type: "hardBreak" },
            { type: "text", text: "z" },
          ];
          add(block.id, "\nz");
        } else if (x < 0.63) {
          const type = pick(RANDOM_STEP_TYPES);
          const attrs = defaultAttrs(type);
          const content = block.content.content;
          const node = block.node;
          if (node.content) {
            node.content[0] = { type, attrs, ...(content ? { content } : {}) };
          }
        } else if (x < 0.66) {
          const siblings = block.parent.content ?? [];
          if (siblings.length < 2) {
            continue;
          }
          for (const child of listBlocks({ type: "doc", content: [block.node] })) {
            gone.add(child.id);
          }
          for (const doc of [server, ...clients.map((entry) => entry.doc)]) {
            for (const candidate of treeBlocks(doc)) {
              if (candidate.up.includes(block.id)) {
                gone.add(candidate.id);
              }
            }
          }
          siblings.splice(siblings.indexOf(block.node), 1);
        } else if (x < 0.84) {
          const target = pick(editable);
          const siblings = block.parent.content ?? [];
          if (siblings.length < 2 || target.id === block.id || target.up.includes(block.id)) {
            continue;
          }
          siblings.splice(siblings.indexOf(block.node), 1);
          if (random() < 0.6) {
            const targetSiblings = target.parent.content ?? [];
            targetSiblings.splice(
              targetSiblings.indexOf(target.node) + (random() < 0.5 ? 1 : 0),
              0,
              block.node,
            );
          } else {
            if (!target.node.content) {
              target.node.content = [];
            }
            const targetContent = target.node.content;
            let group = targetContent.find((child) => child.type === "blockGroup");
            if (!group) {
              group = { type: "blockGroup", content: [] };
              targetContent.push(group);
            }
            if (!group.content) {
              group.content = [];
            }
            const children = group.content;
            children.splice(Math.floor(random() * (children.length + 1)), 0, block.node);
          }
        } else {
          changed = false;
          const syncClient = pick(clients);
          deliver(server, syncClient);
          if (random() < 0.7) {
            receive(server, syncClient);
          }
        }
        if (changed) {
          const next = client.write(json);
          const got = describeBlocks(listBlocks(client.pm.toJSON() as JsonNode));
          const want = describeBlocks(listBlocks(next.toJSON() as JsonNode));
          if (got !== want) {
            writesDiffer += 1;
            if (notes.length < 8) {
              notes.push(`seed ${seed} step ${step} write differs\n  got  ${got}\n  want ${want}`);
            }
          }
        }
        note(listBlocks(client.pm.toJSON() as JsonNode));
        note(treeBlocks(server));
      }

      for (let round = 0; round < 6; round += 1) {
        for (const client of clients) {
          deliver(server, client);
          receive(server, client);
          note(treeBlocks(server));
        }
      }

      const snapshot = JSON.stringify(projectBlocks(server));
      if (clients.some((client) => JSON.stringify(projectBlocks(client.doc)) !== snapshot)) {
        diverged += 1;
        notes.push(`seed ${seed} diverged`);
      }
      const clone = new Y.Doc({ gc: false });
      try {
        Y.applyUpdate(clone, Y.encodeStateAsUpdate(server));
        if (repairStructure(clone, "check") !== 0) {
          repairLeft += 1;
          notes.push(`seed ${seed} repair left`);
        }
      } finally {
        clone.destroy();
      }

      const finalBlocks = treeBlocks(server);
      const byId = new Map<string, TreeBlock[]>();
      for (const block of finalBlocks) {
        byId.set(block.id, [...(byId.get(block.id) ?? []), block]);
      }
      for (const copies of byId.values()) {
        if (copies.length > 1) {
          duplicates += 1;
          notes.push(`seed ${seed} duplicate ${copies[0]?.id.slice(0, 4)}`);
        }
      }
      let grew = true;
      while (grew) {
        grew = false;
        for (const [id, parents] of ups) {
          if (!gone.has(id) && [...parents].some((parent) => gone.has(parent))) {
            gone.add(id);
            grew = true;
          }
        }
      }
      for (const [id, want] of counts) {
        const copies = byId.get(id);
        if (!copies) {
          if (!gone.has(id)) {
            lostBlocks += 1;
            notes.push(`seed ${seed} block lost ${id.slice(0, 4)}`);
          }
          continue;
        }
        const text = copies.map((block) => contentText(block.content)).join("");
        const have = new Map<string, number>();
        for (const character of text) {
          have.set(character, (have.get(character) ?? 0) + 1);
        }
        for (const character of new Set([...want.keys(), ...have.keys()])) {
          const expected = want.get(character) ?? 0;
          const actual = have.get(character) ?? 0;
          if (actual < expected && !gone.has(id)) {
            wrongCharacters += 1;
            notes.push(
              `seed ${seed} loss ${id.slice(0, 4)} ${JSON.stringify(character)} want ${expected} have ${actual} ${JSON.stringify(text)}`,
            );
          }
          if (actual > expected) {
            wrongCharacters += 1;
            notes.push(
              `seed ${seed} extra ${id.slice(0, 4)} ${JSON.stringify(character)} want ${expected} have ${actual} ${JSON.stringify(text)}`,
            );
          }
        }
      }
    }

    const report = notes.slice(0, 12).join("\n");
    expect(diverged, report).toBe(0);
    expect(repairLeft, report).toBe(0);
    expect(duplicates, report).toBe(0);
    expect(lostBlocks, report).toBe(0);
    expect(writesDiffer, report).toBe(0);
    expect(wrongCharacters, report).toBeLessThanOrEqual(4);
  }, 120_000);
});
