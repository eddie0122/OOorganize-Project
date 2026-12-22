import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { HocuspocusProvider, WebSocketStatus } from "@hocuspocus/provider";
import { createDatabase, type DatabaseHandle } from "@ooorganize/db";
import { blocks, documents, pages } from "@ooorganize/db/schema";
import { insertBlocks, projectBlocks, updateBlock } from "@ooorganize/editor";
import type { PageDocuments, ServerConfig } from "@ooorganize/server";
import { buildApp } from "@ooorganize/server";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

const INDEX_HTML = "<!doctype html><html><body>PRODUCTION_COLLAB_TEST</body></html>";
const OWNER_EMAIL = "prod-owner@example.com";
const OWNER_PASSWORD = "prod-owner-password-123";
const MEMBER_EMAIL = "prod-member@example.com";
const MEMBER_PASSWORD = "prod-member-password-123";
const WORKSPACE_NAME = "Production Collab Workspace";
const RENAMED_TITLE = "Live notes renamed";
const RENAMED_TITLE_RICH = [
  { type: "text" as const, text: { content: RENAMED_TITLE, link: null } },
];
const TEST_TIMEOUT_MS = 60_000;

interface ProductionServer {
  readonly app: FastifyInstance;
  readonly config: ServerConfig;
  readonly database: DatabaseHandle;
  readonly pageDocuments: PageDocuments;
  readonly port: number;
  readonly baseURL: string;
  readonly root: string;
  readonly dataDir: string;
  readonly webDir: string;
  close(): Promise<void>;
}

interface ApiResult {
  readonly status: number;
  readonly text: string;
  readonly json: unknown;
  readonly headers: Headers;
}

interface Client {
  readonly provider: HocuspocusProvider;
  readonly doc: Y.Doc;
  close(): void;
}

interface AttemptResult {
  readonly outcome: "synced" | "refused" | "timeout";
  readonly reason?: string;
}

interface NormalizedRow {
  readonly id: string;
  readonly parentBlockId: string | null;
  readonly position: number;
  readonly type: string;
  readonly data: unknown;
  readonly plainText: string;
  readonly hasChildren: boolean;
}

const servers: ProductionServer[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0).reverse()) {
    client.close();
  }
  for (const server of servers.splice(0).reverse()) {
    await server.close();
  }
});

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

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function startProductionServer(
  options: {
    readonly root?: string;
    readonly dataDir?: string;
    readonly webDir?: string;
    readonly keepFiles?: boolean;
  } = {},
): Promise<ProductionServer> {
  const root = options.root ?? (await mkdtemp(join(tmpdir(), "ooorganize-production-collab-")));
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
    prototype: false,
  });
  const app = await buildApp({ config, database, version: "test" });
  const pageDocuments = (app as FastifyInstance & { pageDocuments: PageDocuments }).pageDocuments;
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    await app.close();
    await database.close();
    throw new Error("Expected a TCP address");
  }
  let closed = false;
  const server: ProductionServer = {
    app,
    config,
    database,
    pageDocuments,
    port: address.port,
    baseURL: `http://127.0.0.1:${address.port}`,
    root,
    dataDir,
    webDir,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await app.close();
      } finally {
        try {
          await database.close();
        } finally {
          if (!options.keepFiles && options.root === undefined) {
            await rm(root, { recursive: true, force: true });
          }
        }
      }
    },
  };
  servers.push(server);
  return server;
}

async function closeServer(server: ProductionServer): Promise<void> {
  const index = servers.indexOf(server);
  if (index >= 0) {
    servers.splice(index, 1);
  }
  await server.close();
}

function closeClient(client: Client): void {
  const index = clients.indexOf(client);
  if (index >= 0) {
    clients.splice(index, 1);
  }
  client.close();
}

