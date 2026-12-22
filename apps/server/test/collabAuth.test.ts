import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { inspect } from "node:util";
import { HocuspocusProvider, WebSocketStatus } from "@hocuspocus/provider";
import { createSessionToken, hashSessionToken } from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import {
  blocks,
  documents,
  pages,
  sessions,
  users,
  workspaceMemberships,
  workspaces,
} from "@ooorganize/db/schema";
import { insertBlocks, projectBlocks, updateBlock } from "@ooorganize/editor";
import type { PageDocuments, ServerConfig } from "@ooorganize/server";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createAppFixture } from "./helpers.js";

const OWNER_EMAIL = "collab-owner@example.com";
const OWNER_PASSWORD = "correct-horse-battery-staple";
const MEMBER_EMAIL = "collab-member@example.com";
const MEMBER_PASSWORD = "member-secret-password";
const TEST_TIMEOUT_MS = 30_000;

interface TestServer {
  readonly app: FastifyInstance;
  readonly config: ServerConfig;
  readonly database: Database;
  readonly pageDocuments: PageDocuments;
  readonly port: number;
  readonly baseURL: string;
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

interface ConnectionOptions {
  readonly token?: string;
  readonly cookie?: string;
  readonly name?: string;
}

const servers: TestServer[] = [];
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

async function startServer(options: { readonly prototype?: boolean } = {}): Promise<TestServer> {
  const fixture = await createAppFixture({ prototype: options.prototype ?? false });
  await fixture.database.migrate();
  const app = fixture.app;
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    await fixture.cleanup();
    throw new Error("Expected a TCP address");
  }
  const pageDocuments = (app as FastifyInstance & { pageDocuments: PageDocuments }).pageDocuments;
  let closed = false;
  const server: TestServer = {
    app,
    config: fixture.config,
    database: fixture.database.db,
    pageDocuments,
    port: address.port,
    baseURL: `http://127.0.0.1:${address.port}`,
    async close() {
      if (closed) return;
      closed = true;
      await fixture.cleanup();
    },
  };
  servers.push(server);
  return server;
}

async function closeServer(server: TestServer): Promise<void> {
  const index = servers.indexOf(server);
  if (index >= 0) {
    servers.splice(index, 1);
  }
  await server.close();
}

