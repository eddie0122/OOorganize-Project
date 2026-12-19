import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider, WebSocketStatus } from "@hocuspocus/provider";
import { blocks, createDatabase, type DatabaseHandle, documents, pages } from "@ooorganize/db";
import {
  BlockNotFoundError,
  blocksToYDoc,
  DOCUMENT_FRAGMENT,
  type EditorPartialBlock,
  InvalidBlockError,
  insertBlocks,
  projectBlocks,
  removeBlock,
  updateBlock,
  yDocToBlocks,
} from "@ooorganize/editor";
import type { ServerConfig } from "@ooorganize/server";
import { buildApp, type PageDocuments, saveDocument } from "@ooorganize/server";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { INDEX_HTML } from "./helpers.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface TestServer {
  app: FastifyInstance;
  pageDocuments: PageDocuments;
  database: DatabaseHandle;
  port: number;
  baseURL: string;
  root: string;
  dataDir: string;
  webDir: string;
  close(): Promise<void>;
}

async function startServer(
  options: {
    readonly dataDir?: string;
    readonly root?: string;
    readonly webDir?: string;
    readonly prototype?: boolean;
    readonly keepFiles?: boolean;
  } = {},
): Promise<TestServer> {
  const root = options.root ?? (await mkdtemp(join(tmpdir(), "ooorganize-collab-test-")));
  const webDir = options.webDir ?? join(root, "web");
  if (options.webDir === undefined) {
    await mkdir(webDir, { recursive: true });
    await writeFile(join(webDir, "index.html"), INDEX_HTML);
  }
  const dataDir = options.dataDir ?? join(root, "data");
  const database = await createDatabase(`pglite:${dataDir}`);
  await database.migrate();
  const config: ServerConfig = Object.freeze({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    databaseUrl: `pglite:${dataDir}`,
    webDir,
    logLevel: "silent" as const,
    prototype: options.prototype ?? true,
  });
  const app = await buildApp({ config, database, version: "test" });
  const pageDocuments = (app as FastifyInstance & { pageDocuments: PageDocuments }).pageDocuments;
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected a TCP address");
  }
  const port = address.port;
  return {
    app,
    pageDocuments,
    database,
    port,
    baseURL: `http://127.0.0.1:${port}`,
    root,
    dataDir,
    webDir,
    async close() {
      await app.close();
      await database.close();
      if (!options.keepFiles && options.root === undefined) {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  check: () => T | undefined | Promise<T | undefined>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await delay(25);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

interface Client {
  provider: HocuspocusProvider;
  doc: Y.Doc;
  close(): void;
}

async function openClient(port: number, pageId: string): Promise<Client> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}/collab`,
    name: pageId,
    document: doc,
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for sync")), 8000);
    const onSynced = ({ state }: { state: boolean }) => {
      if (state) {
        clearTimeout(timer);
        provider.off("synced", onSynced);
        provider.off("authenticationFailed", onFailed);
        resolve();
      }
    };
    const onFailed = ({ reason }: { reason: string }) => {
      clearTimeout(timer);
      provider.off("synced", onSynced);
      provider.off("authenticationFailed", onFailed);
      reject(new Error(`Authentication failed: ${reason}`));
    };
    provider.on("synced", onSynced);
    provider.on("authenticationFailed", onFailed);
    if (provider.isSynced) {
      clearTimeout(timer);
      resolve();
    }
  });
  return {
    provider,
    doc,
    close() {
      provider.destroy();
      doc.destroy();
    },
  };
}

interface ApiJson {
  id?: unknown;
  code?: unknown;
  blocks?: unknown;
  raw?: unknown;
}

async function api(
  server: TestServer,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: ApiJson | undefined }> {
  const response = await fetch(`${server.baseURL}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: ApiJson | undefined;
  try {
    json = text.length > 0 ? (JSON.parse(text) as ApiJson) : undefined;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json };
}

async function createPage(server: TestServer): Promise<string> {
  const result = await api(server, "POST", "/api/prototype/pages");
  expect(result.status).toBe(201);
  const id = result.json?.id;
  expect(typeof id).toBe("string");
  return id as string;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

function normalizeProjected(rows: ReturnType<typeof projectBlocks>) {
  return [...rows]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((row) => ({
      id: row.id,
      parentBlockId: row.parentBlockId,
      position: row.position,
      type: row.type,
      data: row.data,
      plainText: row.plainText,
      hasChildren: row.hasChildren,
    }));
}

async function tableProjection(server: TestServer, pageId: string) {
  const rows = await server.database.db.select().from(blocks).where(eq(blocks.pageId, pageId));
  return [...rows]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((row) => ({
      id: row.id,
      parentBlockId: row.parentBlockId,
      position: row.position,
      type: row.type,
      data: row.data,
      plainText: row.plainText,
      hasChildren: row.hasChildren,
    }));
}

async function waitForTableMatch(
  server: TestServer,
  pageId: string,
  docs: Y.Doc[],
  timeoutMs = 15_000,
): Promise<void> {
  await waitFor(
    async () => {
      const table = await tableProjection(server, pageId);
      for (const doc of docs) {
        const projected = normalizeProjected(projectBlocks(doc));
        if (JSON.stringify(canonical(projected)) !== JSON.stringify(canonical(table))) {
          return undefined;
        }
      }
      return true;
    },
    timeoutMs,
    "table projection to match clients",
  );
}

async function loadServerDoc(server: TestServer, pageId: string): Promise<Y.Doc> {
  const rows = await server.database.db
    .select({ state: documents.state })
    .from(documents)
    .where(eq(documents.pageId, pageId));
  const doc = new Y.Doc();
  if (rows[0]) {
    Y.applyUpdate(doc, rows[0].state);
  }
  return doc;
}

class ReplayProvider extends HocuspocusProvider {
  replayUpdates: Uint8Array[] = [];

  override startSync(): void {
    const updates = this.replayUpdates;
    if (updates.length > 0) {
      this.replayUpdates = [];
      const merged = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
      if (merged) {
        super.documentUpdateHandler(merged, "replay");
      }
    }
    super.startSync();
    if (updates.length > 0) {
      this.incrementUnsyncedChanges();
    }
  }
}

async function waitForSynced(provider: HocuspocusProvider): Promise<void> {
  if (provider.isSynced) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for sync")), 8000);
    const onSynced = ({ state }: { state: boolean }) => {
      if (!state) return;
      clearTimeout(timer);
      provider.off("synced", onSynced);
      provider.off("authenticationFailed", onFailed);
      resolve();
    };
    const onFailed = ({ reason }: { reason: string }) => {
      clearTimeout(timer);
      provider.off("synced", onSynced);
      provider.off("authenticationFailed", onFailed);
      reject(new Error(`Authentication failed: ${reason}`));
    };
    provider.on("synced", onSynced);
    provider.on("authenticationFailed", onFailed);
  });
}

async function goOffline(client: Client): Promise<void> {
  client.provider.configuration.websocketProvider.disconnect();
  await waitFor(
    () =>
      client.provider.configuration.websocketProvider.status === WebSocketStatus.Disconnected
        ? true
        : undefined,
    5000,
    "client to disconnect",
  );
}

function captureUpdates(
  doc: Y.Doc,
  provider: HocuspocusProvider,
): { updates: Uint8Array[]; stop(): void } {
  const updates: Uint8Array[] = [];
  const listener = (update: Uint8Array, origin: unknown) => {
    if (origin !== provider) {
      updates.push(update);
    }
  };
  doc.on("update", listener);
  return {
    updates,
    stop() {
      doc.off("update", listener);
    },
  };
}

