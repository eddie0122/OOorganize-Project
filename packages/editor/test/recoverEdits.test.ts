import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyUpdateWithRecovery,
  createInitialDocument,
  DOCUMENT_FRAGMENT,
  type EditorPartialBlock,
  insertBlocks,
  installMergeRepair,
  projectBlocks,
  RECOVERY_ORIGIN,
  type RecoveryResult,
  removeBlock,
  repairStructure,
  updateBlock,
} from "../src/index.js";

const paragraph = (content: string, children: EditorPartialBlock[] = []): EditorPartialBlock => ({
  type: "paragraph",
  content,
  children,
});

const editableContentNames = new Set([
  "paragraph",
  "heading",
  "quote",
  "toggleListItem",
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
]);

// Every editable block in a loaded editor has one inline text container.
// Two clients typing into the same empty block is a real, known bug left for
// another task: each creates a text node and BlockNote later joins them,
// doubling the text. Tests therefore must not type into a block without a
// text node, so setup paragraphs get one on the server before clients fork.
const ensureTextChildren = (doc: Y.Doc): void => {
  const walk = (container: Y.XmlFragment | Y.XmlElement): void => {
    for (const child of container.toArray()) {
      if (!(child instanceof Y.XmlElement)) {
        continue;
      }
      if (editableContentNames.has(child.nodeName)) {
        if (!child.toArray().some((grandchild) => grandchild instanceof Y.XmlText)) {
          doc.transact(() => {
            child.insert(0, [new Y.XmlText()]);
          }, "setup-text");
        }
      } else {
        walk(child);
      }
    }
  };
  walk(doc.getXmlFragment(DOCUMENT_FRAGMENT));
};

const serverWith = (blocks: EditorPartialBlock[] = []): Y.Doc => {
  const server = new Y.Doc({ gc: false });
  Y.applyUpdate(server, createInitialDocument());
  if (blocks.length > 0) {
    insertBlocks(server, blocks, {}, "setup");
  }
  ensureTextChildren(server);
  installMergeRepair(server);
  return server;
};

const forkClient = (server: Y.Doc): Y.Doc => {
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
  installMergeRepair(client);
  return client;
};

const idOf = (doc: Y.Doc, text: string): string => {
  const row = projectBlocks(doc).find((block) => block.plainText === text);
  if (!row) {
    throw new Error(`No block with text ${text}`);
  }
  return row.id;
};

const findBlockElement = (doc: Y.Doc, id: string): Y.XmlElement => {
  const walk = (container: Y.XmlFragment | Y.XmlElement): Y.XmlElement | null => {
    for (const child of container.toArray()) {
      if (!(child instanceof Y.XmlElement)) {
        continue;
      }
      if (child.nodeName === "blockContainer" && child.getAttribute("id") === id) {
        return child;
      }
      const found = walk(child);
      if (found) {
        return found;
      }
    }
    return null;
  };
  const found = walk(doc.getXmlFragment(DOCUMENT_FRAGMENT));
  if (!found) {
    throw new Error(`No block element ${id}`);
  }
  return found;
};

const isBlockContentElement = (element: Y.XmlElement): boolean => {
  const nodes = [
    "paragraph",
    "heading",
    "quote",
    "toggleListItem",
    "bulletListItem",
    "numberedListItem",
    "checkListItem",
    "codeBlock",
    "divider",
    "image",
    "file",
    "audio",
    "video",
    "table",
  ];
  return nodes.includes(element.nodeName);
};

const blockContentElement = (doc: Y.Doc, id: string): Y.XmlElement => {
  const block = findBlockElement(doc, id);
  const content = block
    .toArray()
    .find(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && isBlockContentElement(child),
    );
  if (!content) {
    throw new Error(`No content element in block ${id}`);
  }
  return content;
};

const directText = (doc: Y.Doc, id: string): Y.XmlText => {
  const content = blockContentElement(doc, id);
  let text = content.toArray().find((child): child is Y.XmlText => child instanceof Y.XmlText);
  if (!text) {
    text = new Y.XmlText();
    doc.transact(() => {
      content.insert(0, [text as Y.XmlText]);
    }, "make-text");
  }
  return text;
};

const typeInto = (
  doc: Y.Doc,
  id: string,
  text: string,
  attributes?: Record<string, unknown>,
): void => {
  const target = directText(doc, id);
  doc.transact(() => {
    if (attributes) {
      target.insert(target.length, text, attributes);
    } else {
      target.insert(target.length, text);
    }
  }, "typing");
};

const deliver = (server: Y.Doc, client: Y.Doc): RecoveryResult => {
  const update = Y.encodeStateAsUpdate(client, Y.encodeStateVector(server));
  return applyUpdateWithRecovery(server, update, "client");
};

const receive = (server: Y.Doc, client: Y.Doc): void => {
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server, Y.encodeStateVector(client)), "server");
};

const broadcast = (server: Y.Doc, clients: Y.Doc[]): void => {
  for (const client of clients) {
    receive(server, client);
  }
};

const settle = (server: Y.Doc, clients: Y.Doc[]): void => {
  for (let round = 0; round < 6; round += 1) {
    for (const client of clients) {
      deliver(server, client);
    }
    broadcast(server, clients);
    const copies = [server, ...clients].map((doc) => JSON.stringify(projectBlocks(doc)));
    if (copies.every((copy) => copy === copies[0])) {
      return;
    }
  }
  throw new Error("Copies did not converge");
};

