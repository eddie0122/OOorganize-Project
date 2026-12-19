// @vitest-environment happy-dom

import type {
  HocuspocusProviderConfiguration,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import {
  blocksToYDoc,
  DOCUMENT_FRAGMENT,
  installMergeRepair,
  projectBlocks,
  updateBlock,
} from "@ooorganize/editor";
import * as encoding from "lib0/encoding";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { PageProvider } from "../src/live/PageProvider.js";

const DOCUMENT_NAME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PAGE_BLOCK_ID = "11111111-1111-4111-8111-111111111111";

class FakeWebsocketProvider {
  readonly sent: Uint8Array[] = [];
  webSocket: { close(): void } | null = null;

  on(): this {
    return this;
  }

  off(): this {
    return this;
  }

  attach(): void {}

  detach(): void {}

  send(message: Uint8Array): void {
    this.sent.push(new Uint8Array(message));
  }
}

const providers: PageProvider[] = [];

afterEach(() => {
  for (const provider of providers.splice(0)) {
    provider.destroy();
  }
  vi.unstubAllGlobals();
});

function createProvider(doc: Y.Doc, awareness: Awareness | null = null) {
  const socket = new FakeWebsocketProvider();
  const provider = new PageProvider({
    name: DOCUMENT_NAME,
    document: doc,
    websocketProvider: socket as unknown as HocuspocusProviderWebsocket,
    awareness,
    token: null,
  } as HocuspocusProviderConfiguration);
  providers.push(provider);
  provider.attach();
  return { provider, socket };
}

function encodeMessage(write: (encoder: encoding.Encoder) => void): Uint8Array {
  return encoding.encode((encoder) => {
    encoding.writeVarString(encoder, DOCUMENT_NAME);
    write(encoder);
  });
}

function updateMessage(update: Uint8Array): Uint8Array {
  return encodeMessage((encoder) => {
    encoding.writeVarUint(encoder, 0);
    syncProtocol.writeUpdate(encoder, update);
  });
}

function syncStep2Message(doc: Y.Doc): Uint8Array {
  return encodeMessage((encoder) => {
    encoding.writeVarUint(encoder, 0);
    syncProtocol.writeSyncStep2(encoder, doc);
  });
}

function receive(provider: PageProvider, message: Uint8Array): void {
  provider.onMessage(new MessageEvent("message", { data: message }));
}

function updateFrom(base: Y.Doc, change: (doc: Y.Doc) => void): Uint8Array {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(base));
  change(copy);
  try {
    return Y.encodeStateAsUpdate(copy, Y.encodeStateVector(base));
  } finally {
    copy.destroy();
  }
}

function findBlockContainer(doc: Y.Doc, id: string): Y.XmlElement {
  const visit = (element: Y.XmlElement): Y.XmlElement | null => {
    if (element.nodeName === "blockContainer" && element.getAttribute("id") === id) {
      return element;
    }
    for (const child of element.toArray()) {
      if (child instanceof Y.XmlElement) {
        const found = visit(child);
        if (found) return found;
      }
    }
    return null;
  };
  for (const child of doc.getXmlFragment(DOCUMENT_FRAGMENT).toArray()) {
    if (child instanceof Y.XmlElement) {
      const found = visit(child);
      if (found) return found;
    }
  }
  throw new Error(`No block container with id ${id}`);
}

function contentElements(container: Y.XmlElement): Y.XmlElement[] {
  return container
    .toArray()
    .filter(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement &&
        (child.nodeName === "paragraph" || child.nodeName === "heading"),
    );
}

class Reader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  readVarUint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = this.bytes[this.offset];
      if (byte === undefined) {
        throw new Error("Unexpected end of message");
      }
      this.offset += 1;
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7;
    }
  }

  readVarBytes(): Uint8Array {
    const length = this.readVarUint();
    const bytes = this.bytes.slice(this.offset, this.offset + length);
    if (bytes.length !== length) {
      throw new Error("Unexpected end of message");
    }
    this.offset += length;
    return bytes;
  }

  readVarString(): string {
    return new TextDecoder().decode(this.readVarBytes());
  }
}

interface ParsedMessage {
  documentName: string;
  messageType: number;
  syncType: number | undefined;
  payload: Uint8Array | undefined;
}