async function reconnectWithUpdates(
  port: number,
  pageId: string,
  client: Client,
  updates: Uint8Array[],
): Promise<Client> {
  client.provider.destroy();
  const doc = client.doc;
  const provider = new ReplayProvider({
    url: `ws://127.0.0.1:${port}/collab`,
    name: pageId,
    document: doc,
  });
  provider.replayUpdates = updates;
  const replacement: Client = {
    provider,
    doc,
    close() {
      provider.destroy();
      doc.destroy();
    },
  };
  const index = clients.indexOf(client);
  if (index >= 0) {
    clients[index] = replacement;
  } else {
    clients.push(replacement);
  }
  await waitForSynced(provider);
  return replacement;
}

async function closeClient(client: Client): Promise<void> {
  const index = clients.indexOf(client);
  if (index >= 0) {
    clients.splice(index, 1);
  }
  client.close();
}

async function closeServer(server: TestServer): Promise<void> {
  const index = served.indexOf(server);
  if (index >= 0) {
    served.splice(index, 1);
  }
  await server.close();
}

function findBlockElement(doc: Y.Doc, id: string): Y.XmlElement {
  const walk = (container: Y.XmlFragment | Y.XmlElement): Y.XmlElement | null => {
    for (const child of container.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === "blockContainer" && child.getAttribute("id") === id) {
        return child;
      }
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  const found = walk(doc.getXmlFragment(DOCUMENT_FRAGMENT));
  if (!found) {
    throw new Error(`No block element ${id}`);
  }
  return found;
}

function firstXmlText(element: Y.XmlElement): Y.XmlText | null {
  for (const child of element.toArray()) {
    if (child instanceof Y.XmlText) return child;
    if (child instanceof Y.XmlElement) {
      const found = firstXmlText(child);
      if (found) return found;
    }
  }
  return null;
}

function typeInto(doc: Y.Doc, id: string, text: string, origin: unknown): void {
  const block = findBlockElement(doc, id);
  let target = firstXmlText(block);
  if (!target) {
    const content = block
      .toArray()
      .find(
        (child): child is Y.XmlElement =>
          child instanceof Y.XmlElement && child.nodeName === "paragraph",
      );
    if (!content) throw new Error(`No editable content in block ${id}`);
    target = new Y.XmlText();
    const textNode = target;
    doc.transact(() => content.insert(0, [textNode]), origin);
  }
  const targetText = target;
  doc.transact(() => {
    targetText.insert(targetText.length, text);
  }, origin);
}

function moveTopLevelToEnd(doc: Y.Doc, id: string, origin: unknown): void {
  const group = doc
    .getXmlFragment(DOCUMENT_FRAGMENT)
    .toArray()
    .find(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "blockGroup",
    );
  if (!group) throw new Error("No blockGroup");
  const children = group.toArray();
  const source = children.find(
    (child): child is Y.XmlElement =>
      child instanceof Y.XmlElement &&
      child.nodeName === "blockContainer" &&
      child.getAttribute("id") === id,
  );
  if (!source) throw new Error(`No top-level block ${id}`);
  const index = children.indexOf(source);
  const clone = source.clone();
  doc.transact(() => {
    group.delete(index, 1);
    group.insert(group.length, [clone]);
  }, origin);
}

function moveIntoParent(doc: Y.Doc, id: string, parentId: string, origin: unknown): void {
  const source = findBlockElement(doc, id);
  const clone = source.clone();
  const parent = findBlockElement(doc, parentId);
  const sourceParent = source.parent;
  if (!(sourceParent instanceof Y.XmlElement)) {
    throw new Error("Source has no parent element");
  }
  const siblings = sourceParent.toArray();
  const index = siblings.indexOf(source);
  if (index < 0) throw new Error("Source not in parent");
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
  }, origin);
}

interface HttpBlockNode {
  id: string;
  parentBlockId: string | null;
  plainText: string;
  children?: HttpBlockNode[];
}

function flattenHttpBlocks(blocks: unknown): HttpBlockNode[] {
  if (!Array.isArray(blocks)) return [];
  const result: HttpBlockNode[] = [];
  const visit = (list: unknown[]): void => {
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const node = item as HttpBlockNode;
      result.push(node);
      if (Array.isArray(node.children)) visit(node.children);
    }
  };
  visit(blocks);
  return result;
}

async function setupRecoveryPage(
  server: TestServer,
  texts: string[],
): Promise<{ pageId: string; ids: Map<string, string> }> {
  const pageId = await createPage(server);
  const inserted = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
    children: texts.map((content) => ({ type: "paragraph", content })),
  });
  expect(inserted.status).toBe(200);
  const tree = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
  expect(tree.status).toBe(200);
  const ids = new Map<string, string>();
  for (const node of flattenHttpBlocks(tree.json?.blocks)) {
    ids.set(node.plainText, node.id);
  }
  for (const text of texts) {
    if (!ids.has(text)) throw new Error(`Missing setup block ${text}`);
  }
  return { pageId, ids };
}

const served: TestServer[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const server of served.splice(0)) {
    await server.close();
  }
});

async function makeServer(options: Parameters<typeof startServer>[0] = {}): Promise<TestServer> {
  const server = await startServer(options);
  served.push(server);
  return server;
}

async function makeClient(port: number, pageId: string): Promise<Client> {
  const client = await openClient(port, pageId);
  clients.push(client);
  return client;
}

