// @vitest-environment happy-dom

import type {
  HocuspocusProviderConfiguration,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PageProvider } from "../src/live/PageProvider.js";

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

function createProvider(doc: Y.Doc) {
  const socket = new FakeWebsocketProvider();
  const provider = new PageProvider({
    name: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    document: doc,
    websocketProvider: socket as unknown as HocuspocusProviderWebsocket,
    awareness: null,
    token: null,
  } as HocuspocusProviderConfiguration);
  providers.push(provider);
  provider.attach();
  return { provider, socket };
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
});