function parseMessage(bytes: Uint8Array): ParsedMessage {
  const reader = new Reader(bytes);
  const documentName = reader.readVarString();
  const messageType = reader.readVarUint();
  if (messageType !== 0) {
    return { documentName, messageType, syncType: undefined, payload: undefined };
  }
  const syncType = reader.readVarUint();
  if (syncType === 2) {
    return { documentName, messageType, syncType, payload: reader.readVarBytes() };
  }
  return { documentName, messageType, syncType, payload: undefined };
}

function applyToNewDoc(update: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc;
}

function edit(doc: Y.Doc, text: string): void {
  const shared = doc.getText("text");
  doc.transact(() => {
    shared.insert(shared.length, text);
  }, "local");
}

describe("PageProvider", () => {
  it("1. keeps updates before the first connection and after onClose and does not send them", () => {
    const doc = new Y.Doc();
    const { provider, socket } = createProvider(doc);

    edit(doc, "a");
    edit(doc, "cat cat");
    expect(socket.sent).toHaveLength(0);
    expect(provider.unsyncedChanges).toBe(2);

    provider.startSync();
    expect(socket.sent.length).toBeGreaterThanOrEqual(2);
    provider.decrementUnsyncedChanges();
    provider.decrementUnsyncedChanges();
    expect(provider.unsyncedChanges).toBe(0);

    socket.sent.length = 0;
    provider.onClose();
    edit(doc, " offline cat cat");
    expect(socket.sent).toHaveLength(0);
    expect(provider.unsyncedChanges).toBe(1);
  });

  it("2. sends the merged offline update before SyncStep1 and includes every offline edit", () => {
    const doc = new Y.Doc();
    const { provider, socket } = createProvider(doc);

    edit(doc, "a");
    edit(doc, "cat cat");
    edit(doc, "😀");
    edit(doc, "한글");

    provider.startSync();
    expect(socket.sent).toHaveLength(2);
    const first = parseMessage(socket.sent[0] ?? new Uint8Array());
    const second = parseMessage(socket.sent[1] ?? new Uint8Array());
    expect(first.messageType).toBe(0);
    expect(first.syncType).toBe(2);
    expect(second.messageType).toBe(0);
    expect(second.syncType).toBe(0);

    const merged = applyToNewDoc(first.payload ?? new Uint8Array());
    try {
      expect(merged.getText("text").toString()).toBe("acat cat😀한글");
    } finally {
      merged.destroy();
    }
    expect(provider.unsyncedChanges).toBe(2);
  });

  it("3. clears unacknowledged updates after all acknowledgements", () => {
    const doc = new Y.Doc();
    const { provider, socket } = createProvider(doc);
    edit(doc, "cat cat");
    provider.startSync();
    expect(provider.unsyncedChanges).toBe(2);

    provider.decrementUnsyncedChanges();
    provider.decrementUnsyncedChanges();
    expect(provider.unsyncedChanges).toBe(0);

    socket.sent.length = 0;
    provider.startSync();
    expect(socket.sent).toHaveLength(1);
    const message = parseMessage(socket.sent[0] ?? new Uint8Array());
    expect(message.syncType).toBe(0);
  });

  it("4. keeps an edit made between startSync and its acknowledgement for the next sync", () => {
    const doc = new Y.Doc();
    const { provider, socket } = createProvider(doc);
    edit(doc, "a");
    provider.startSync();

    // The connection is still open and streaming, but no acknowledgement has arrived.
    edit(doc, " cat cat");
    expect(socket.sent.length).toBeGreaterThanOrEqual(3);

    provider.onClose();
    socket.sent.length = 0;
    provider.startSync();
    expect(socket.sent).toHaveLength(2);
    const first = parseMessage(socket.sent[0] ?? new Uint8Array());
    expect(first.syncType).toBe(2);
    const merged = applyToNewDoc(first.payload ?? new Uint8Array());
    try {
      expect(merged.getText("text").toString()).toBe("a cat cat");
    } finally {
      merged.destroy();
    }
    const second = parseMessage(socket.sent[1] ?? new Uint8Array());
    expect(second.syncType).toBe(0);
  });

  it("5. sends an edit on a connected provider while navigator.onLine is false", () => {
    const doc = new Y.Doc();
    const { provider, socket } = createProvider(doc);
    provider.startSync();
    provider.decrementUnsyncedChanges();
    socket.sent.length = 0;

    vi.stubGlobal("navigator", { onLine: false });
    edit(doc, "cat cat");

    expect(socket.sent).toHaveLength(1);
    const message = parseMessage(socket.sent[0] ?? new Uint8Array());
    expect(message.syncType).toBe(2);
    const update = applyToNewDoc(message.payload ?? new Uint8Array());
    try {
      expect(update.getText("text").toString()).toBe("cat cat");
    } finally {
      update.destroy();
    }
    expect(provider.unsyncedChanges).toBe(1);
  });

  it("6. queues nothing offline or online and sends once on the next startSync", () => {
    const doc = new Y.Doc();
    const { provider, socket } = createProvider(doc);
    const close = vi.fn();
    socket.webSocket = { close };
    provider.startSync();
    provider.decrementUnsyncedChanges();
    socket.sent.length = 0;

    window.dispatchEvent(new Event("offline"));
    expect(close).toHaveBeenCalledTimes(1);
    provider.onClose();
    edit(doc, " cat cat");
    expect(socket.sent).toHaveLength(0);
    expect(provider.unsyncedChanges).toBe(1);

    window.dispatchEvent(new Event("online"));
    expect(socket.sent).toHaveLength(0);
    expect(provider.unsyncedChanges).toBe(1);

    provider.startSync();
    expect(socket.sent).toHaveLength(2);
    const first = parseMessage(socket.sent[0] ?? new Uint8Array());
    expect(first.syncType).toBe(2);
    const update = applyToNewDoc(first.payload ?? new Uint8Array());
    try {
      expect(update.getText("text").toString()).toBe(" cat cat");
    } finally {
      update.destroy();
    }
    const second = parseMessage(socket.sent[1] ?? new Uint8Array());
    expect(second.syncType).toBe(0);
    expect(provider.unsyncedChanges).toBe(2);
  });

  it("7. ignores an update message before the first sync and applies SyncStep2 and later updates", () => {
    const doc = new Y.Doc();
    const { provider, socket } = createProvider(doc);

    const early = updateFrom(new Y.Doc(), (copy) => {
      edit(copy, "a");
      edit(copy, " cat cat");
    });
    receive(provider, updateMessage(early));
    expect(doc.getText("text").toString()).toBe("");
    expect(socket.sent).toHaveLength(0);
    expect(provider.isSynced).toBe(false);

    const server = new Y.Doc();
    edit(server, "a");
    edit(server, " cat cat");
    edit(server, "😀");
    edit(server, "한글");
    receive(provider, syncStep2Message(server));
    expect(provider.isSynced).toBe(true);
    expect(doc.getText("text").toString()).toBe("a cat cat😀한글");
    expect(socket.sent).toHaveLength(0);

    const later = new Y.Doc();
    Y.applyUpdate(later, Y.encodeStateAsUpdate(server));
    edit(later, "!");
    const laterUpdate = Y.encodeStateAsUpdate(later, Y.encodeStateVector(doc));
    receive(provider, updateMessage(laterUpdate));
    expect(doc.getText("text").toString()).toBe("a cat cat😀한글!");
    expect(socket.sent).toHaveLength(0);
    later.destroy();
    server.destroy();
  });

  it("8. ignores updates after onClose until the next SyncStep2", () => {
    const doc = new Y.Doc();
    const { provider, socket } = createProvider(doc);

    const server = new Y.Doc();
    edit(server, "a cat cat");
    receive(provider, syncStep2Message(server));
    expect(provider.isSynced).toBe(true);
    expect(doc.getText("text").toString()).toBe("a cat cat");

    const afterSync = new Y.Doc();
    Y.applyUpdate(afterSync, Y.encodeStateAsUpdate(server));
    edit(afterSync, "😀");
    receive(provider, updateMessage(Y.encodeStateAsUpdate(afterSync, Y.encodeStateVector(doc))));
    expect(doc.getText("text").toString()).toBe("a cat cat😀");
    afterSync.destroy();

    provider.onClose();
    expect(provider.isSynced).toBe(false);
    socket.sent.length = 0;

    const afterClose = updateFrom(doc, (copy) => {
      edit(copy, "한글");
      edit(copy, "cat cat");
    });
    receive(provider, updateMessage(afterClose));
    expect(doc.getText("text").toString()).toBe("a cat cat😀");
    expect(socket.sent).toHaveLength(0);

    const nextServer = new Y.Doc();
    Y.applyUpdate(nextServer, Y.encodeStateAsUpdate(doc));
    edit(nextServer, "한글");
    edit(nextServer, "cat cat");
    receive(provider, syncStep2Message(nextServer));
    expect(provider.isSynced).toBe(true);
    expect(doc.getText("text").toString()).toBe("a cat cat😀한글cat cat");
    expect(socket.sent).toHaveLength(0);

    const afterNextSync = new Y.Doc();
    Y.applyUpdate(afterNextSync, Y.encodeStateAsUpdate(nextServer));
    edit(afterNextSync, "!");
    receive(
      provider,
      updateMessage(Y.encodeStateAsUpdate(afterNextSync, Y.encodeStateVector(doc))),
    );
    expect(doc.getText("text").toString()).toBe("a cat cat😀한글cat cat!");
    nextServer.destroy();
    afterNextSync.destroy();
    server.destroy();
  });

  it("9. ignores a content deletion before SyncStep2 so merge repair queues nothing", () => {
    const doc = blocksToYDoc([
      { id: PAGE_BLOCK_ID, type: "paragraph", props: {}, content: "a cat cat", children: [] },
    ]);
    const stopMergeRepair = installMergeRepair(doc);
    try {
      const { provider, socket } = createProvider(doc);
      expect(projectBlocks(doc).map((row) => [row.type, row.plainText])).toEqual([
        ["paragraph", "a cat cat"],
      ]);
      const before = Y.encodeStateAsUpdate(doc);

      const deleting = new Y.Doc();
      Y.applyUpdate(deleting, before);
      const deletingContainer = findBlockContainer(deleting, PAGE_BLOCK_ID);
      const paragraphIndex = deletingContainer
        .toArray()
        .findIndex((child) => child instanceof Y.XmlElement && child.nodeName === "paragraph");
      expect(paragraphIndex).toBeGreaterThanOrEqual(0);
      deleting.transact(() => {
        deletingContainer.delete(paragraphIndex, 1);
      }, "remote");
      const deletionUpdate = Y.encodeStateAsUpdate(deleting, Y.encodeStateVector(doc));
      deleting.destroy();

      receive(provider, updateMessage(deletionUpdate));
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
      expect(projectBlocks(doc).map((row) => [row.type, row.plainText])).toEqual([
        ["paragraph", "a cat cat"],
      ]);
      expect(socket.sent).toHaveLength(0);
      expect(provider.unsyncedChanges).toBe(0);

      const server = new Y.Doc();
      Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
      updateBlock(server, PAGE_BLOCK_ID, { type: "heading" }, "remote");
      receive(provider, syncStep2Message(server));

      expect(provider.isSynced).toBe(true);
      expect(projectBlocks(doc).map((row) => [row.type, row.plainText])).toEqual([
        ["heading", "a cat cat"],
      ]);
      const container = findBlockContainer(doc, PAGE_BLOCK_ID);
      expect(contentElements(container)).toHaveLength(1);
      expect(contentElements(container)[0]?.nodeName).toBe("heading");
      expect(socket.sent).toHaveLength(0);
      expect(provider.unsyncedChanges).toBe(0);
      server.destroy();
    } finally {
      stopMergeRepair();
    }
  });

  it("10. handles awareness, authentication and sync status messages while unsynced", () => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    const { provider, socket } = createProvider(doc, awareness);
    expect(provider.isSynced).toBe(false);

    const remoteDoc = new Y.Doc();
    const remoteAwareness = new Awareness(remoteDoc);
    remoteAwareness.setLocalStateField("user", { name: "a" });
    receive(
      provider,
      encodeMessage((encoder) => {
        encoding.writeVarUint(encoder, 1);
        encoding.writeVarUint8Array(
          encoder,
          encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID]),
        );
      }),
    );
    expect(provider.awareness?.getStates().has(remoteDoc.clientID)).toBe(true);
    expect(provider.isSynced).toBe(false);
    expect(socket.sent).toHaveLength(0);

    receive(
      provider,
      encodeMessage((encoder) => {
        encoding.writeVarUint(encoder, 2);
        encoding.writeVarUint(encoder, 2);
        encoding.writeVarString(encoder, "read-write");
      }),
    );
    expect(provider.isAuthenticated).toBe(true);
    expect(provider.authorizedScope).toBe("read-write");
    expect(provider.isSynced).toBe(false);
    expect(socket.sent).toHaveLength(0);

    edit(doc, "a");
    edit(doc, " cat cat");
    expect(provider.unsyncedChanges).toBe(2);
    receive(
      provider,
      encodeMessage((encoder) => {
        encoding.writeVarUint(encoder, 8);
        encoding.writeVarUint(encoder, 1);
      }),
    );
    expect(provider.unsyncedChanges).toBe(1);
    expect(provider.isSynced).toBe(false);
    expect(socket.sent).toHaveLength(0);

    remoteAwareness.destroy();
    remoteDoc.destroy();
  });
});