async function api(
  server: TestServer,
  method: string,
  path: string,
  options: { readonly cookie?: string; readonly body?: unknown } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (options.cookie !== undefined) {
    headers.cookie = `oo_session=${options.cookie}`;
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
  expect(match).toBeTruthy();
  return match as string;
}

async function setupOwner(server: TestServer): Promise<string> {
  const response = await api(server, "POST", "/api/auth/setup", {
    body: {
      email: OWNER_EMAIL,
      name: "Owner",
      password: OWNER_PASSWORD,
      workspaceName: "Collab Workspace",
    },
  });
  expect(response.status).toBe(201);
  return sessionTokenFromSetCookie(response.headers);
}

async function signIn(server: TestServer, email: string, password: string): Promise<string> {
  const response = await api(server, "POST", "/api/auth/sign-in", {
    body: { email, password },
  });
  expect(response.status).toBe(200);
  return sessionTokenFromSetCookie(response.headers);
}

async function createMember(server: TestServer, ownerToken: string): Promise<string> {
  const response = await api(server, "POST", "/api/auth/accounts", {
    cookie: ownerToken,
    body: { email: MEMBER_EMAIL, name: "Member", password: MEMBER_PASSWORD },
  });
  expect(response.status).toBe(201);
  return signIn(server, MEMBER_EMAIL, MEMBER_PASSWORD);
}

async function createPageFor(server: TestServer, token: string, title = "Page"): Promise<string> {
  const response = await api(server, "POST", "/api/pages", {
    cookie: token,
    body: { title },
  });
  expect(response.status).toBe(201);
  const page = (response.json as { page?: { id?: unknown } } | undefined)?.page;
  const id = page?.id;
  expect(typeof id).toBe("string");
  return id as string;
}

async function createSecondWorkspaceSession(
  server: TestServer,
  options: { readonly email: string; readonly withMembership: boolean },
): Promise<string> {
  const [workspace] = await server.database
    .insert(workspaces)
    .values({ name: "Other workspace" })
    .returning({ id: workspaces.id });
  if (workspace === undefined) {
    throw new Error("Expected workspace row");
  }
  const [user] = await server.database
    .insert(users)
    .values({ email: options.email, name: "Other user" })
    .returning({ id: users.id });
  if (user === undefined) {
    throw new Error("Expected user row");
  }
  if (options.withMembership) {
    await server.database.insert(workspaceMemberships).values({
      workspaceId: workspace.id,
      userId: user.id,
      role: "member",
    });
  }
  const token = createSessionToken();
  const now = new Date();
  await server.database.insert(sessions).values({
    userId: user.id,
    tokenHash: hashSessionToken(token),
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    createdAt: now,
    lastUsedAt: now,
  });
  return token;
}

async function firstBlockId(server: TestServer, pageId: string): Promise<string> {
  const rows = await server.database.select().from(blocks).where(eq(blocks.pageId, pageId));
  const row = rows[0];
  if (row === undefined) {
    throw new Error("Expected an initial block");
  }
  return row.id;
}

interface BlockSnapshotRow {
  id: string;
  parentBlockId: string | null;
  position: number;
  type: string;
  data: unknown;
  plainText: string;
  hasChildren: boolean;
}

async function snapshotPage(
  server: TestServer,
  pageId: string,
): Promise<{ state: Uint8Array; blockRows: BlockSnapshotRow[] }> {
  const [document] = await server.database
    .select({ state: documents.state })
    .from(documents)
    .where(eq(documents.pageId, pageId));
  const rows = await server.database.select().from(blocks).where(eq(blocks.pageId, pageId));
  return {
    state: document?.state ?? new Uint8Array(),
    blockRows: rows
      .map((row) => ({
        id: row.id,
        parentBlockId: row.parentBlockId,
        position: row.position,
        type: row.type,
        data: row.data,
        plainText: row.plainText,
        hasChildren: row.hasChildren,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function samePageSnapshot(
  before: { state: Uint8Array; blockRows: BlockSnapshotRow[] },
  after: { state: Uint8Array; blockRows: BlockSnapshotRow[] },
): boolean {
  return (
    Buffer.from(before.state).equals(Buffer.from(after.state)) &&
    JSON.stringify(before.blockRows) === JSON.stringify(after.blockRows)
  );
}

class CookieWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = 0;
  binaryType = "arraybuffer";
  identifier = 0;

  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  private socket: Socket | undefined;
  private buffer = Buffer.alloc(0);
  private closedEmitted = false;

  constructor(url: string, cookie: string) {
    const parsed = new URL(url);
    const key = randomBytes(16).toString("base64");
    const host = `${parsed.hostname}:${parsed.port}`;
    const request = httpRequest({
      host: parsed.hostname,
      port: Number(parsed.port),
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        Host: host,
        Cookie: cookie,
      },
    });
    request.on("upgrade", (_response, socket, head) => {
      const connection = socket as Socket;
      this.socket = connection;
      connection.setNoDelay(true);
      connection.on("data", (chunk: Buffer) => this.onData(chunk));
      connection.on("close", () => this.emitClose(1006));
      connection.on("error", (error) => this.emit("error", error));
      if (head.length > 0) {
        this.onData(head);
      }
      if (this.readyState === 0) {
        this.readyState = 1;
        this.emit("open", {});
      }
    });
    request.on("response", (response) => {
      response.resume();
      this.fail(new Error(`Unexpected upgrade response: ${response.statusCode ?? 0}`));
    });
    request.on("error", (error) => this.fail(error));
    request.end();
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: Uint8Array | ArrayBuffer | string): void {
    if (this.readyState !== 1 || this.socket === undefined) {
      return;
    }
    const payload =
      typeof data === "string"
        ? Buffer.from(data)
        : data instanceof ArrayBuffer
          ? Buffer.from(new Uint8Array(data))
          : Buffer.from(data);
    this.writeFrame(0x2, payload);
  }

  close(): void {
    if (this.readyState >= 2) {
      return;
    }
    this.readyState = 2;
    if (this.socket !== undefined) {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(1000, 0);
      this.writeFrame(0x8, payload);
      this.socket.end();
    }
    this.emitClose(1000);
  }

  private fail(error: unknown): void {
    this.emit("error", error);
    this.emitClose(1006);
  }

  private emit(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (set === undefined) return;
    for (const listener of [...set]) {
      listener(event);
    }
  }

  private emitClose(code: number): void {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.readyState = 3;
    this.emit("close", { code, reason: "" });
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    if (this.socket === undefined) return;
    const mask = randomBytes(4);
    let header: Buffer;
    if (payload.length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | payload.length;
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(payload.length);
    for (let index = 0; index < payload.length; index += 1) {
      const source = payload[index] ?? 0;
      masked[index] = source ^ (mask[index % 4] ?? 0);
    }
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0] ?? 0;
      const second = this.buffer[1] ?? 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask: Buffer | undefined;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      const rawPayload = this.buffer.subarray(offset, offset + length);
      const payload = Buffer.from(rawPayload);
      if (mask !== undefined) {
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
        }
      }
      this.buffer = this.buffer.subarray(offset + length);
      this.handleFrame(opcode, payload);
    }
  }

  private handleFrame(opcode: number, payload: Buffer): void {
    if (opcode === 0x2 || opcode === 0x1) {
      const copy = new Uint8Array(payload);
      const arrayBuffer = copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
      this.emit("message", { data: arrayBuffer });
      return;
    }
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.socket?.end();
      this.emitClose(code);
      return;
    }
    if (opcode === 0x9) {
      this.writeFrame(0xa, payload);
    }
  }
}

function cookieWebSocketClass(cookie: string): typeof CookieWebSocket {
  return class extends CookieWebSocket {
    constructor(url: string) {
      super(url, cookie);
    }
  };
}

function makeProvider(
  server: TestServer,
  pageId: string,
  options: ConnectionOptions,
): {
  provider: HocuspocusProvider;
  doc: Y.Doc;
} {
  const doc = new Y.Doc();
  const configuration: Record<string, unknown> = {
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: options.name ?? pageId,
    document: doc,
  };
  if (options.token !== undefined) {
    configuration.token = options.token;
  }
  if (options.cookie !== undefined) {
    configuration.WebSocketPolyfill = cookieWebSocketClass(`oo_session=${options.cookie}`);
  }
  const provider = new HocuspocusProvider(
    configuration as ConstructorParameters<typeof HocuspocusProvider>[0],
  );
  return { provider, doc };
}

async function connectClient(
  server: TestServer,
  pageId: string,
  options: ConnectionOptions = {},
): Promise<Client> {
  const { provider, doc } = makeProvider(server, pageId, options);
  const client: Client = {
    provider,
    doc,
    close() {
      try {
        provider.destroy();
      } finally {
        doc.destroy();
      }
    },
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for sync")), 8000);
      const onSynced = ({ state }: { state: boolean }): void => {
        if (!state) return;
        clearTimeout(timer);
        provider.off("synced", onSynced);
        provider.off("authenticationFailed", onFailed);
        resolve();
      };
      const onFailed = ({ reason }: { reason: string }): void => {
        clearTimeout(timer);
        provider.off("synced", onSynced);
        provider.off("authenticationFailed", onFailed);
        reject(new Error(`Authentication failed: ${reason}`));
      };
      provider.on("synced", onSynced);
      provider.on("authenticationFailed", onFailed);
      if (provider.isSynced) {
        clearTimeout(timer);
        provider.off("synced", onSynced);
        provider.off("authenticationFailed", onFailed);
        resolve();
      }
    });
  } catch (error) {
    client.close();
    throw error;
  }
  clients.push(client);
  return client;
}