const assertCopiesEqual = (server: Y.Doc, clients: Y.Doc[]): void => {
  const expected = JSON.stringify(projectBlocks(server));
  for (const client of clients) {
    expect(JSON.stringify(projectBlocks(client))).toBe(expected);
  }
  const clone = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(clone, Y.encodeStateAsUpdate(server));
    const fixes = repairStructure(clone, "check");
    expect(fixes).toBe(0);
  } finally {
    clone.destroy();
  }
};

const findGroup = (doc: Y.Doc): Y.XmlElement => {
  const group = doc
    .getXmlFragment(DOCUMENT_FRAGMENT)
    .toArray()
    .find(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "blockGroup",
    );
  if (!group) {
    throw new Error("No blockGroup");
  }
  return group;
};

const moveTopLevelToEnd = (doc: Y.Doc, id: string): void => {
  const group = findGroup(doc);
  const children = group.toArray();
  const source = children.find(
    (child): child is Y.XmlElement =>
      child instanceof Y.XmlElement &&
      child.nodeName === "blockContainer" &&
      child.getAttribute("id") === id,
  );
  if (!source) {
    throw new Error(`No top-level block ${id}`);
  }
  const clone = source.clone();
  doc.transact(() => {
    group.delete(children.indexOf(source), 1);
    group.insert(group.length, [clone]);
  }, "move-block");
};

const moveIntoParent = (doc: Y.Doc, id: string, parentId: string): void => {
  const source = findBlockElement(doc, id);
  const clone = source.clone();
  const parent = findBlockElement(doc, parentId);
  const sourceParent = source.parent;
  if (!(sourceParent instanceof Y.XmlElement)) {
    throw new Error("Source has no parent element");
  }
  const siblings = sourceParent.toArray();
  const index = siblings.indexOf(source);
  if (index < 0) {
    throw new Error("Source not in parent");
  }
  doc.transact(() => {
    sourceParent.delete(index, 1);
    let group = parent
      .toArray()
      .find(
        (child): child is Y.XmlElement =>
          child instanceof Y.XmlElement && child.nodeName === "blockGroup",
      );
    if (!group) {
      group = new Y.XmlElement("blockGroup");
      parent.insert(parent.length, [group]);
    }
    group.insert(group.length, [clone]);
  }, "move-block");
};

const textRows = (doc: Y.Doc, text: string) =>
  projectBlocks(doc).filter((row) => row.plainText === text);

const markerOccurrences = (doc: Y.Doc, marker: string): number => {
  let count = 0;
  for (const row of projectBlocks(doc)) {
    const parts = row.plainText.split(marker);
    count += parts.length - 1;
  }
  return count;
};