describe("prototype documents and HTTP writes", () => {
  it("1. converges two clients and an HTTP insert at the same time", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const a = await makeClient(server.port, pageId);
    const b = await makeClient(server.port, pageId);

    const firstId = projectBlocks(a.doc)[0]?.id ?? "";
    // Both clients edit and the server inserts concurrently.
    insertBlocks(a.doc, [{ type: "paragraph", content: "from A" }], {}, "client-a");
    insertBlocks(b.doc, [{ type: "paragraph", content: "from B" }], {}, "client-b");
    const postPromise = api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [{ type: "paragraph", content: "from HTTP" }],
      after: firstId,
    });
    const post = await postPromise;
    expect(post.status).toBe(200);

    await waitFor(
      () => {
        const pa = normalizeProjected(projectBlocks(a.doc));
        const pb = normalizeProjected(projectBlocks(b.doc));
        if (JSON.stringify(pa) !== JSON.stringify(pb)) return undefined;
        const texts = projectBlocks(a.doc).map((row) => row.plainText);
        return ["from A", "from B", "from HTTP"].every((text) => texts.includes(text))
          ? true
          : undefined;
      },
      15_000,
      "clients to converge",
    );
    await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    await waitForTableMatch(server, pageId, [a.doc, b.doc]);
  }, 30_000);

  it("2. an HTTP response means the change is in the tables", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const before = await server.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, pageId));
    const result = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [{ type: "paragraph", content: "saved before response" }],
    });
    expect(result.status).toBe(200);
    const after = await server.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, pageId));
    expect(after).toHaveLength(1);
    expect(
      Buffer.from(after[0]?.state ?? new Uint8Array()).equals(
        Buffer.from(before[0]?.state ?? new Uint8Array()),
      ),
    ).toBe(false);
    const rows = await server.database.db.select().from(blocks).where(eq(blocks.pageId, pageId));
    expect(rows.some((row) => row.plainText === "saved before response")).toBe(true);
    const serverDoc = await loadServerDoc(server, pageId);
    try {
      expect(normalizeProjected(projectBlocks(serverDoc))).toEqual(
        await tableProjection(server, pageId),
      );
    } finally {
      serverDoc.destroy();
    }
  }, 20_000);

  it("3. GET inside the debounce window includes a client edit", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const client = await makeClient(server.port, pageId);
    const first = projectBlocks(client.doc)[0];
    updateBlock(client.doc, first?.id ?? "", { content: "unsaved yet" }, "client");
    // The provider has sent the update; the server debounce has not fired.
    await waitFor(
      () => (client.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "server sync acknowledgement",
    );
    const response = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(response.status).toBe(200);
    const texts = JSON.stringify(response.json?.blocks);
    expect(texts).toContain("unsaved yet");
    await waitForTableMatch(server, pageId, [client.doc], 5000);
  }, 20_000);

  it("4. content and ids survive a restart on the same data directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "ooorganize-restart-test-"));
    const webDir = join(root, "web");
    await mkdir(webDir, { recursive: true });
    await writeFile(join(webDir, "index.html"), INDEX_HTML);
    const first = await makeServer({ root, webDir, dataDir: join(root, "data"), keepFiles: true });
    const pageId = await createPage(first);
    const client = await makeClient(first.port, pageId);
    const firstId = projectBlocks(client.doc)[0]?.id ?? "";
    updateBlock(client.doc, firstId, { content: "persisted" }, "client");
    await api(first, "GET", `/api/prototype/pages/${pageId}/blocks`);
    await waitForTableMatch(first, pageId, [client.doc], 5000);
    const expectedBlocks = await tableProjection(first, pageId);
    client.close();
    clients.splice(clients.indexOf(client), 1);
    await first.close();
    served.splice(served.indexOf(first), 1);

    const second = await makeServer({ root, webDir, dataDir: join(root, "data"), keepFiles: true });
    const secondClient = await makeClient(second.port, pageId);
    const response = await api(second, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(response.status).toBe(200);
    expect(await tableProjection(second, pageId)).toEqual(expectedBlocks);
    expect(projectBlocks(secondClient.doc).map((row) => row.id)).toEqual(
      expectedBlocks.map((row) => row.id),
    );
    expect(projectBlocks(secondClient.doc).some((row) => row.plainText === "persisted")).toBe(true);
    secondClient.close();
    clients.splice(clients.indexOf(secondClient), 1);
    await second.close();
    served.splice(served.indexOf(second), 1);
    await rm(root, { recursive: true, force: true });
  }, 40_000);

  it("5. shutdown saves an unsaved edit before closing", async () => {
    const root = await mkdtemp(join(tmpdir(), "ooorganize-shutdown-test-"));
    const webDir = join(root, "web");
    await mkdir(webDir, { recursive: true });
    await writeFile(join(webDir, "index.html"), INDEX_HTML);
    const dataDir = join(root, "data");
    const server = await makeServer({ root, webDir, dataDir, keepFiles: true });
    const pageId = await createPage(server);
    const client = await makeClient(server.port, pageId);
    const first = projectBlocks(client.doc)[0];
    updateBlock(client.doc, first?.id ?? "", { content: "shutdown edit" }, "client");
    await waitFor(
      () => (client.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "server to receive the edit",
    );
    client.close();
    clients.splice(clients.indexOf(client), 1);
    await server.close();
    served.splice(served.indexOf(server), 1);
    const check = await startServer({ root, webDir, dataDir, keepFiles: true });
    served.push(check);
    const response = await api(check, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.json?.blocks)).toContain("shutdown edit");
    await check.close();
    served.splice(served.indexOf(check), 1);
    await rm(root, { recursive: true, force: true });
  }, 30_000);

  it("6. a failed save returns 503, keeps the change and a later save stores it", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const database = server.database.db;
    const originalTransaction = database.transaction.bind(database);
    let failures = 1;
    (database as unknown as { transaction: typeof database.transaction }).transaction = ((
      callback: Parameters<typeof database.transaction>[0],
      config?: Parameters<typeof database.transaction>[1],
    ) => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("simulated save failure"));
      }
      return originalTransaction(callback, config);
    }) as typeof database.transaction;

    const result = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [{ type: "paragraph", content: "kept in memory" }],
    });
    expect(result.status).toBe(503);
    expect(result.json?.code).toBe("service_unavailable");
    const rowsBefore = await server.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, pageId));
    expect(rowsBefore.some((row) => row.plainText === "kept in memory")).toBe(false);

    (database as unknown as { transaction: typeof database.transaction }).transaction =
      originalTransaction;
    // The change must be retried by the normal save without another edit or request.
    await waitFor(
      async () => {
        const rows = await server.database.db
          .select()
          .from(blocks)
          .where(eq(blocks.pageId, pageId));
        return rows.some((row) => row.plainText === "kept in memory") ? true : undefined;
      },
      8000,
      "failed save to be retried",
    );
    await waitFor(
      () => (server.pageDocuments.hocuspocus.documents.size === 0 ? true : undefined),
      8000,
      "retried document to unload",
    );
    const response = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.json?.blocks)).toContain("kept in memory");
    await waitForTableMatch(server, pageId, [await loadServerDoc(server, pageId)]);
  }, 30_000);

  it("7. the same block id in two pages gets repaired on the second page", async () => {
    const server = await makeServer();
    const pageA = await createPage(server);
    const pageB = await createPage(server);
    const sharedId = "11111111-1111-4111-8111-111111111111";
    const docA = blocksToYDoc([{ id: sharedId, type: "paragraph", content: "page A" }]);
    const docB = blocksToYDoc([{ id: sharedId, type: "paragraph", content: "page B" }]);
    try {
      await Promise.all([
        saveDocument(server.database.db, pageA, docA),
        saveDocument(server.database.db, pageB, docB),
      ]);
    } finally {
      docA.destroy();
      docB.destroy();
    }
    const rowsA = await server.database.db.select().from(blocks).where(eq(blocks.pageId, pageA));
    const rowsB = await server.database.db.select().from(blocks).where(eq(blocks.pageId, pageB));
    expect(rowsA.map((row) => row.id)).toContain(sharedId);
    expect(rowsA.map((row) => row.plainText)).toContain("page A");
    expect(rowsB.map((row) => row.plainText)).toContain("page B");
    expect(rowsB.map((row) => row.id)).not.toContain(sharedId);
    expect(rowsB).toHaveLength(1);
    expect(rowsB[0]?.id).toMatch(UUID_PATTERN);
  }, 20_000);

  it("8. duplicate ids from concurrent moves merge into one and reach both clients", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const a = await makeClient(server.port, pageId);
    const b = await makeClient(server.port, pageId);
    const firstId = projectBlocks(a.doc)[0]?.id ?? "";
    updateBlock(a.doc, firstId, { content: "a" }, "client-a");
    insertBlocks(a.doc, [{ type: "paragraph", content: "b" }], {}, "client-a");
    insertBlocks(a.doc, [{ type: "paragraph", content: "c" }], {}, "client-a");
    await waitFor(
      () => {
        const rows = projectBlocks(b.doc);
        return rows.some((row) => row.plainText === "c") ? true : undefined;
      },
      5000,
      "second client to receive blocks",
    );
    const rowsA = projectBlocks(a.doc);
    const target = rowsA.find((row) => row.plainText === "b");
    const one = rowsA.find((row) => row.plainText === "a");
    const three = rowsA.find((row) => row.plainText === "c");
    if (!target || !one || !three) throw new Error("expected blocks");

    // Both clients concurrently "move" another block onto the same id.
    const setContainerId = (doc: Y.Doc, oldId: string, newId: string) => {
      const containers: Y.XmlElement[] = [];
      const visit = (el: Y.XmlElement) => {
        if (el.nodeName === "blockContainer") containers.push(el);
        for (const child of el.toArray()) {
          if (child instanceof Y.XmlElement) visit(child);
        }
      };
      for (const child of doc.getXmlFragment("document").toArray()) {
        if (child instanceof Y.XmlElement) visit(child);
      }
      const container = containers.find((el) => el.getAttribute("id") === oldId);
      if (!container) throw new Error(`container ${oldId} not found`);
      container.setAttribute("id", newId);
    };
    a.doc.transact(() => setContainerId(a.doc, one.id, target.id), "client-a");
    b.doc.transact(() => setContainerId(b.doc, three.id, target.id), "client-b");

    await waitFor(
      async () => {
        const rows = await server.database.db
          .select()
          .from(blocks)
          .where(eq(blocks.pageId, pageId));
        const ids = rows.map((row) => row.id);
        if (ids.length !== 1 || ids[0] !== target.id) return undefined;
        const pa = projectBlocks(a.doc)
          .map((row) => row.id)
          .sort();
        const pb = projectBlocks(b.doc)
          .map((row) => row.id)
          .sort();
        const table = [...ids].sort();
        if (JSON.stringify(pa) !== JSON.stringify(table)) return undefined;
        if (JSON.stringify(pb) !== JSON.stringify(table)) return undefined;
        return true;
      },
      15_000,
      "duplicate ids to be merged and synced",
    );
    await waitForTableMatch(server, pageId, [a.doc, b.doc], 5000);
    const finalRows = await tableProjection(server, pageId);
    expect(finalRows).toHaveLength(1);
    expect(finalRows[0]?.id).toBe(target.id);
    expect([...(finalRows[0]?.plainText ?? "")].sort().join("")).toBe("abc");
  }, 30_000);

  it("9. created_at never changes and last_edited_at changes only on edited blocks", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const inserted = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [
        { type: "paragraph", content: "first edited" },
        { type: "paragraph", content: "untouched" },
      ],
    });
    expect(inserted.status).toBe(200);
    const old = new Date("2020-01-01T00:00:00.000Z");
    await server.database.db
      .update(blocks)
      .set({ createdAt: old, lastEditedAt: old })
      .where(eq(blocks.pageId, pageId));
    await server.database.db
      .update(pages)
      .set({ createdAt: old, lastEditedAt: old })
      .where(eq(pages.id, pageId));

    const beforeRows = await server.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, pageId));
    const edited = beforeRows.find((row) => row.plainText === "first edited");
    const untouched = beforeRows.find((row) => row.plainText === "untouched");
    if (!edited || !untouched) throw new Error("expected rows");
    const patch = await api(server, "PATCH", `/api/prototype/pages/${pageId}/blocks/${edited.id}`, {
      content: "changed",
    });
    expect(patch.status).toBe(200);

    const afterRows = await server.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, pageId));
    const editedAfter = afterRows.find((row) => row.id === edited.id);
    const untouchedAfter = afterRows.find((row) => row.id === untouched.id);
    expect(editedAfter?.createdAt.getTime()).toBe(old.getTime());
    expect(untouchedAfter?.createdAt.getTime()).toBe(old.getTime());
    expect(editedAfter?.lastEditedAt.getTime()).toBeGreaterThan(old.getTime());
    expect(untouchedAfter?.lastEditedAt.getTime()).toBe(old.getTime());
    const [page] = await server.database.db.select().from(pages).where(eq(pages.id, pageId));
    expect(page?.createdAt.getTime()).toBe(old.getTime());
    expect(page?.lastEditedAt.getTime()).toBeGreaterThan(old.getTime());
  }, 20_000);

  it("10. refuses unknown, trashed and non-UUID documents and wrong Origin/path", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const countBefore = await server.database.db.select().from(documents);

    const expectRefused = async (name: string) => {
      const doc = new Y.Doc();
      const provider = new HocuspocusProvider({
        url: `ws://127.0.0.1:${server.port}/collab`,
        name,
        document: doc,
      });
      try {
        const result = await new Promise<string>((resolve) => {
          const timer = setTimeout(() => resolve("timeout"), 3000);
          provider.on("authenticationFailed", () => {
            clearTimeout(timer);
            resolve("refused");
          });
          provider.on("synced", () => {
            clearTimeout(timer);
            resolve("synced");
          });
        });
        expect(result, name).toBe("refused");
      } finally {
        provider.destroy();
        doc.destroy();
      }
    };

    await expectRefused("00000000-0000-4000-8000-000000000000");
    await expectRefused("not-a-uuid");

    const [pageRow] = await server.database.db.select().from(pages).where(eq(pages.id, pageId));
    expect(pageRow).toBeDefined();
    await server.database.db
      .update(pages)
      .set({ inTrash: true, trashedAt: new Date() })
      .where(eq(pages.id, pageId));
    await expectRefused(pageId);

    const countAfter = await server.database.db.select().from(documents);
    expect(countAfter.length).toBe(countBefore.length);

    const upgrade = (path: string, origin?: string): Promise<number | undefined> =>
      new Promise((resolve) => {
        const req = httpRequest({
          host: "127.0.0.1",
          port: server.port,
          path,
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
            Host: `127.0.0.1:${server.port}`,
            ...(origin === undefined ? {} : { Origin: origin }),
          },
        });
        req.on("response", (res) => {
          resolve(res.statusCode);
          res.resume();
        });
        req.on("upgrade", (res, socket) => {
          resolve(res.statusCode);
          socket.destroy();
        });
        req.on("error", () => {
          resolve(undefined);
        });
        req.end();
      });
    expect(await upgrade("/collab", "http://evil.example")).toBe(403);
    expect(await upgrade("/other")).toBe(404);
    expect(await upgrade("/collab", `http://127.0.0.1:${server.port}`)).toBe(101);
  }, 30_000);

  for (const seed of [1, 2, 3]) {
    it(`11. random edits with 3 clients and HTTP converge (seed ${seed})`, async () => {
      let rngState = seed >>> 0;
      const random = (): number => {
        rngState = (rngState + 0x6d2b79f5) >>> 0;
        let value = rngState;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(items: T[]): T | undefined =>
        items.length === 0 ? undefined : items[Math.floor(random() * items.length)];

      const server = await makeServer();
      const pageId = await createPage(server);
      const clients = await Promise.all([
        makeClient(server.port, pageId),
        makeClient(server.port, pageId),
        makeClient(server.port, pageId),
      ]);
      const offline = clients[2] as Client;

      const contentTypes = new Set([
        "paragraph",
        "heading",
        "bulletListItem",
        "numberedListItem",
        "checkListItem",
        "quote",
        "toggleListItem",
        "codeBlock",
      ]);

      const findFullBlock = (blockId: string, doc: Y.Doc) => {
        const full = yDocToBlocks(doc);
        const visit = (list: typeof full): (typeof full)[number] | undefined => {
          for (const block of list) {
            if (block.id === blockId) return block;
            const nested = visit(block.children as typeof full);
            if (nested) return nested;
          }
          return undefined;
        };
        return visit(full);
      };

      try {
        for (let step = 0; step < 200; step += 1) {
          if (step === 60) {
            offline.provider.disconnect();
          }
          if (step === 100) {
            void offline.provider.connect();
          }
          const kind = Math.floor(random() * 4);
          const useHttp = random() < 0.25;

          if (useHttp) {
            const anchorDoc = clients[0]?.doc;
            if (!anchorDoc) throw new Error("missing anchor doc");
            const rows = projectBlocks(anchorDoc);
            const row = pick(rows);
            if (kind === 0 || row === undefined) {
              const response = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
                children: [{ type: "paragraph", content: `http-${seed}-${step}` }],
              });
              expect([200, 503]).toContain(response.status);
            } else if (kind === 1) {
              const response = await api(
                server,
                "PATCH",
                `/api/prototype/pages/${pageId}/blocks/${row.id}`,
                { content: `http-edit-${seed}-${step}` },
              );
              expect([200, 404, 503]).toContain(response.status);
            } else if (kind === 2) {
              const response = await api(
                server,
                "DELETE",
                `/api/prototype/pages/${pageId}/blocks/${row.id}`,
              );
              expect([200, 404, 503]).toContain(response.status);
            } else {
              const target = pick(rows.filter((candidate) => candidate.id !== row.id));
              const full = findFullBlock(row.id, anchorDoc);
              if (target !== undefined && full !== undefined) {
                const removed = await api(
                  server,
                  "DELETE",
                  `/api/prototype/pages/${pageId}/blocks/${row.id}`,
                );
                if (removed.status === 200) {
                  const response = await api(
                    server,
                    "POST",
                    `/api/prototype/pages/${pageId}/blocks`,
                    {
                      children: [
                        {
                          type: full.type,
                          props: full.props,
                          content: full.content,
                        } as unknown as EditorPartialBlock,
                      ],
                      after: target.id,
                    },
                  );
                  expect([200, 404, 503]).toContain(response.status);
                }
              }
            }
            continue;
          }

          const client = pick(clients);
          if (!client) throw new Error("missing client");
          const rows = projectBlocks(client.doc);
          const row = pick(rows);
          try {
            if (kind === 0 || row === undefined) {
              const after = random() < 0.5 ? pick(rows) : undefined;
              insertBlocks(
                client.doc,
                [{ type: "paragraph", content: `c-${seed}-${step}` }],
                after === undefined ? {} : { afterId: after.id },
                `client-${seed}-${step}`,
              );
            } else if (kind === 1) {
              const editable = rows.filter((candidate) => contentTypes.has(candidate.type));
              const target = pick(editable);
              if (target) {
                updateBlock(
                  client.doc,
                  target.id,
                  { content: `edit-${seed}-${step}` },
                  `client-${seed}-${step}`,
                );
              }
            } else if (kind === 2) {
              removeBlock(client.doc, row.id, `client-${seed}-${step}`);
            } else {
              const target = pick(rows.filter((candidate) => candidate.id !== row.id));
              const full = findFullBlock(row.id, client.doc);
              if (target !== undefined && full !== undefined) {
                removeBlock(client.doc, row.id, `client-${seed}-${step}`);
                insertBlocks(
                  client.doc,
                  [
                    {
                      type: full.type,
                      props: full.props,
                      content: full.content,
                    } as unknown as EditorPartialBlock,
                  ],
                  { afterId: target.id },
                  `client-${seed}-${step}`,
                );
              }
            }
          } catch (error) {
            if (!(error instanceof BlockNotFoundError) && !(error instanceof InvalidBlockError)) {
              throw error;
            }
            // A concurrent removal can invalidate a locally chosen id, and a
            // random anchor can be invalid for the schema; skip that operation.
          }
        }

        await waitFor(
          () => {
            const all = clients.map((client) =>
              JSON.stringify(canonical(normalizeProjected(projectBlocks(client.doc)))),
            );
            if (all.every((value) => value === all[0])) {
              return true;
            }
            return undefined;
          },
          20_000,
          `clients to converge (seed ${seed})`,
        );
        await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
        await waitForTableMatch(
          server,
          pageId,
          clients.map((client) => client.doc),
          20_000,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`seed ${seed} failed: ${message}`, { cause: error });
      }
    }, 120_000);
  }

  it("12. without OO_PROTOTYPE the routes are 404 and /collab refuses connections", async () => {
    const server = await makeServer({ prototype: false });
    expect((await api(server, "POST", "/api/prototype/pages")).status).toBe(404);
    const pageResponse = await api(
      server,
      "GET",
      "/api/prototype/pages/00000000-0000-4000-8000-000000000000/blocks",
    );
    expect(pageResponse.status).toBe(404);
    expect(pageResponse.json?.code).toBe("object_not_found");

    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${server.port}/collab`,
      name: "00000000-0000-4000-8000-000000000000",
      document: doc,
    });
    try {
      const result = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), 2000);
        provider.on("synced", () => {
          clearTimeout(timer);
          resolve("synced");
        });
        provider.on("status", ({ status }: { status: WebSocketStatus }) => {
          if (status === WebSocketStatus.Disconnected) {
            clearTimeout(timer);
            resolve("refused");
          }
        });
        provider.on("authenticationFailed", () => {
          clearTimeout(timer);
          resolve("refused");
        });
      });
      expect(result).toBe("refused");
    } finally {
      provider.destroy();
      doc.destroy();
    }
  }, 20_000);

  it("13. a slow save does not deadlock a concurrent HTTP write", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const client = await makeClient(server.port, pageId);
    const database = server.database.db;
    const originalTransaction = database.transaction.bind(database);
    let slow = true;
    (database as unknown as { transaction: typeof database.transaction }).transaction = (async (
      callback: Parameters<typeof database.transaction>[0],
      config?: Parameters<typeof database.transaction>[1],
    ) => {
      if (slow) {
        await delay(1500);
      }
      return originalTransaction(callback, config);
    }) as typeof database.transaction;

    try {
      const firstId = projectBlocks(client.doc)[0]?.id ?? "";
      updateBlock(client.doc, firstId, { content: "client edit before write" }, "client");
      await waitFor(
        () => (client.provider.unsyncedChanges === 0 ? true : undefined),
        5000,
        "server to receive the client edit",
      );
      const response = await withTimeout(
        api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
          children: [{ type: "paragraph", content: "http during slow save" }],
          after: firstId,
        }),
        12_000,
        "HTTP write during slow save",
      );
      expect(response.status).toBe(200);
      const get = await withTimeout(
        api(server, "GET", `/api/prototype/pages/${pageId}/blocks`),
        12_000,
        "GET after slow save",
      );
      expect(get.status).toBe(200);
      expect(JSON.stringify(get.json?.blocks)).toContain("http during slow save");
    } finally {
      slow = false;
      (database as unknown as { transaction: typeof database.transaction }).transaction =
        originalTransaction;
    }
    await waitForTableMatch(server, pageId, [client.doc], 10_000);
  }, 60_000);

  it("14. a rejected request does not cancel a pending client save", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const client = await makeClient(server.port, pageId);
    const firstId = projectBlocks(client.doc)[0]?.id ?? "";
    updateBlock(client.doc, firstId, { content: "pending before rejected" }, "client");
    await waitFor(
      () => (client.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "server to receive the pending edit",
    );
    const rejected = await api(
      server,
      "DELETE",
      `/api/prototype/pages/${pageId}/blocks/00000000-0000-4000-8000-000000000000`,
    );
    expect(rejected.status).toBe(404);
    // Query the table directly: GET saves and would hide a lost save schedule.
    await waitFor(
      async () => {
        const rows = await server.database.db
          .select()
          .from(blocks)
          .where(eq(blocks.pageId, pageId));
        return rows.some((row) => row.plainText === "pending before rejected") ? true : undefined;
      },
      8000,
      "pending client edit to be saved",
    );
  }, 30_000);

  it("15. failed debounced saves are logged on every attempt and retried", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const client = await makeClient(server.port, pageId);
    const database = server.database.db;
    const originalTransaction = database.transaction.bind(database);
    const warnSpy = vi.spyOn(server.app.log, "warn").mockImplementation(() => {});
    let failures = 2;
    (database as unknown as { transaction: typeof database.transaction }).transaction = ((
      callback: Parameters<typeof database.transaction>[0],
      config?: Parameters<typeof database.transaction>[1],
    ) => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("simulated debounced save failure"));
      }
      return originalTransaction(callback, config);
    }) as typeof database.transaction;

    try {
      const firstId = projectBlocks(client.doc)[0]?.id ?? "";
      updateBlock(client.doc, firstId, { content: "debounced save retry" }, "client");
      await waitFor(
        () => {
          const matching = warnSpy.mock.calls.filter(([entry]) => {
            if (typeof entry !== "object" || entry === null) return false;
            const record = entry as Record<string, unknown>;
            return (
              record.pageId === pageId &&
              typeof record.message === "string" &&
              record.message.includes("simulated debounced save failure")
            );
          });
          return matching.length >= 2 ? true : undefined;
        },
        12_000,
        "two failed debounced saves to be logged",
      );
      (database as unknown as { transaction: typeof database.transaction }).transaction =
        originalTransaction;
      await waitFor(
        async () => {
          const rows = await server.database.db
            .select()
            .from(blocks)
            .where(eq(blocks.pageId, pageId));
          return rows.some((row) => row.plainText === "debounced save retry") ? true : undefined;
        },
        10_000,
        "debounced save retry to succeed",
      );
    } finally {
      (database as unknown as { transaction: typeof database.transaction }).transaction =
        originalTransaction;
      warnSpy.mockRestore();
    }
  }, 30_000);

  it("16. HTTP block writes support parent+after and removing a column", async () => {
    interface InsertedBlock {
      id: string;
      children?: InsertedBlock[];
    }
    const server = await makeServer();
    const pageId = await createPage(server);
    const toggleResult = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [
        {
          type: "toggleListItem",
          content: "toggle",
          children: [{ type: "paragraph", content: "child one" }],
        },
      ],
    });
    expect(toggleResult.status).toBe(200);
    const insertedToggle = (toggleResult.json?.blocks as InsertedBlock[] | undefined)?.[0];
    expect(typeof insertedToggle?.id).toBe("string");
    const childId = insertedToggle?.children?.[0]?.id;
    expect(typeof childId).toBe("string");

    const childResult = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [{ type: "paragraph", content: "child two" }],
      parent: insertedToggle?.id,
      after: childId,
    });
    expect(childResult.status).toBe(200);
    const tree = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(tree.status).toBe(200);
    const toggleNode = (
      tree.json?.blocks as
        | Array<{
            id: string;
            children?: Array<{ id: string; plainText: string; children?: unknown }>;
          }>
        | undefined
    )?.find((node) => node.id === insertedToggle?.id);
    expect(toggleNode?.children?.map((child) => child.plainText)).toEqual([
      "child one",
      "child two",
    ]);

    const columnsResult = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [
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
    });
    expect(columnsResult.status).toBe(200);
    const columnList = (columnsResult.json?.blocks as InsertedBlock[] | undefined)?.[0];
    const leftColumnId = columnList?.children?.[0]?.id;
    expect(typeof leftColumnId).toBe("string");
    const removed = await api(
      server,
      "DELETE",
      `/api/prototype/pages/${pageId}/blocks/${leftColumnId}`,
    );
    expect(removed.status).toBe(200);
    const removedText = JSON.stringify(removed.json?.blocks);
    expect(removedText).not.toContain("columnList");
    expect(removedText).not.toContain('"plainText":"left"');
    expect(removedText).toContain('"plainText":"right"');
  }, 30_000);

  it("17. unloads documents after a dirty client edit is saved", async () => {
    const server = await makeServer();
    const pageIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      pageIds.push(await createPage(server));
    }
    for (const pageId of pageIds) {
      const client = await makeClient(server.port, pageId);
      const firstId = projectBlocks(client.doc)[0]?.id ?? "";
      updateBlock(client.doc, firstId, { content: `left ${pageId}` }, "client");
      await waitFor(
        () => (client.provider.unsyncedChanges === 0 ? true : undefined),
        5000,
        "client edit to reach the server",
      );
      client.close();
      clients.splice(clients.indexOf(client), 1);
    }
    await waitFor(
      async () => {
        const rows = await server.database.db.select().from(blocks);
        return pageIds.every((pageId) =>
          rows.some((row) => row.pageId === pageId && row.plainText === `left ${pageId}`),
        )
          ? true
          : undefined;
      },
      15_000,
      "dirty pages to be saved",
    );
    await waitFor(
      () => (server.pageDocuments.hocuspocus.documents.size === 0 ? true : undefined),
      10_000,
      "saved documents to unload",
    );
  }, 40_000);

  it("18. refuses a non-canonical spelling of a page id", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const dashed = await makeClient(server.port, pageId);
    const firstId = projectBlocks(dashed.doc)[0]?.id ?? "";
    updateBlock(dashed.doc, firstId, { content: "from-dashed" }, "client");
    await waitFor(
      () => (dashed.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "dashed client edit to reach the server",
    );
    const post = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [{ type: "paragraph", content: "from-http" }],
      after: firstId,
    });
    expect(post.status).toBe(200);

    const expectRefused = async (name: string): Promise<void> => {
      const doc = new Y.Doc();
      const provider = new HocuspocusProvider({
        url: `ws://127.0.0.1:${server.port}/collab`,
        name,
        document: doc,
      });
      try {
        const result = await new Promise<string>((resolve) => {
          const timer = setTimeout(() => resolve("timeout"), 3000);
          provider.on("authenticationFailed", () => {
            clearTimeout(timer);
            resolve("refused");
          });
          provider.on("synced", () => {
            clearTimeout(timer);
            resolve("synced");
          });
        });
        expect(result, name).toBe("refused");
      } finally {
        provider.destroy();
        doc.destroy();
      }
    };
    await expectRefused(pageId.replaceAll("-", ""));
    await expectRefused(pageId.toUpperCase());

    const keys = [...server.pageDocuments.hocuspocus.documents.keys()];
    expect(keys).toContain(pageId);
    expect(keys).not.toContain(pageId.replaceAll("-", ""));
    expect(keys).not.toContain(pageId.toUpperCase());
    const get = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(get.status).toBe(200);
    expect(JSON.stringify(get.json?.blocks)).toContain("from-dashed");
    expect(JSON.stringify(get.json?.blocks)).toContain("from-http");
  }, 30_000);

  it("19. strips NUL and unpaired surrogates from HTTP and client writes", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const post = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [{ type: "paragraph", content: "http\u0000text\ud800" }],
    });
    expect(post.status).toBe(200);
    const client = await makeClient(server.port, pageId);
    const fragment = client.doc.getXmlFragment(DOCUMENT_FRAGMENT);
    let paragraphText: Y.XmlText | undefined;
    const findText = (element: Y.XmlElement): Y.XmlText | undefined => {
      if (element.nodeName === "paragraph") {
        const textNode = element.toArray().find((child) => child instanceof Y.XmlText);
        if (textNode instanceof Y.XmlText) return textNode;
      }
      for (const child of element.toArray()) {
        if (child instanceof Y.XmlElement) {
          const found = findText(child);
          if (found) return found;
        }
      }
      return undefined;
    };
    for (const child of fragment.toArray()) {
      if (child instanceof Y.XmlElement) {
        paragraphText = findText(child);
        if (paragraphText) break;
      }
    }
    expect(paragraphText).toBeDefined();
    client.doc.transact(() => {
      paragraphText?.insert(paragraphText.length, "client\u0000raw\ud800text");
    }, "raw-client");
    await waitFor(
      () => (client.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "raw client edit to reach the server",
    );
    await waitFor(
      async () => {
        const rows = await server.database.db
          .select()
          .from(blocks)
          .where(eq(blocks.pageId, pageId));
        return rows.some((row) => row.plainText.includes("client")) &&
          !rows.some((row) => row.plainText.includes("\u0000"))
          ? true
          : undefined;
      },
      8000,
      "sanitized client text to be stored",
    );
    const after = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [{ type: "paragraph", content: "later write works" }],
    });
    expect(after.status).toBe(200);
    const table = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(table.status).toBe(200);
    const body = JSON.stringify(table.json?.blocks);
    expect(body).toContain("later write works");
    expect(body).not.toContain("\u0000");
    expect(body).not.toContain("\ud800");
  }, 30_000);

  it("20. logs only the innermost cause message and code for a failed save", async () => {
    const server = await makeServer();
    const pageId = await createPage(server);
    const setup = await api(server, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [{ type: "paragraph", content: "SECRET-PAGE-TEXT" }],
    });
    expect(setup.status).toBe(200);
    const firstId = projectBlocks((await makeClient(server.port, pageId)).doc)[0]?.id ?? "";
    const database = server.database.db;
    const originalTransaction = database.transaction.bind(database);
    let failures = 1;
    let capturedOuter: Error | undefined;
    const warnSpy = vi.spyOn(server.app.log, "warn").mockImplementation(() => {});
    (database as unknown as { transaction: typeof database.transaction }).transaction = ((
      callback: Parameters<typeof database.transaction>[0],
      config?: Parameters<typeof database.transaction>[1],
    ) => {
      if (failures > 0) {
        failures -= 1;
        const cause = Object.assign(new Error("unsupported unicode value"), { code: "22P05" });
        const outer = Object.assign(
          new Error('Failed query: insert into blocks params: ["SECRET-PAGE-TEXT"]'),
          { query: "insert", params: ["SECRET-PAGE-TEXT"], cause },
        );
        capturedOuter = outer;
        return Promise.reject(outer);
      }
      return originalTransaction(callback, config);
    }) as typeof database.transaction;

    try {
      const result = await api(
        server,
        "PATCH",
        `/api/prototype/pages/${pageId}/blocks/${firstId}`,
        { content: "updated" },
      );
      expect(result.status).toBe(503);
      expect(capturedOuter).toBeDefined();
      const matching = warnSpy.mock.calls.filter(([entry]) => {
        if (typeof entry !== "object" || entry === null) return false;
        return (entry as Record<string, unknown>).pageId === pageId;
      });
      expect(matching.length).toBeGreaterThan(0);
      const logText = JSON.stringify(matching);
      expect(logText).toContain("unsupported unicode value");
      expect(logText).toContain("22P05");
      expect(logText).not.toContain("SECRET-PAGE-TEXT");
      expect(logText).not.toContain("Failed query");
    } finally {
      (database as unknown as { transaction: typeof database.transaction }).transaction =
        originalTransaction;
      warnSpy.mockRestore();
    }
  }, 30_000);

  it("21. recovers typing in a block moved meanwhile for both clients, HTTP and a restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "ooorganize-recovery-test-"));
    const webDir = join(root, "web");
    await mkdir(webDir, { recursive: true });
    await writeFile(join(webDir, "index.html"), INDEX_HTML);
    const dataDir = join(root, "data");
    const server = await makeServer({ root, webDir, dataDir, keepFiles: true });
    const { pageId, ids } = await setupRecoveryPage(server, ["Parent", "Moved", "Tail"]);
    const parentId = ids.get("Parent") ?? "";
    const movedId = ids.get("Moved") ?? "";
    const a = await makeClient(server.port, pageId);
    const b = await makeClient(server.port, pageId);
    await waitFor(
      () => (projectBlocks(b.doc).some((row) => row.id === movedId) ? true : undefined),
      5000,
      "setup to reach client B",
    );

    await goOffline(b);
    const captured = captureUpdates(b.doc, b.provider);
    typeInto(b.doc, movedId, " cat cat", "client-b");
    captured.stop();
    expect(captured.updates.length).toBeGreaterThan(0);

    moveIntoParent(a.doc, movedId, parentId, "client-a");
    await waitFor(
      () => (a.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "move to reach the server",
    );
    const b2 = await reconnectWithUpdates(server.port, pageId, b, captured.updates);

    const movedTextIsRecovered = (doc: Y.Doc): boolean => {
      const rows = projectBlocks(doc);
      const matches = rows.filter((row) => row.plainText.includes("cat cat"));
      const row = matches[0];
      return (
        matches.length === 1 &&
        row?.id === movedId &&
        row.plainText === "Moved cat cat" &&
        row.parentBlockId === parentId
      );
    };
    await waitFor(
      () => (movedTextIsRecovered(a.doc) && movedTextIsRecovered(b2.doc) ? true : undefined),
      15_000,
      "both clients to show the recovered text in the moved block",
    );
    const http = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(http.status).toBe(200);
    const httpMatches = flattenHttpBlocks(http.json?.blocks).filter((node) =>
      node.plainText.includes("cat cat"),
    );
    expect(httpMatches).toHaveLength(1);
    expect(httpMatches[0]?.id).toBe(movedId);
    expect(httpMatches[0]?.plainText).toBe("Moved cat cat");
    expect(httpMatches[0]?.parentBlockId).toBe(parentId);

    await closeClient(a);
    await closeClient(b2);
    await closeServer(server);

    const restarted = await makeServer({ root, webDir, dataDir, keepFiles: true });
    const c = await makeClient(restarted.port, pageId);
    await waitFor(
      () => (movedTextIsRecovered(c.doc) ? true : undefined),
      10_000,
      "recovered text to survive a server restart",
    );
    const afterRestart = await api(restarted, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(afterRestart.status).toBe(200);
    const restartedMatches = flattenHttpBlocks(afterRestart.json?.blocks).filter((node) =>
      node.plainText.includes("cat cat"),
    );
    expect(restartedMatches).toHaveLength(1);
    expect(restartedMatches[0]?.plainText).toBe("Moved cat cat");
    expect(restartedMatches[0]?.parentBlockId).toBe(parentId);

    await closeClient(c);
    await closeServer(restarted);
    await rm(root, { recursive: true, force: true });
  }, 60_000);

  it("22. recovers a block added inside a block that was moved meanwhile", async () => {
    const server = await makeServer();
    const { pageId, ids } = await setupRecoveryPage(server, ["Parent", "Moved", "Tail"]);
    const movedId = ids.get("Moved") ?? "";
    const a = await makeClient(server.port, pageId);
    const b = await makeClient(server.port, pageId);
    await waitFor(
      () => (projectBlocks(b.doc).some((row) => row.id === movedId) ? true : undefined),
      5000,
      "setup to reach client B",
    );

    await goOffline(b);
    const captured = captureUpdates(b.doc, b.provider);
    const inserted = insertBlocks(
      b.doc,
      [{ type: "paragraph", content: "child cat" }],
      { parentId: movedId },
      "client-b",
    );
    const childId = inserted[0]?.id ?? "";
    captured.stop();
    expect(childId).not.toBe("");

    moveTopLevelToEnd(a.doc, movedId, "client-a");
    await waitFor(
      () => (a.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "move to reach the server",
    );
    const b2 = await reconnectWithUpdates(server.port, pageId, b, captured.updates);

    const childIsRecovered = (doc: Y.Doc): boolean => {
      const rows = projectBlocks(doc);
      const children = rows.filter((row) => row.parentBlockId === movedId);
      return (
        children.length === 1 &&
        children[0]?.id === childId &&
        children[0]?.plainText === "child cat"
      );
    };
    await waitFor(
      () => (childIsRecovered(a.doc) && childIsRecovered(b2.doc) ? true : undefined),
      15_000,
      "both clients to show the recovered child block",
    );
    const http = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(http.status).toBe(200);
    const movedNode = flattenHttpBlocks(http.json?.blocks).find((node) => node.id === movedId);
    expect(movedNode?.children?.map((child) => child.id)).toEqual([childId]);
    expect(movedNode?.children?.[0]?.plainText).toBe("child cat");
  }, 40_000);

  it("23. recovers typing that reached the server before a stale move arrived", async () => {
    const server = await makeServer();
    const { pageId, ids } = await setupRecoveryPage(server, ["Parent", "Moved", "Tail"]);
    const parentId = ids.get("Parent") ?? "";
    const movedId = ids.get("Moved") ?? "";
    const a = await makeClient(server.port, pageId);
    const b = await makeClient(server.port, pageId);
    await waitFor(
      () => (projectBlocks(b.doc).some((row) => row.id === movedId) ? true : undefined),
      5000,
      "setup to reach client B",
    );

    await goOffline(b);
    const captured = captureUpdates(b.doc, b.provider);
    typeInto(a.doc, movedId, " cat cat", "client-a");
    await waitFor(
      () => (a.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "typing to reach the server",
    );
    moveIntoParent(b.doc, movedId, parentId, "client-b");
    captured.stop();

    const b2 = await reconnectWithUpdates(server.port, pageId, b, captured.updates);
    const movedTextIsRecovered = (doc: Y.Doc): boolean => {
      const rows = projectBlocks(doc);
      const matches = rows.filter((row) => row.plainText.includes("cat cat"));
      const row = matches[0];
      return (
        matches.length === 1 &&
        row?.id === movedId &&
        row.plainText === "Moved cat cat" &&
        row.parentBlockId === parentId
      );
    };
    await waitFor(
      () => (movedTextIsRecovered(a.doc) && movedTextIsRecovered(b2.doc) ? true : undefined),
      15_000,
      "both clients to show recovered typing after the move",
    );
    const http = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(http.status).toBe(200);
    const httpMatches = flattenHttpBlocks(http.json?.blocks).filter((node) =>
      node.plainText.includes("cat cat"),
    );
    expect(httpMatches).toHaveLength(1);
    expect(httpMatches[0]?.id).toBe(movedId);
    expect(httpMatches[0]?.parentBlockId).toBe(parentId);
  }, 40_000);

  it("24. keeps a block deleted by an HTTP mutate while an offline client types in it", async () => {
    const server = await makeServer();
    const { pageId, ids } = await setupRecoveryPage(server, ["Parent", "Moved", "Tail"]);
    const movedId = ids.get("Moved") ?? "";
    const b = await makeClient(server.port, pageId);
    await waitFor(
      () => (projectBlocks(b.doc).some((row) => row.id === movedId) ? true : undefined),
      5000,
      "setup to reach client B",
    );

    await goOffline(b);
    const captured = captureUpdates(b.doc, b.provider);
    typeInto(b.doc, movedId, " cat cat", "client-b");
    captured.stop();
    expect(captured.updates.length).toBeGreaterThan(0);

    const deleted = await api(server, "DELETE", `/api/prototype/pages/${pageId}/blocks/${movedId}`);
    expect(deleted.status).toBe(200);
    const b2 = await reconnectWithUpdates(server.port, pageId, b, captured.updates);
    await waitFor(
      () => {
        const rows = projectBlocks(b2.doc);
        return rows.some((row) => row.id === movedId || row.plainText.includes("cat cat"))
          ? undefined
          : true;
      },
      10_000,
      "deleted block to stay deleted on the reconnected client",
    );
    const http = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(http.status).toBe(200);
    const httpNodes = flattenHttpBlocks(http.json?.blocks);
    expect(httpNodes.some((node) => node.id === movedId)).toBe(false);
    expect(httpNodes.some((node) => node.plainText.includes("cat cat"))).toBe(false);
  }, 40_000);

  it("25. two providers moving the same block at once leave one copy with both texts", async () => {
    const server = await makeServer();
    const { pageId, ids } = await setupRecoveryPage(server, ["Parent", "Moved", "Other", "Tail"]);
    const parentId = ids.get("Parent") ?? "";
    const movedId = ids.get("Moved") ?? "";
    const otherId = ids.get("Other") ?? "";
    const a = await makeClient(server.port, pageId);
    const b = await makeClient(server.port, pageId);
    await waitFor(
      () => (projectBlocks(b.doc).some((row) => row.id === movedId) ? true : undefined),
      5000,
      "setup to reach client B",
    );

    await goOffline(b);
    const captured = captureUpdates(b.doc, b.provider);
    moveIntoParent(b.doc, movedId, otherId, "client-b");
    typeInto(b.doc, movedId, " cat cat", "client-b");
    captured.stop();
    expect(captured.updates.length).toBeGreaterThan(0);

    moveIntoParent(a.doc, movedId, parentId, "client-a");
    typeInto(a.doc, movedId, "aa", "client-a");
    await waitFor(
      () => (a.provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "move and typing to reach the server",
    );
    const b2 = await reconnectWithUpdates(server.port, pageId, b, captured.updates);

    const sorted = (value: string): string => [...value].sort().join("");
    const expected = sorted("Moved cat cataa");
    const movedBlockIsMerged = (doc: Y.Doc): boolean => {
      const rows = projectBlocks(doc);
      const matches = rows.filter((row) => row.id === movedId);
      const row = matches[0];
      return (
        matches.length === 1 && row?.parentBlockId === otherId && sorted(row.plainText) === expected
      );
    };
    await waitFor(
      () => (movedBlockIsMerged(a.doc) && movedBlockIsMerged(b2.doc) ? true : undefined),
      15_000,
      "both clients to show one moved block at the later place with both texts",
    );
    const http = await api(server, "GET", `/api/prototype/pages/${pageId}/blocks`);
    expect(http.status).toBe(200);
    const movedNodes = flattenHttpBlocks(http.json?.blocks).filter((node) => node.id === movedId);
    expect(movedNodes).toHaveLength(1);
    expect(movedNodes[0]?.parentBlockId).toBe(otherId);
    expect(sorted(movedNodes[0]?.plainText ?? "")).toBe(expected);
  }, 60_000);
});