interface AttemptResult {
  readonly outcome: "synced" | "refused" | "timeout";
  readonly reason?: string;
}

async function attemptConnection(
  server: TestServer,
  pageId: string,
  options: ConnectionOptions,
  timeoutMs = 8000,
): Promise<AttemptResult> {
  const { provider, doc } = makeProvider(server, pageId, options);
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

async function waitForBlockText(
  server: TestServer,
  pageId: string,
  text: string,
  timeoutMs = 10_000,
): Promise<void> {
  await waitFor(
    async () => {
      const rows = await server.database.select().from(blocks).where(eq(blocks.pageId, pageId));
      return rows.some((row) => row.plainText === text) ? true : undefined;
    },
    timeoutMs,
    `block text ${text}`,
  );
}

function rawUpgradeStatus(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<number | undefined> {
  return new Promise((resolve) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
        Host: `127.0.0.1:${port}`,
        ...headers,
      },
    });
    request.on("response", (response) => {
      resolve(response.statusCode);
      response.resume();
    });
    request.on("upgrade", (response, socket) => {
      resolve(response.statusCode);
      socket.destroy();
    });
    request.on("error", () => resolve(undefined));
    request.end();
  });
}

function flattenTexts(doc: Y.Doc): string[] {
  return projectBlocks(doc).map((row) => row.plainText);
}