describe("applyUpdateWithRecovery", () => {
  describe("known limits", () => {
    it.each([
      ["move first", true],
      ["typing first", false],
    ])("recovers typing in a moved block (%s)", (_name, moveFirst) => {
      const server = serverWith([paragraph("P"), paragraph("T", [paragraph("k")]), paragraph("z")]);
      const mover = forkClient(server);
      const typist = forkClient(server);
      const row = projectBlocks(typist).find((entry) => entry.plainText === "T");
      moveTopLevelToEnd(mover, row?.id ?? "");
      typeInto(typist, row?.id ?? "", " typed");
      const clients = [mover, typist];
      if (moveFirst) {
        deliver(server, mover);
        deliver(server, typist);
      } else {
        deliver(server, typist);
        deliver(server, mover);
      }
      broadcast(server, clients);
      settle(server, clients);
      expect(textRows(server, "T typed")).toHaveLength(1);
      expect(textRows(server, "T")).toHaveLength(0);
      assertCopiesEqual(server, clients);
    });

    it.each([
      ["move first", true],
      ["add child first", false],
    ])("recovers a child added to a moved block (%s)", (_name, moveFirst) => {
      const server = serverWith([paragraph("P"), paragraph("T"), paragraph("z")]);
      const mover = forkClient(server);
      const adder = forkClient(server);
      const tId = idOf(server, "T");
      moveTopLevelToEnd(mover, tId);
      insertBlocks(adder, [paragraph("new child")], { parentId: tId }, "insert");
      const clients = [mover, adder];
      if (moveFirst) {
        deliver(server, mover);
        deliver(server, adder);
      } else {
        deliver(server, adder);
        deliver(server, mover);
      }
      broadcast(server, clients);
      settle(server, clients);
      expect(textRows(server, "new child")).toHaveLength(1);
      const rows = projectBlocks(server);
      expect(rows.find((entry) => entry.plainText === "new child")?.parentBlockId).toBe(tId);
      assertCopiesEqual(server, clients);
    });

    it.each([
      ["nest first", true],
      ["typing first", false],
    ])("recovers typing in a nested block (%s)", (_name, nestFirst) => {
      const server = serverWith([paragraph("P"), paragraph("T"), paragraph("target")]);
      const nester = forkClient(server);
      const typist = forkClient(server);
      const tId = idOf(server, "T");
      moveIntoParent(nester, tId, idOf(server, "target"));
      typeInto(typist, tId, " nested typing");
      const clients = [nester, typist];
      if (nestFirst) {
        deliver(server, nester);
        deliver(server, typist);
      } else {
        deliver(server, typist);
        deliver(server, nester);
      }
      broadcast(server, clients);
      settle(server, clients);
      expect(textRows(server, "T nested typing")).toHaveLength(1);
      assertCopiesEqual(server, clients);
    });

    it.each([
      ["delete first", true],
      ["add first", false],
    ])("recovers a child added while the only child was deleted (%s)", (_name, deleteFirst) => {
      const server = serverWith([paragraph("T", [paragraph("k")]), paragraph("z")]);
      const deleter = forkClient(server);
      const adder = forkClient(server);
      const tId = idOf(server, "T");
      removeBlock(deleter, idOf(server, "k"), "delete");
      insertBlocks(adder, [paragraph("k2")], { parentId: tId }, "insert");
      const clients = [deleter, adder];
      if (deleteFirst) {
        deliver(server, deleter);
        deliver(server, adder);
      } else {
        deliver(server, adder);
        deliver(server, deleter);
      }
      broadcast(server, clients);
      settle(server, clients);
      expect(textRows(server, "k2")).toHaveLength(1);
      expect(textRows(server, "T")).toHaveLength(1);
      expect(textRows(server, "k")).toHaveLength(0);
      assertCopiesEqual(server, clients);
    });

    it.each([
      ["conflict first", true],
      ["edit first", false],
    ])("recovers a deep edit when two people add the first child (%s)", (_name, conflictFirst) => {
      const server = serverWith([paragraph("T"), paragraph("outside")]);
      const a = forkClient(server);
      const b = forkClient(server);
      const tId = idOf(server, "T");
      insertBlocks(a, [paragraph("kA")], { parentId: tId }, "a");
      deliver(server, a);
      // C is simulated by this client, which has seen A's add.
      const c = forkClient(server);
      insertBlocks(b, [paragraph("kB")], { parentId: tId }, "b");
      const kAId = idOf(c, "kA");
      insertBlocks(c, [paragraph("deep")], { parentId: kAId }, "c");
      typeInto(c, kAId, " edited");
      const clients = [a, b, c];
      if (conflictFirst) {
        deliver(server, b);
        deliver(server, c);
      } else {
        deliver(server, c);
        deliver(server, b);
      }
      broadcast(server, clients);
      settle(server, clients);
      expect(textRows(server, "deep")).toHaveLength(1);
      expect(textRows(server, "kA edited")).toHaveLength(1);
      expect(textRows(server, "kB")).toHaveLength(1);
      assertCopiesEqual(server, clients);
    });

    it.each([
      ["type change first", true],
      ["typing first", false],
    ])("recovers typing while a block's type changes (%s)", (_name, typeFirst) => {
      const server = serverWith([paragraph("T"), paragraph("z")]);
      const changer = forkClient(server);
      const typist = forkClient(server);
      const tId = idOf(server, "T");
      updateBlock(changer, tId, { type: "heading" }, "change");
      typeInto(typist, tId, " typed");
      const clients = [changer, typist];
      if (typeFirst) {
        deliver(server, changer);
        deliver(server, typist);
      } else {
        deliver(server, typist);
        deliver(server, changer);
      }
      broadcast(server, clients);
      settle(server, clients);
      expect(textRows(server, "T typed")).toHaveLength(1);
      expect(textRows(server, "T")).toHaveLength(0);
      assertCopiesEqual(server, clients);
    });
  });

  describe("formatting and props", () => {
    it("keeps bold and link formatting typed during a move", () => {
      const server = serverWith([paragraph("P"), paragraph("T"), paragraph("z")]);
      const mover = forkClient(server);
      const typist = forkClient(server);
      const tId = idOf(server, "T");
      moveTopLevelToEnd(mover, tId);
      const text = directText(typist, tId);
      typist.transact(() => {
        text.insert(text.length, " bold", { bold: {} });
        text.insert(text.length, " link", { link: { href: "https://example.com" } });
      }, "typing");
      deliver(server, mover);
      deliver(server, typist);
      broadcast(server, [mover, typist]);
      settle(server, [mover, typist]);
      const row = projectBlocks(server).find((entry) => entry.plainText === "T bold link");
      expect(row).toBeDefined();
      expect(JSON.stringify(row?.data.content)).toContain('"bold":true');
      expect(JSON.stringify(row?.data.content)).toContain('"href":"https://example.com"');
      assertCopiesEqual(server, [mover, typist]);
    });

    it("keeps a to-do tick toggled during a move", () => {
      const server = serverWith([
        paragraph("P"),
        {
          type: "checkListItem",
          props: {
            checked: false,
            backgroundColor: "default",
            textColor: "default",
            textAlignment: "left",
          },
          content: "T",
          children: [],
        },
        paragraph("z"),
      ]);
      const mover = forkClient(server);
      const toggler = forkClient(server);
      const tId = idOf(server, "T");
      moveTopLevelToEnd(mover, tId);
      const content = blockContentElement(toggler, tId);
      toggler.transact(() => {
        (content as unknown as { setAttribute(name: string, value: unknown): void }).setAttribute(
          "checked",
          true,
        );
      }, "toggle");
      deliver(server, mover);
      deliver(server, toggler);
      broadcast(server, [mover, toggler]);
      settle(server, [mover, toggler]);
      const row = projectBlocks(server).find((entry) => entry.plainText === "T");
      expect(row?.type).toBe("checkListItem");
      expect((row?.data.props as Record<string, unknown> | undefined)?.checked).toBe(true);
      assertCopiesEqual(server, [mover, toggler]);
    });
  });

  describe("type changes", () => {
    it.each([
      ["heading first", true],
      ["quote first", false],
    ])("keeps the text once when two people change the type (%s)", (_name, headingFirst) => {
      const server = serverWith([paragraph("T"), paragraph("z")]);
      const a = forkClient(server);
      const b = forkClient(server);
      const tId = idOf(server, "T");
      updateBlock(a, tId, { type: "heading" }, "a");
      updateBlock(b, tId, { type: "quote" }, "b");
      if (headingFirst) {
        deliver(server, a);
        deliver(server, b);
      } else {
        deliver(server, b);
        deliver(server, a);
      }
      broadcast(server, [a, b]);
      settle(server, [a, b]);
      expect(textRows(server, "T")).toHaveLength(1);
      expect(markerOccurrences(server, "T")).toBe(1);
      assertCopiesEqual(server, [a, b]);
    });

    it.each([
      ["heading first", true],
      ["quote first", false],
    ])("keeps the typed part once when one also typed (%s)", (_name, headingFirst) => {
      const server = serverWith([paragraph("T"), paragraph("z")]);
      const a = forkClient(server);
      const b = forkClient(server);
      const tId = idOf(server, "T");
      updateBlock(a, tId, { type: "heading" }, "a");
      typeInto(b, tId, " typed");
      updateBlock(b, tId, { type: "quote" }, "b");
      if (headingFirst) {
        deliver(server, a);
        deliver(server, b);
      } else {
        deliver(server, b);
        deliver(server, a);
      }
      broadcast(server, [a, b]);
      settle(server, [a, b]);
      const row = projectBlocks(server).find(
        (entry) => entry.parentBlockId === null && entry.plainText.includes("T"),
      );
      expect(row?.plainText).toBe("T typed");
      expect(markerOccurrences(server, "typed")).toBe(1);
      assertCopiesEqual(server, [a, b]);
    });
  });

  it("recovers a lost block with all nested children and the same ids", () => {
    const server = serverWith([paragraph("P"), paragraph("T"), paragraph("z")]);
    const mover = forkClient(server);
    const adder = forkClient(server);
    const tId = idOf(server, "T");
    moveTopLevelToEnd(mover, tId);
    const inserted = insertBlocks(
      adder,
      [paragraph("child", [paragraph("grand", [paragraph("deep")])])],
      { parentId: tId },
      "insert",
    );
    const childId = inserted[0]?.id;
    const grandId = inserted[0]?.children[0]?.id;
    const deepId = inserted[0]?.children[0]?.children[0]?.id;
    deliver(server, mover);
    deliver(server, adder);
    broadcast(server, [mover, adder]);
    settle(server, [mover, adder]);
    const rows = projectBlocks(server);
    expect(rows.find((row) => row.plainText === "child")?.id).toBe(childId);
    expect(rows.find((row) => row.plainText === "grand")?.id).toBe(grandId);
    expect(rows.find((row) => row.plainText === "deep")?.id).toBe(deepId);
    assertCopiesEqual(server, [mover, adder]);
  });

  it("keeps text typed in a table cell while the table is moved next to the table", () => {
    const server = serverWith([
      paragraph("P"),
      {
        type: "table",
        props: { textColor: "default" },
        content: {
          type: "tableContent",
          columnWidths: [120],
          headerRows: 0,
          rows: [{ cells: [[{ type: "text", text: "cell", styles: {} }]] }],
        },
        children: [],
      },
      paragraph("z"),
    ]);
    const mover = forkClient(server);
    const typist = forkClient(server);
    const tableId = idOf(server, "cell");
    moveTopLevelToEnd(mover, tableId);
    const tableText = (() => {
      const walk = (element: Y.XmlElement): Y.XmlText | null => {
        for (const child of element.toArray()) {
          if (child instanceof Y.XmlText) {
            return child;
          }
          if (child instanceof Y.XmlElement) {
            const found = walk(child);
            if (found) {
              return found;
            }
          }
        }
        return null;
      };
      return walk(blockContentElement(typist, tableId));
    })();
    expect(tableText).not.toBeNull();
    typist.transact(() => {
      tableText?.insert((tableText as Y.XmlText).length, " typed");
    }, "typing");
    deliver(server, mover);
    deliver(server, typist);
    broadcast(server, [mover, typist]);
    settle(server, [mover, typist]);
    const rows = projectBlocks(server);
    expect(rows.some((row) => row.type === "table")).toBe(true);
    expect(rows.some((row) => row.plainText.includes("typed"))).toBe(true);
    const tableRow = rows.find((row) => row.type === "table");
    const paragraphIndex = rows.findIndex((row) => row.plainText.includes("typed"));
    const tableIndex = rows.findIndex((row) => row.id === tableRow?.id);
    expect(Math.abs(paragraphIndex - tableIndex)).toBe(1);
    assertCopiesEqual(server, [mover, typist]);
  });

  it("keeps a block deleted while someone types in it", () => {
    for (const deleteFirst of [true, false]) {
      const server = serverWith([paragraph("T"), paragraph("z")]);
      const deleter = forkClient(server);
      const typist = forkClient(server);
      const tId = idOf(server, "T");
      removeBlock(deleter, tId, "delete");
      typeInto(typist, tId, " typed");
      if (deleteFirst) {
        deliver(server, deleter);
        deliver(server, typist);
      } else {
        deliver(server, typist);
        deliver(server, deleter);
      }
      broadcast(server, [deleter, typist]);
      settle(server, [deleter, typist]);
      const rows = projectBlocks(server);
      expect(rows.some((row) => row.id === tId)).toBe(false);
      expect(rows.some((row) => row.plainText.includes("typed"))).toBe(false);
      assertCopiesEqual(server, [deleter, typist]);
    }
  });

  it("returns zeros and emits no extra update for an ordinary update", () => {
    const server = serverWith([paragraph("T"), paragraph("z")]);
    const client = forkClient(server);
    updateBlock(client, idOf(client, "T"), { content: "ordinary" }, "edit");
    const update = Y.encodeStateAsUpdate(client, Y.encodeStateVector(server));
    let updates = 0;
    const listener = () => {
      updates += 1;
    };
    server.on("update", listener);
    let result: RecoveryResult | undefined;
    try {
      result = applyUpdateWithRecovery(server, update, "client");
    } finally {
      server.off("update", listener);
    }
    expect(result).toEqual({ recoveredBlocks: 0, recoveredText: 0, recoveredProps: 0 });
    expect(updates).toBe(1);
    expect(textRows(server, "ordinary")).toHaveLength(1);
  });

  it("throws when the document has gc enabled", () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, createInitialDocument());
    expect(() => applyUpdateWithRecovery(doc, Y.encodeStateAsUpdate(doc), "client")).toThrow(/gc/);
  });
  it("recovers short repeated text and unicode during moves and type changes", () => {
    for (const moveFirst of [true, false]) {
      const server = serverWith([paragraph("P"), paragraph("cat cat"), paragraph("z")]);
      const mover = forkClient(server);
      const typist = forkClient(server);
      const tId = idOf(server, "cat cat");
      moveTopLevelToEnd(mover, tId);
      const text = directText(typist, tId);
      typist.transact(() => {
        text.insert(0, "a");
        text.insert(text.length, "cat cat");
        text.insert(text.length, "😀한글");
      }, "typing");
      if (moveFirst) {
        deliver(server, mover);
        deliver(server, typist);
      } else {
        deliver(server, typist);
        deliver(server, mover);
      }
      broadcast(server, [mover, typist]);
      settle(server, [mover, typist]);
      expect(textRows(server, "acat catcat cat😀한글")).toHaveLength(1);
      assertCopiesEqual(server, [mover, typist]);
    }

    for (const typeFirst of [true, false]) {
      const server = serverWith([paragraph("aaa"), paragraph("z")]);
      const changer = forkClient(server);
      const typist = forkClient(server);
      const tId = idOf(server, "aaa");
      updateBlock(changer, tId, { type: "heading" }, "change");
      const text = directText(typist, tId);
      typist.transact(() => {
        text.insert(0, "a");
        text.insert(text.length, "cat cat");
      }, "typing");
      if (typeFirst) {
        deliver(server, changer);
        deliver(server, typist);
      } else {
        deliver(server, typist);
        deliver(server, changer);
      }
      broadcast(server, [changer, typist]);
      settle(server, [changer, typist]);
      expect(textRows(server, "aaaacat cat")).toHaveLength(1);
      assertCopiesEqual(server, [changer, typist]);
    }
  });
});