async function api(
  server: ProductionServer,
  method: string,
  path: string,
  options: { readonly token?: string; readonly body?: unknown } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (options.token !== undefined) {
    headers.cookie = `oo_session=${options.token}`;
  }
  const response = await fetch(`${server.baseURL}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json, headers: response.headers };
}

function sessionTokenFromSetCookie(headers: Headers): string {
  const header = headers.get("set-cookie");
  expect(header).toBeTruthy();
  const match = header?.match(/(?:^|;\s*)oo_session=([^;]*)/)?.[1];
  if (match === undefined || match.length === 0) {
    throw new Error("Expected a session cookie");
  }
  return match;
}

async function setupOwner(server: ProductionServer): Promise<string> {
  const response = await api(server, "POST", "/api/auth/setup", {
    body: {
      email: OWNER_EMAIL,
      name: "Owner",
      password: OWNER_PASSWORD,
      workspaceName: WORKSPACE_NAME,
    },
  });
  expect(response.status).toBe(201);
  return sessionTokenFromSetCookie(response.headers);
}

async function signIn(server: ProductionServer, email: string, password: string): Promise<string> {
  const response = await api(server, "POST", "/api/auth/sign-in", {
    body: { email, password },
  });
  expect(response.status).toBe(200);
  return sessionTokenFromSetCookie(response.headers);
}

async function createMember(server: ProductionServer, ownerToken: string): Promise<string> {
  const response = await api(server, "POST", "/api/auth/accounts", {
    token: ownerToken,
    body: { email: MEMBER_EMAIL, name: "Member", password: MEMBER_PASSWORD },
  });
  expect(response.status).toBe(201);
  return signIn(server, MEMBER_EMAIL, MEMBER_PASSWORD);
}

async function createPage(server: ProductionServer, token: string, title: string): Promise<string> {
  const response = await api(server, "POST", "/api/pages", {
    token,
    body: { title },
  });
  expect(response.status).toBe(201);
  const page = (response.json as { page?: { id?: unknown } } | undefined)?.page;
  const id = page?.id;
  if (typeof id !== "string") {
    throw new Error("Expected a page id");
  }
  return id;
}

async function connectClient(
  server: ProductionServer,
  pageId: string,
  token: string,
): Promise<Client> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: pageId,
    document: doc,
    token,
  });
  let closed = false;
  const client: Client = {
    provider,
    doc,
    close() {
      if (closed) return;
      closed = true;
      try {
        provider.destroy();
      } finally {
        doc.destroy();
      }
    },
  };
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          provider.off("synced", onSynced);
          provider.off("authenticationFailed", onFailed);
        };
        const onSynced = ({ state }: { state: boolean }): void => {
          if (!state) return;
          cleanup();
          resolve();
        };
        const onFailed = ({ reason }: { reason: string }): void => {
          cleanup();
          reject(new Error(`Authentication failed: ${reason}`));
        };
        timer = setTimeout(() => {
          cleanup();
          reject(new Error("Timed out waiting for sync"));
        }, 8000);
        provider.on("synced", onSynced);
        provider.on("authenticationFailed", onFailed);
        if (provider.isSynced) {
          cleanup();
          resolve();
        }
      }),
      9000,
      "client sync",
    );
  } catch (error) {
    client.close();
    throw error;
  }
  clients.push(client);
  return client;
}

async function attemptConnection(
  server: ProductionServer,
  pageId: string,
  token?: string,
  timeoutMs = 8000,
): Promise<AttemptResult> {
  const doc = new Y.Doc();
  const configuration = {
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: pageId,
    document: doc,
    ...(token === undefined ? {} : { token }),
  };
  const provider = new HocuspocusProvider(
    configuration as ConstructorParameters<typeof HocuspocusProvider>[0],
  );
  try {
    return await new Promise<AttemptResult>((resolve) => {
      const timer = setTimeout(() => resolve({ outcome: "timeout" }), timeoutMs);
      provider.on("synced", ({ state }: { state: boolean }) => {
        if (!state) return;
        clearTimeout(timer);
        resolve({ outcome: "synced" });
      });
      provider.on("authenticationFailed", ({ reason }: { reason: string }) => {
        clearTimeout(timer);
        resolve({ outcome: "refused", reason });
      });
      provider.on("status", ({ status }: { status: WebSocketStatus }) => {
        if (status === WebSocketStatus.Disconnected) {
          clearTimeout(timer);
          resolve({ outcome: "refused" });
        }
      });
    });
  } finally {
    provider.destroy();
    doc.destroy();
  }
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

function normalizeProjected(rows: ReturnType<typeof projectBlocks>): NormalizedRow[] {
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

async function tableProjection(server: ProductionServer, pageId: string): Promise<NormalizedRow[]> {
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

async function loadServerDoc(server: ProductionServer, pageId: string): Promise<Y.Doc> {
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

async function documentStateHex(server: ProductionServer, pageId: string): Promise<string> {
  const rows = await server.database.db
    .select({ state: documents.state })
    .from(documents)
    .where(eq(documents.pageId, pageId));
  return Buffer.from(rows[0]?.state ?? new Uint8Array()).toString("hex");
}

async function waitForClientsConverge(
  docs: Y.Doc[],
  texts: string[],
  timeoutMs = 20_000,
): Promise<void> {
  await waitFor(
    () => {
      const projected = docs.map((doc) => normalizeProjected(projectBlocks(doc)));
      const keys = projected.map((rows) => JSON.stringify(canonical(rows)));
      const first = projected[0];
      if (first === undefined) return undefined;
      if (!keys.every((key) => key === keys[0])) return undefined;
      if (!texts.every((text) => first.some((row) => row.plainText === text))) return undefined;
      return true;
    },
    timeoutMs,
    "clients to converge",
  );
}

async function waitForProjectionSync(
  server: ProductionServer,
  pageId: string,
  docs: Y.Doc[],
  texts: string[],
  timeoutMs = 20_000,
): Promise<void> {
  await waitFor(
    async () => {
      const table = await tableProjection(server, pageId);
      const tableKey = JSON.stringify(canonical(table));
      const clientKeys = docs.map((doc) =>
        JSON.stringify(canonical(normalizeProjected(projectBlocks(doc)))),
      );
      if (!clientKeys.every((key) => key === tableKey)) return undefined;
      const serverDoc = await loadServerDoc(server, pageId);
      try {
        const persistedKey = JSON.stringify(
          canonical(normalizeProjected(projectBlocks(serverDoc))),
        );
        if (persistedKey !== tableKey) return undefined;
      } finally {
        serverDoc.destroy();
      }
      if (!texts.every((text) => table.some((row) => row.plainText === text))) return undefined;
      return true;
    },
    timeoutMs,
    "blocks table and persisted document to match clients",
  );
}

function spyServerLogs(server: ProductionServer, captured: string[]): () => void {
  const warnSpy = vi.spyOn(server.app.log, "warn").mockImplementation((...args) => {
    captured.push(inspect(args, { depth: 6 }));
  });
  const errorSpy = vi.spyOn(server.app.log, "error").mockImplementation((...args) => {
    captured.push(inspect(args, { depth: 6 }));
  });
  return () => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  };
}

describe("production authenticated collaboration and restart persistence", () => {
  it(
    "two authenticated clients co-edit a page and projection, metadata and permission checks survive a restart",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ooorganize-production-restart-"));
      const webDir = join(root, "web");
      await mkdir(webDir, { recursive: true });
      await writeFile(join(webDir, "index.html"), INDEX_HTML);
      const dataDir = join(root, "data");
      const captured: string[] = [];
      const restores: Array<() => void> = [];
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        captured.push(inspect(args, { depth: 6 }));
      });
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
        captured.push(inspect(args, { depth: 6 }));
      });
      let ownerToken = "";
      let memberToken = "";
      let revokedToken = "";
      let ownerClient: Client | undefined;
      let memberClient: Client | undefined;
      try {
        try {
          let server = await startProductionServer({
            root,
            webDir,
            dataDir,
            keepFiles: true,
          });
          restores.push(spyServerLogs(server, captured));

          // 1. Accounts, page creation and prototype routes disabled.
          ownerToken = await setupOwner(server);
          memberToken = await createMember(server, ownerToken);
          const pageId = await createPage(server, ownerToken, "Live notes");
          expect((await api(server, "GET", "/api/prototype/pages")).status).toBe(404);
          expect((await api(server, "POST", "/api/prototype/pages")).status).toBe(404);

          // 2. Both authenticated clients sync the same initial paragraph.
          ownerClient = await connectClient(server, pageId, ownerToken);
          memberClient = await connectClient(server, pageId, memberToken);
          const ownerInitial = projectBlocks(ownerClient.doc);
          const memberInitial = projectBlocks(memberClient.doc);
          expect(ownerInitial).toHaveLength(1);
          expect(memberInitial).toHaveLength(1);
          expect(ownerInitial[0]?.type).toBe("paragraph");
          expect(ownerInitial[0]?.plainText).toBe("");
          expect(memberInitial[0]?.id).toBe(ownerInitial[0]?.id);
          expect(memberInitial[0]?.plainText).toBe("");
          await waitForProjectionSync(
            server,
            pageId,
            [ownerClient.doc, memberClient.doc],
            [],
            10_000,
          );

          // 3. Concurrent live edits from both authenticated clients.
          const firstBlock = ownerInitial[0];
          if (firstBlock === undefined) {
            throw new Error("Expected an initial block");
          }
          updateBlock(ownerClient.doc, firstBlock.id, { content: "Owner line" }, "owner");
          insertBlocks(
            ownerClient.doc,
            [{ type: "paragraph", content: "Owner block" }],
            {},
            "owner",
          );
          insertBlocks(
            memberClient.doc,
            [{ type: "paragraph", content: "Member block" }],
            {},
            "member",
          );
          const editedTexts = ["Owner line", "Owner block", "Member block"];
          await waitForClientsConverge([ownerClient.doc, memberClient.doc], editedTexts, 20_000);
          await waitForProjectionSync(
            server,
            pageId,
            [ownerClient.doc, memberClient.doc],
            editedTexts,
            20_000,
          );
          const afterEdits = await tableProjection(server, pageId);
          expect(afterEdits).toHaveLength(3);
          for (const row of afterEdits) {
            expect(row.id).toMatch(/^[0-9a-f-]+$/);
            expect(row.type).toBe("paragraph");
            expect(row.parentBlockId).toBeNull();
            expect(row.position).toBeGreaterThanOrEqual(0);
            expect(typeof row.hasChildren).toBe("boolean");
            expect(row.data).toEqual(
              expect.objectContaining({ props: expect.any(Object), content: expect.anything() }),
            );
          }

          // 4. Metadata title update through the authenticated API.
          const blocksBeforeMetadata = await tableProjection(server, pageId);
          const [pageBeforeMetadata] = await server.database.db
            .select()
            .from(pages)
            .where(eq(pages.id, pageId));
          if (pageBeforeMetadata === undefined) {
            throw new Error("Expected a page row");
          }
          const patch = await api(server, "PATCH", `/api/pages/${pageId}`, {
            token: memberToken,
            body: { title: RENAMED_TITLE },
          });
          expect(patch.status).toBe(200);
          const patchedPage = (patch.json as { page?: { title?: unknown; lastEditedAt?: unknown } })
            ?.page;
          if (patchedPage === undefined) {
            throw new Error("Expected a patched page response");
          }
          expect(patchedPage.title).toEqual(RENAMED_TITLE_RICH);
          const [pageAfterMetadata] = await server.database.db
            .select()
            .from(pages)
            .where(eq(pages.id, pageId));
          if (pageAfterMetadata === undefined) {
            throw new Error("Expected the updated page row");
          }
          expect(pageAfterMetadata.title).toEqual(RENAMED_TITLE_RICH);
          expect(pageAfterMetadata.lastEditedAt.getTime()).toBeGreaterThanOrEqual(
            pageBeforeMetadata.lastEditedAt.getTime(),
          );
          expect(new Date(pageAfterMetadata.lastEditedAt).toISOString()).toBe(
            String(patchedPage.lastEditedAt),
          );
          const me = await api(server, "GET", "/api/auth/me", { token: memberToken });
          expect(me.status).toBe(200);
          const memberId = (me.json as { user?: { id?: unknown } } | undefined)?.user?.id;
          if (typeof memberId !== "string") {
            throw new Error("Expected the member user id");
          }
          expect(pageAfterMetadata.lastEditedBy).toBe(memberId);
          const readAfterMetadata = await api(server, "GET", `/api/pages/${pageId}`, {
            token: memberToken,
          });
          expect(readAfterMetadata.status).toBe(200);
          const readPage = (
            readAfterMetadata.json as {
              page?: { title?: unknown; lastEditedAt?: unknown };
            }
          )?.page;
          expect(readPage?.title).toEqual(RENAMED_TITLE_RICH);
          expect(readPage?.lastEditedAt).toBe(patchedPage.lastEditedAt);
          expect(await tableProjection(server, pageId)).toEqual(blocksBeforeMetadata);

          // 5. A second session is revoked before the restart; active sessions stay valid.
          revokedToken = await signIn(server, OWNER_EMAIL, OWNER_PASSWORD);
          const signOut = await api(server, "POST", "/api/auth/sign-out", {
            token: revokedToken,
          });
          expect(signOut.status).toBe(200);
          expect((await api(server, "GET", "/api/auth/me", { token: revokedToken })).status).toBe(
            401,
          );
          expect(
            (await api(server, "GET", "/api/pages/tree", { token: revokedToken })).status,
          ).toBe(401);

          // 6. Capture the expected projections, then close clients and the first server.
          const expectedBlocks = await tableProjection(server, pageId);
          const persistedBefore = await loadServerDoc(server, pageId);
          let expectedPersisted: NormalizedRow[];
          try {
            expectedPersisted = normalizeProjected(projectBlocks(persistedBefore));
          } finally {
            persistedBefore.destroy();
          }
          expect(expectedPersisted).toEqual(expectedBlocks);

          closeClient(ownerClient);
          ownerClient = undefined;
          closeClient(memberClient);
          memberClient = undefined;
          await closeServer(server);

          // 7. Restart on the same data directory with prototype mode still disabled.
          server = await startProductionServer({
            root,
            webDir,
            dataDir,
            keepFiles: true,
          });
          restores.push(spyServerLogs(server, captured));

          // 8. Verify metadata, content, sessions and permissions survived the restart.
          const anonymousTree = await api(server, "GET", "/api/pages/tree");
          expect(anonymousTree.status).toBe(401);
          expect((anonymousTree.json as { code?: unknown } | undefined)?.code).toBe("unauthorized");
          for (const token of [ownerToken, memberToken]) {
            const read = await api(server, "GET", `/api/pages/${pageId}`, { token });
            expect(read.status).toBe(200);
            expect((read.json as { page?: { title?: unknown } } | undefined)?.page?.title).toEqual(
              RENAMED_TITLE_RICH,
            );
            const tree = await api(server, "GET", "/api/pages/tree", { token });
            expect(tree.status).toBe(200);
            const treePages =
              (tree.json as { pages?: Array<{ id?: unknown; title?: unknown }> } | undefined)
                ?.pages ?? [];
            const found = treePages.find((entry) => entry.id === pageId);
            expect(found).toBeDefined();
            expect(found?.title).toEqual(RENAMED_TITLE_RICH);
          }
          expect((await api(server, "GET", "/api/auth/me", { token: revokedToken })).status).toBe(
            401,
          );
          expect(
            (await api(server, "GET", "/api/pages/tree", { token: revokedToken })).status,
          ).toBe(401);
          const revokedCollab = await attemptConnection(server, pageId, revokedToken);
          expect(revokedCollab.outcome).toBe("refused");
          expect(revokedCollab.reason ?? "").not.toContain(revokedToken);
          expect(await tableProjection(server, pageId)).toEqual(expectedBlocks);
          const persistedAfterRestart = await loadServerDoc(server, pageId);
          try {
            expect(normalizeProjected(projectBlocks(persistedAfterRestart))).toEqual(
              expectedPersisted,
            );
          } finally {
            persistedAfterRestart.destroy();
          }
          expect((await api(server, "GET", "/api/prototype/pages")).status).toBe(404);
          expect((await api(server, "POST", "/api/prototype/pages")).status).toBe(404);

          // 9. Reconnect both sessions and confirm live editing keeps working after restart.
          const reconnectedOwner = await connectClient(server, pageId, ownerToken);
          ownerClient = reconnectedOwner;
          const reconnectedMember = await connectClient(server, pageId, memberToken);
          memberClient = reconnectedMember;
          await waitFor(
            () => {
              const ownerProjected = normalizeProjected(projectBlocks(reconnectedOwner.doc));
              const memberProjected = normalizeProjected(projectBlocks(reconnectedMember.doc));
              const expectedKey = JSON.stringify(canonical(expectedBlocks));
              return JSON.stringify(canonical(ownerProjected)) === expectedKey &&
                JSON.stringify(canonical(memberProjected)) === expectedKey
                ? true
                : undefined;
            },
            15_000,
            "reconnected clients to receive persisted content",
          );
          await waitForProjectionSync(
            server,
            pageId,
            [reconnectedOwner.doc, reconnectedMember.doc],
            editedTexts,
            15_000,
          );
          insertBlocks(
            reconnectedMember.doc,
            [{ type: "paragraph", content: "After restart" }],
            {},
            "member-restart",
          );
          const afterRestartTexts = [...editedTexts, "After restart"];
          await waitForClientsConverge(
            [reconnectedOwner.doc, reconnectedMember.doc],
            afterRestartTexts,
            20_000,
          );
          await waitForProjectionSync(
            server,
            pageId,
            [reconnectedOwner.doc, reconnectedMember.doc],
            afterRestartTexts,
            20_000,
          );

          // 10. Post-restart permission checks: anonymous, revoked and trashed pages.
          const anonymousCollab = await attemptConnection(server, pageId);
          expect(anonymousCollab.outcome).toBe("refused");
          const revokedAgain = await attemptConnection(server, pageId, revokedToken);
          expect(revokedAgain.outcome).toBe("refused");
          expect(revokedAgain.reason ?? "").not.toContain(revokedToken);
          expect(reconnectedOwner.provider.isSynced).toBe(true);
          expect(reconnectedMember.provider.isSynced).toBe(true);

          const deniedMemberCreate = await api(server, "POST", "/api/auth/accounts", {
            token: memberToken,
            body: {
              email: "post-restart-member@example.com",
              name: "Post Restart",
              password: "post-restart-password-123",
            },
          });
          expect(deniedMemberCreate.status).toBe(403);
          expect((deniedMemberCreate.json as { code?: unknown } | undefined)?.code).toBe(
            "restricted_resource",
          );

          const trashedPageId = await createPage(server, ownerToken, "Trashed later");
          const trashedBlocksBefore = await tableProjection(server, trashedPageId);
          const trashedStateBefore = await documentStateHex(server, trashedPageId);
          await server.database.db
            .update(pages)
            .set({ inTrash: true, trashedAt: new Date() })
            .where(eq(pages.id, trashedPageId));
          const trashedAttempt = await attemptConnection(server, trashedPageId, ownerToken);
          expect(trashedAttempt.outcome).toBe("refused");
          expect(trashedAttempt.reason ?? "").not.toContain(ownerToken);
          expect(await tableProjection(server, trashedPageId)).toEqual(trashedBlocksBefore);
          expect(await documentStateHex(server, trashedPageId)).toBe(trashedStateBefore);
        } finally {
          if (ownerClient !== undefined) {
            closeClient(ownerClient);
            ownerClient = undefined;
          }
          if (memberClient !== undefined) {
            closeClient(memberClient);
            memberClient = undefined;
          }
          for (const client of clients.splice(0).reverse()) {
            client.close();
          }
          for (const server of servers.splice(0).reverse()) {
            await withTimeout(server.close(), 8000, "server close");
          }
          for (const restore of restores.splice(0).reverse()) {
            restore();
          }
          await rm(root, { recursive: true, force: true });
        }

        expect(await pathExists(root)).toBe(false);
        const logs = captured.join("\n");
        expect(logs).not.toContain(ownerToken);
        expect(logs).not.toContain(memberToken);
        expect(logs).not.toContain(revokedToken);
        expect(logs).not.toContain(OWNER_PASSWORD);
        expect(logs).not.toContain(MEMBER_PASSWORD);
        expect(logs).not.toContain("oo_session=");
        expect(logs).not.toContain("scrypt$");
      } finally {
        consoleErrorSpy.mockRestore();
        consoleWarnSpy.mockRestore();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