describe("authenticated /collab", () => {
  it(
    "refuses unauthenticated production connections without creating documents",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Protected page");
      const before = await snapshotPage(server, pageId);
      const documentCountBefore = await server.database.select().from(documents);

      expect((await api(server, "GET", "/api/prototype/pages")).status).toBe(404);
      expect((await api(server, "POST", "/api/prototype/pages")).status).toBe(404);

      const result = await attemptConnection(server, pageId, {});
      expect(result.outcome).toBe("refused");
      expect(result.reason ?? "").not.toContain(pageId);

      const resultUnknown = await attemptConnection(
        server,
        "00000000-0000-4000-8000-000000000000",
        {},
      );
      expect(resultUnknown.outcome).toBe("refused");

      const after = await snapshotPage(server, pageId);
      expect(samePageSnapshot(before, after)).toBe(true);
      expect(await server.database.select().from(documents)).toHaveLength(
        documentCountBefore.length,
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "lets an owner with a session token sync, edit and save blocks and state",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Owner page");
      const before = await snapshotPage(server, pageId);
      const blockId = await firstBlockId(server, pageId);

      const client = await connectClient(server, pageId, { token: ownerToken });
      await waitFor(
        () => (projectBlocks(client.doc).length > 0 ? true : undefined),
        5000,
        "initial document content",
      );
      const syncedBlock = projectBlocks(client.doc)[0];
      expect(syncedBlock?.id).toBe(blockId);

      updateBlock(client.doc, blockId, { content: "owner edit" }, "client");
      insertBlocks(client.doc, [{ type: "paragraph", content: "owner inserted" }], {}, "client");
      await waitForBlockText(server, pageId, "owner edit");
      await waitForBlockText(server, pageId, "owner inserted");

      const after = await snapshotPage(server, pageId);
      expect(Buffer.from(before.state).equals(Buffer.from(after.state))).toBe(false);
      expect(after.blockRows.filter((row) => row.plainText === "owner edit")).toHaveLength(1);
      expect(after.blockRows.filter((row) => row.plainText === "owner inserted")).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "accepts the session cookie on the WebSocket upgrade without a provider token",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Cookie page");
      const blockId = await firstBlockId(server, pageId);

      const client = await connectClient(server, pageId, { cookie: ownerToken });
      expect(flattenTexts(client.doc)).toHaveLength(1);
      updateBlock(client.doc, blockId, { content: "cookie edit" }, "client");
      await waitForBlockText(server, pageId, "cookie edit");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "allows a same-workspace member to connect and update",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const memberToken = await createMember(server, ownerToken);
      const pageId = await createPageFor(server, ownerToken, "Shared page");
      const blockId = await firstBlockId(server, pageId);

      const client = await connectClient(server, pageId, { token: memberToken });
      updateBlock(client.doc, blockId, { content: "member edit" }, "client");
      await waitForBlockText(server, pageId, "member edit");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "rejects bogus, expired, revoked, malformed and non-member credentials",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Credentials page");
      const before = await snapshotPage(server, pageId);

      expect((await attemptConnection(server, pageId, { token: "bogus-token" })).outcome).toBe(
        "refused",
      );
      expect((await attemptConnection(server, pageId, { token: "x".repeat(600) })).outcome).toBe(
        "refused",
      );

      const expiredToken = await signIn(server, OWNER_EMAIL, OWNER_PASSWORD);
      await server.database
        .update(sessions)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(sessions.tokenHash, hashSessionToken(expiredToken)));
      expect((await attemptConnection(server, pageId, { token: expiredToken })).outcome).toBe(
        "refused",
      );

      const revokedToken = await signIn(server, OWNER_EMAIL, OWNER_PASSWORD);
      const signOut = await api(server, "POST", "/api/auth/sign-out", { cookie: revokedToken });
      expect(signOut.status).toBe(200);
      expect((await attemptConnection(server, pageId, { token: revokedToken })).outcome).toBe(
        "refused",
      );

      const nonMemberToken = await createSecondWorkspaceSession(server, {
        email: "non-member@example.com",
        withMembership: false,
      });
      expect((await attemptConnection(server, pageId, { token: nonMemberToken })).outcome).toBe(
        "refused",
      );

      const after = await snapshotPage(server, pageId);
      expect(samePageSnapshot(before, after)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "never falls back to prototype mode for invalid cookie or token credentials",
    async () => {
      const server = await startServer({ prototype: true });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Prototype fallback page");
      const before = await snapshotPage(server, pageId);

      expect((await attemptConnection(server, pageId, { cookie: "bogus-cookie" })).outcome).toBe(
        "refused",
      );
      expect((await attemptConnection(server, pageId, { token: "bogus-token" })).outcome).toBe(
        "refused",
      );

      const after = await snapshotPage(server, pageId);
      expect(samePageSnapshot(before, after)).toBe(true);

      const anonymous = await connectClient(server, pageId);
      updateBlock(
        anonymous.doc,
        await firstBlockId(server, pageId),
        { content: "prototype edit" },
        "anon",
      );
      await waitForBlockText(server, pageId, "prototype edit");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "rejects cross-workspace, trashed and non-canonical document attempts",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Scoped page");
      const otherPageId = await createPageFor(server, ownerToken, "Trashed page");

      const otherToken = await createSecondWorkspaceSession(server, {
        email: "other-owner@example.com",
        withMembership: true,
      });
      expect((await attemptConnection(server, pageId, { token: otherToken })).outcome).toBe(
        "refused",
      );

      await server.database
        .update(pages)
        .set({ inTrash: true, trashedAt: new Date() })
        .where(eq(pages.id, otherPageId));
      expect((await attemptConnection(server, otherPageId, { token: ownerToken })).outcome).toBe(
        "refused",
      );

      const names = [
        "not-a-uuid",
        pageId.toUpperCase(),
        pageId.replaceAll("-", ""),
        "00000000-0000-4000-8000-000000000000",
      ];
      for (const name of names) {
        expect(
          (await attemptConnection(server, pageId, { token: ownerToken, name })).outcome,
          name,
        ).toBe("refused");
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "denies updates after the page is trashed while connected and keeps observer and DB unchanged",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Revocation page");
      const blockId = await firstBlockId(server, pageId);

      const writer = await connectClient(server, pageId, { token: ownerToken });
      const observer = await connectClient(server, pageId, { token: ownerToken });

      updateBlock(writer.doc, blockId, { content: "before revoke" }, "client");
      await waitForBlockText(server, pageId, "before revoke");
      await waitFor(
        () => (flattenTexts(observer.doc).includes("before revoke") ? true : undefined),
        5000,
        "observer to receive the allowed edit",
      );

      const beforeDenied = await snapshotPage(server, pageId);
      const closed = new Promise<void>((resolve) => {
        writer.provider.on("close", () => resolve());
        writer.provider.on("authenticationFailed", () => resolve());
      });

      await server.database
        .update(pages)
        .set({ inTrash: true, trashedAt: new Date() })
        .where(eq(pages.id, pageId));

      updateBlock(writer.doc, blockId, { content: "after revoke" }, "client");
      insertBlocks(
        writer.doc,
        [{ type: "paragraph", content: "insert after revoke" }],
        {},
        "client",
      );

      await Promise.race([closed, delay(1500)]);
      // Wait past the normal debounce window so a hypothetical save would appear.
      await delay(1200);

      const afterDenied = await snapshotPage(server, pageId);
      expect(samePageSnapshot(beforeDenied, afterDenied)).toBe(true);
      expect(flattenTexts(observer.doc)).not.toContain("after revoke");
      expect(flattenTexts(observer.doc)).not.toContain("insert after revoke");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps explicit prototype anonymous collab working when opted in",
    async () => {
      const server = await startServer({ prototype: true });
      const created = await api(server, "POST", "/api/prototype/pages");
      expect(created.status).toBe(201);
      const pageId = (created.json as { id?: string } | undefined)?.id;
      expect(typeof pageId).toBe("string");
      const id = pageId as string;

      const client = await connectClient(server, id);
      const firstId = projectBlocks(client.doc)[0]?.id ?? "";
      updateBlock(client.doc, firstId, { content: "anonymous prototype edit" }, "client");
      await waitForBlockText(server, id, "anonymous prototype edit");

      const tree = await api(server, "GET", `/api/prototype/pages/${id}/blocks`);
      expect(tree.status).toBe(200);
      expect(tree.text).toContain("anonymous prototype edit");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "preserves upgrade origin, path, closing and GET 404 safeguards",
    async () => {
      const server = await startServer({ prototype: false });
      const sameOrigin = `http://127.0.0.1:${server.port}`;
      expect(
        await rawUpgradeStatus(server.port, "/collab", { Origin: "http://evil.example" }),
      ).toBe(403);
      expect(await rawUpgradeStatus(server.port, "/other")).toBe(404);
      expect(await rawUpgradeStatus(server.port, "/collab", { Origin: sameOrigin })).toBe(101);

      const getCollab = await api(server, "GET", "/collab");
      expect(getCollab.status).toBe(404);
      const getCollabChild = await api(server, "GET", "/collab/x");
      expect(getCollabChild.status).toBe(404);
      const getV1 = await api(server, "GET", "/v1/pages");
      expect(getV1.status).toBe(404);

      await server.pageDocuments.close();
      expect(await rawUpgradeStatus(server.port, "/collab", { Origin: sameOrigin })).toBe(503);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "closes cleanly with an open authenticated provider and no hanging shutdown",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Shutdown page");
      const client = await connectClient(server, pageId, { token: ownerToken });

      await withTimeout(closeServer(server), 8000, "server close with open provider");
      await withTimeout(server.close(), 8000, "idempotent server close");
      client.close();
      client.close();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps auth failures and logs free of tokens, cookies, hashes and page content",
    async () => {
      const server = await startServer({ prototype: false });
      const ownerToken = await setupOwner(server);
      const pageId = await createPageFor(server, ownerToken, "Secret page");
      const blockId = await firstBlockId(server, pageId);
      const pageSecret = "SECRET-PAGE-TEXT-abc123";
      await server.pageDocuments.mutate(pageId, (doc) =>
        updateBlock(doc, blockId, { content: pageSecret }, "seed"),
      );

      const captured: string[] = [];
      const warnSpy = vi.spyOn(server.app.log, "warn").mockImplementation((...args) => {
        captured.push(inspect(args, { depth: 6 }));
      });
      const errorSpy = vi.spyOn(server.app.log, "error").mockImplementation((...args) => {
        captured.push(inspect(args, { depth: 6 }));
      });
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        captured.push(inspect(args, { depth: 6 }));
      });
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
        captured.push(inspect(args, { depth: 6 }));
      });

      const secretToken = "SECRET-TOKEN-VALUE-xyz789";
      const secretCookie = "SECRET-COOKIE-VALUE-uvw456";
      try {
        const bogusToken = await attemptConnection(server, pageId, { token: secretToken });
        expect(bogusToken.outcome).toBe("refused");
        expect(bogusToken.reason ?? "").not.toContain(secretToken);

        const bogusCookie = await attemptConnection(server, pageId, { cookie: secretCookie });
        expect(bogusCookie.outcome).toBe("refused");
        expect(bogusCookie.reason ?? "").not.toContain(secretCookie);

        const wrongName = await attemptConnection(server, pageId, {
          token: secretToken,
          name: "not-a-uuid",
        });
        expect(wrongName.outcome).toBe("refused");
        expect(wrongName.reason ?? "").not.toContain(secretToken);
        expect(wrongName.reason ?? "").not.toContain("not-a-uuid");

        const secretResponse = await api(server, "GET", "/api/pages/tree");
        expect(secretResponse.status).toBe(401);
        expect(secretResponse.text).not.toContain(ownerToken);
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
        consoleErrorSpy.mockRestore();
        consoleWarnSpy.mockRestore();
      }

      const logText = captured.join("\n");
      expect(logText).not.toContain(secretToken);
      expect(logText).not.toContain(secretCookie);
      expect(logText).not.toContain(ownerToken);
      expect(logText).not.toContain("scrypt$");
      expect(logText).not.toContain(pageSecret);
      expect(logText).not.toContain("oo_session=");
      expect(logText).not.toMatch(/\bat\s+\S+:\d+:\d+/);
    },
    TEST_TIMEOUT_MS,
  );
});