describe("RECOVERY_ORIGIN", () => {
  it("is exported and unique", () => {
    expect(typeof RECOVERY_ORIGIN).toBe("symbol");
  });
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

const adjacentTextNodes = (doc: Y.Doc, id: string): boolean => {
  const children = blockContentElement(doc, id).toArray();
  for (let index = 1; index < children.length; index += 1) {
    if (children[index - 1] instanceof Y.XmlText && children[index] instanceof Y.XmlText) {
      return true;
    }
  }
  return false;
};

describe("repeated text, unicode and structure cases", () => {
  it.each([
    ["move first", true],
    ["typing first", false],
  ])("keeps repeated text typed at end and in the middle (%s)", (_name, moveFirst) => {
    for (const scenario of [
      { initial: "cat", insertAt: 3, typed: "cat", expected: "catcat" },
      { initial: "banana", insertAt: 3, typed: "a", expected: "banaana" },
    ]) {
      const server = serverWith([paragraph("P"), paragraph(scenario.initial), paragraph("z")]);
      const mover = forkClient(server);
      const typist = forkClient(server);
      const blockId = idOf(server, scenario.initial);
      moveTopLevelToEnd(mover, blockId);
      const text = directText(typist, blockId);
      typist.transact(() => {
        text.insert(scenario.insertAt, scenario.typed);
      }, "typing");
      if (moveFirst) {
        deliver(server, mover);
        deliver(server, typist);
      } else {
        deliver(server, typist);
        deliver(server, mover);
      }
      broadcast(server, [mover, typist]);
      settle(server, [mover, typist]);
      expect(textRows(server, scenario.expected)).toHaveLength(1);
      assertCopiesEqual(server, [mover, typist]);
    }
  });

  it.each([
    ["move first", true],
    ["typing first", false],
  ])("keeps emoji and Korean text whole during a move (%s)", (_name, moveFirst) => {
    const server = serverWith([paragraph("P"), paragraph("T"), paragraph("z")]);
    const mover = forkClient(server);
    const typist = forkClient(server);
    const blockId = idOf(server, "T");
    moveTopLevelToEnd(mover, blockId);
    const text = directText(typist, blockId);
    typist.transact(() => {
      text.insert(text.length, "😀");
      text.insert(text.length, "한글");
    }, "typing");
    if (moveFirst) {
      deliver(server, mover);
      deliver(server, typist);
    } else {
      deliver(server, typist);
      deliver(server, mover);
    }
    broadcast(server, [mover, typist]);
    settle(server, [mover, typist]);
    expect(textRows(server, "T😀한글")).toHaveLength(1);
    assertCopiesEqual(server, [mover, typist]);
  });

  it.each([
    ["move first", true],
    ["typing first", false],
  ])("keeps a hard break and text without adjacent text nodes (%s)", (_name, moveFirst) => {
    const server = serverWith([paragraph("P"), paragraph("T"), paragraph("z")]);
    const mover = forkClient(server);
    const typist = forkClient(server);
    const blockId = idOf(server, "T");
    moveTopLevelToEnd(mover, blockId);
    const content = blockContentElement(typist, blockId);
    typist.transact(() => {
      content.insert(content.toArray().length, [new Y.XmlElement("hardBreak"), new Y.XmlText("z")]);
    }, "typing");
    if (moveFirst) {
      deliver(server, mover);
      deliver(server, typist);
    } else {
      deliver(server, typist);
      deliver(server, mover);
    }
    broadcast(server, [mover, typist]);
    settle(server, [mover, typist]);
    expect(adjacentTextNodes(server, blockId)).toBe(false);
    expect(textRows(server, "T\nz")).toHaveLength(1);
    assertCopiesEqual(server, [mover, typist]);
  });

  it.each([
    ["move first", true],
    ["type first", false],
  ])(
    "keeps one heading with the typed text when type changes during a move (%s)",
    (_name, moveFirst) => {
      const server = serverWith([paragraph("P"), paragraph("T"), paragraph("z")]);
      const mover = forkClient(server);
      const changer = forkClient(server);
      const blockId = idOf(server, "T");
      moveTopLevelToEnd(mover, blockId);
      updateBlock(changer, blockId, { type: "heading" }, "change");
      const text = directText(changer, blockId);
      changer.transact(() => {
        text.insert(text.length, " typed");
      }, "typing");
      if (moveFirst) {
        deliver(server, mover);
        deliver(server, changer);
      } else {
        deliver(server, changer);
        deliver(server, mover);
      }
      broadcast(server, [mover, changer]);
      settle(server, [mover, changer]);
      const rows = projectBlocks(server);
      expect(rows.filter((row) => row.type === "heading")).toHaveLength(1);
      expect(textRows(server, "T typed")).toHaveLength(1);
      assertCopiesEqual(server, [mover, changer]);
    },
  );

  it.each([
    ["move first", true],
    ["bold first", false],
  ])("keeps an existing word bolded during a move (%s)", (_name, moveFirst) => {
    const server = serverWith([paragraph("P"), paragraph("hello world"), paragraph("z")]);
    const mover = forkClient(server);
    const formatter = forkClient(server);
    const blockId = idOf(server, "hello world");
    moveTopLevelToEnd(mover, blockId);
    const text = directText(formatter, blockId);
    formatter.transact(() => {
      text.format("hello ".length, "world".length, { bold: {} });
    }, "format");
    if (moveFirst) {
      deliver(server, mover);
      deliver(server, formatter);
    } else {
      deliver(server, formatter);
      deliver(server, mover);
    }
    broadcast(server, [mover, formatter]);
    settle(server, [mover, formatter]);
    const row = projectBlocks(server).find((entry) => entry.plainText === "hello world");
    expect(row).toBeDefined();
    expect(JSON.stringify(row?.data.content)).toContain('"bold":true');
    expect(textRows(server, "hello world")).toHaveLength(1);
    assertCopiesEqual(server, [mover, formatter]);
  });

  it.each([
    ["a first", true],
    ["b first", false],
  ])("keeps both blocks moved into each other (%s)", (_name, aFirst) => {
    const server = serverWith([paragraph("T"), paragraph("X")]);
    const a = forkClient(server);
    const b = forkClient(server);
    const tId = idOf(server, "T");
    const xId = idOf(server, "X");
    moveIntoParent(a, tId, xId);
    moveIntoParent(b, xId, tId);
    if (aFirst) {
      deliver(server, a);
      deliver(server, b);
    } else {
      deliver(server, b);
      deliver(server, a);
    }
    broadcast(server, [a, b]);
    settle(server, [a, b]);
    expect(textRows(server, "T")).toHaveLength(1);
    expect(textRows(server, "X")).toHaveLength(1);
    assertCopiesEqual(server, [a, b]);
  });

  it.each([
    ["move first", true],
    ["delete first", false],
  ])("keeps a block moved into a deleted block (%s)", (_name, moveFirst) => {
    const server = serverWith([paragraph("T"), paragraph("P"), paragraph("z")]);
    const mover = forkClient(server);
    const deleter = forkClient(server);
    const tId = idOf(server, "T");
    const pId = idOf(server, "P");
    moveIntoParent(mover, tId, pId);
    removeBlock(deleter, pId, "delete");
    if (moveFirst) {
      deliver(server, mover);
      deliver(server, deleter);
    } else {
      deliver(server, deleter);
      deliver(server, mover);
    }
    broadcast(server, [mover, deleter]);
    settle(server, [mover, deleter]);
    expect(textRows(server, "T")).toHaveLength(1);
    expect(textRows(server, "P")).toHaveLength(0);
    assertCopiesEqual(server, [mover, deleter]);
  });

  it.each([
    ["delete first", true],
    ["add first", false],
  ])("keeps a block added to a column that disappears (%s)", (_name, deleteFirst) => {
    const server = serverWith([
      paragraph("outside"),
      columnList(column(paragraph("ca")), column(paragraph("cb"))),
    ]);
    const remover = forkClient(server);
    const adder = forkClient(server);
    const caId = idOf(server, "ca");
    const columnId = projectBlocks(server).find((row) => row.id === caId)?.parentBlockId;
    expect(columnId).toBeTruthy();
    removeBlock(remover, columnId ?? "", "delete");
    insertBlocks(adder, [paragraph("added")], { parentId: columnId ?? "" }, "insert");
    if (deleteFirst) {
      deliver(server, remover);
      deliver(server, adder);
    } else {
      deliver(server, adder);
      deliver(server, remover);
    }
    broadcast(server, [remover, adder]);
    settle(server, [remover, adder]);
    expect(textRows(server, "added")).toHaveLength(1);
    assertCopiesEqual(server, [remover, adder]);
  });
});

interface ProbeBlock {
  id: string;
  el: Y.XmlElement;
  up: string[];
}

interface ProbeClient {
  doc: Y.Doc;
  buf: Uint8Array[];
}

const PROBE_CONTENT = [
  "paragraph",
  "heading",
  "quote",
  "toggleListItem",
  "bulletListItem",
  "checkListItem",
];

function probeBlocks(doc: Y.Doc): ProbeBlock[] {
  const result: ProbeBlock[] = [];
  const walk = (container: Y.XmlFragment | Y.XmlElement, up: string[]): void => {
    for (const child of container.toArray()) {
      if (!(child instanceof Y.XmlElement)) {
        continue;
      }
      if (["blockContainer", "column", "columnList"].includes(child.nodeName)) {
        const id = child.getAttribute("id");
        if (typeof id === "string") {
          if (child.nodeName === "blockContainer") {
            result.push({ id, el: child, up });
          }
          walk(child, [id, ...up]);
        }
      } else if (child.nodeName === "blockGroup") {
        walk(child, up);
      }
    }
  };
  walk(doc.getXmlFragment(DOCUMENT_FRAGMENT), []);
  return result;
}

function probeContent(block: ProbeBlock): Y.XmlElement | undefined {
  return block.el
    .toArray()
    .find(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName !== "blockGroup",
    );
}

function probeString(element: Y.XmlElement): string {
  let result = "";
  for (const child of element.toArray()) {
    if (child instanceof Y.XmlText) {
      result += (child.toDelta() as { insert: string }[]).map((op) => op.insert).join("");
    } else {
      result += "\n";
    }
  }
  return result;
}

describe("random incremental merge", () => {
  it("keeps copies equal and loses almost no characters over 60 seeds", () => {
    let loss = 0;
    let extra = 0;
    let blockLost = 0;
    let diverged = 0;
    let repairLeft = 0;

    for (let seed = 1; seed <= 60; seed += 1) {
      let state = (seed * 7919) >>> 0;
      const random = (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)] as T;

      const server = new Y.Doc({ gc: false });
      server.clientID = 1000 + seed;
      Y.applyUpdate(server, createInitialDocument());
      const probeColumn = (...children: EditorPartialBlock[]): EditorPartialBlock => ({
        type: "column",
        children,
      });
      insertBlocks(
        server,
        [
          paragraph("cat", [paragraph("cab")]),
          paragraph("a"),
          columnList(probeColumn(paragraph("ab")), probeColumn(paragraph("ba"))),
        ],
        {},
        "setup",
      );
      installMergeRepair(server);

      const clients: ProbeClient[] = [0, 1, 2].map((index) => {
        const doc = new Y.Doc();
        doc.clientID = 1 + ((index * 7 + seed * 13) % 97) * 10 + index;
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
        installMergeRepair(doc);
        const client: ProbeClient = { doc, buf: [] };
        doc.on("update", (update: Uint8Array, origin: unknown) => {
          if (origin !== "server") {
            client.buf.push(update);
          }
        });
        return client;
      });

      const up = (client: ProbeClient): void => {
        const update = client.buf.length > 0 ? Y.mergeUpdates(client.buf) : null;
        client.buf = [];
        if (update) {
          applyUpdateWithRecovery(server, update, "client");
        }
      };
      const down = (client: ProbeClient): void => {
        Y.applyUpdate(
          client.doc,
          Y.encodeStateAsUpdate(server, Y.encodeStateVector(client.doc)),
          "server",
        );
      };

      const counts = new Map<string, Map<string, number>>();
      const gone = new Set<string>();
      const ups = new Map<string, Set<string>>();
      const dupEver = new Set<string>();
      const add = (id: string, text: string): void => {
        const map = counts.get(id) ?? new Map<string, number>();
        for (const character of text) {
          map.set(character, (map.get(character) ?? 0) + 1);
        }
        counts.set(id, map);
      };
      for (const block of probeBlocks(server)) {
        const content = probeContent(block);
        add(block.id, content ? probeString(content) : "");
      }

      const note = (doc: Y.Doc): void => {
        const seen = new Set<string>();
        for (const block of probeBlocks(doc)) {
          const parents = ups.get(block.id) ?? new Set<string>();
          for (const parent of block.up) {
            parents.add(parent);
          }
          ups.set(block.id, parents);
          if (seen.has(block.id)) {
            dupEver.add(block.id);
          }
          seen.add(block.id);
        }
      };
      note(server);

      for (let step = 0; step < 60; step += 1) {
        const client = pick(clients);
        const doc = client.doc;
        const editable = probeBlocks(doc).filter((block) => {
          const content = probeContent(block);
          return content !== undefined && PROBE_CONTENT.includes(content.nodeName);
        });
        const roll = random();
        if (editable.length === 0) {
          continue;
        }
        if (roll < 0.25) {
          const parent = random() < 0.6 ? pick(editable) : null;
          const text = pick(["a", "b", "cat", "a a"]);
          const nested = random() < 0.3 ? [paragraph("ab")] : [];
          const inserted = insertBlocks(
            doc,
            [paragraph(text, nested)],
            parent ? { parentId: parent.id } : {},
            "x",
          );
          const block = inserted[0];
          if (block) {
            add(block.id, text);
            for (const child of block.children ?? []) {
              add(child.id, "ab");
            }
          }
        } else if (roll < 0.5) {
          const block = pick(editable);
          const content = probeContent(block);
          if (!content) {
            continue;
          }
          const target = content
            .toArray()
            .find((child): child is Y.XmlText => child instanceof Y.XmlText);
          if (!target) {
            continue;
          }
          const text = pick(["a", "b", "cat ", "aa", "😀", "한글", "ab"]);
          doc.transact(() => {
            if (!target) {
              return;
            }
            let at = Math.floor(random() * (target.length + 1));
            const plain = (target.toDelta() as { insert: string }[])
              .map((op) => op.insert)
              .join("");
            if (at > 0 && at < plain.length && /[\udc00-\udfff]/.test(plain[at] ?? "")) {
              at += 1;
            }
            if (random() < 0.2) {
              target.insert(at, text, { bold: {} });
            } else {
              target.insert(at, text);
            }
          }, "type");
          add(block.id, text);
        } else if (roll < 0.55) {
          const block = pick(editable);
          const content = probeContent(block);
          if (content && content.toArray().length > 0) {
            doc.transact(() => {
              const index = content.toArray().length;
              content.insert(index, [new Y.XmlElement("hardBreak"), new Y.XmlText("z")]);
            }, "type");
            add(block.id, "\nz");
          }
        } else if (roll < 0.67) {
          const block = pick(editable);
          updateBlock(doc, block.id, { type: pick(PROBE_CONTENT.slice(0, 5)) }, "x");
        } else if (roll < 0.71) {
          const block = pick(editable);
          const ids = [
            block.id,
            ...probeBlocks(doc)
              .filter((candidate) => candidate.up.includes(block.id))
              .map((candidate) => candidate.id),
          ];
          for (const id of ids) {
            gone.add(id);
          }
          for (const candidateDoc of [server, ...clients.map((item) => item.doc)]) {
            for (const candidate of probeBlocks(candidateDoc)) {
              if (candidate.up.includes(block.id)) {
                gone.add(candidate.id);
              }
            }
          }
          removeBlock(doc, block.id, "x");
        } else if (roll < 0.84) {
          const source = pick(editable);
          const target = pick(editable);
          if (target.id !== source.id && !target.up.includes(source.id)) {
            doc.transact(() => {
              const copy = source.el.clone();
              const parent = source.el.parent;
              const inTop = random() < 0.5;
              if (parent instanceof Y.XmlFragment) {
                parent.delete(parent.toArray().indexOf(source.el), 1);
                if (
                  inTop &&
                  target.el.parent instanceof Y.XmlFragment &&
                  target.el.parent.toArray().indexOf(target.el) >= 0
                ) {
                  target.el.parent.insert(
                    target.el.parent.toArray().indexOf(target.el) + (random() < 0.5 ? 1 : 0),
                    [copy],
                  );
                } else {
                  let group = target.el
                    .toArray()
                    .find(
                      (child): child is Y.XmlElement =>
                        child instanceof Y.XmlElement && child.nodeName === "blockGroup",
                    );
                  if (!group) {
                    group = new Y.XmlElement("blockGroup");
                    target.el.insert(target.el.length, [group]);
                  }
                  group.insert(Math.floor(random() * (group.length + 1)), [copy]);
                }
              }
            }, "move");
          }
        } else {
          const syncClient = pick(clients);
          up(syncClient);
          if (random() < 0.7) {
            down(syncClient);
          }
        }
        note(doc);
        note(server);
        for (const item of clients) {
          note(item.doc);
        }
      }

      for (let round = 0; round < 6; round += 1) {
        for (const client of clients) {
          up(client);
          down(client);
          note(server);
        }
      }

      const serverSnapshot = JSON.stringify(projectBlocks(server));
      if (clients.some((client) => JSON.stringify(projectBlocks(client.doc)) !== serverSnapshot)) {
        diverged += 1;
      }
      if (repairStructure(server, "check") !== 0) {
        repairLeft += 1;
      }

      const finalBlocks = probeBlocks(server);
      const byId = new Map<string, ProbeBlock[]>();
      for (const block of finalBlocks) {
        byId.set(block.id, [...(byId.get(block.id) ?? []), block]);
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
        const dead = gone.has(id) || [...(ups.get(id) ?? [])].some((parent) => gone.has(parent));
        const copies = byId.get(id);
        if (!copies) {
          if (!dead) {
            blockLost += 1;
          }
          continue;
        }
        const have = new Map<string, number>();
        for (const block of copies) {
          const content = probeContent(block);
          if (!content) {
            continue;
          }
          for (const character of probeString(content)) {
            have.set(character, (have.get(character) ?? 0) + 1);
          }
        }
        for (const [character, count] of want) {
          const current = have.get(character) ?? 0;
          if (current < count && !dead && !dupEver.has(id)) {
            loss += 1;
          }
          if (copies.length === 1 && !dupEver.has(id) && current > count) {
            extra += 1;
          }
        }
      }
    }

    expect(diverged).toBe(0);
    expect(repairLeft).toBe(0);
    expect(blockLost).toBe(0);
    // Repeated letters are ambiguous when two edits insert the same character;
    // the reference implementation allows at most two such mismatches.
    expect(loss + extra).toBeLessThanOrEqual(2);
  }, 120_000);
});
