import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fractionalIndexBetween, newId } from "@ooorganize/core";
import { blocks, documents, files, pageFavorites, pages, workspaces } from "@ooorganize/db/schema";
import {
  blocksToYDoc,
  type EditorBlock,
  type EditorPartialBlock,
  projectBlocks,
  yDocToBlocks,
} from "@ooorganize/editor";
import { type PageEvent, SESSION_COOKIE_NAME, saveDocument } from "@ooorganize/server";
import { eq } from "drizzle-orm";
import type { InjectOptions } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { AppFixture, AppFixtureOptions } from "./helpers.js";
import { createAppFixture, INDEX_HTML, UUID_V4_PATTERN } from "./helpers.js";

type InjectPayload = NonNullable<InjectOptions["payload"]>;

interface ApiResponse {
  readonly statusCode: number;
  readonly headers: unknown;
  readonly body: string;
  json(): unknown;
}

interface PageResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly parentType: string;
  readonly parentId: string | null;
  readonly position: string;
  readonly title: Array<{ type: "text"; text: { content: string; link: null } }>;
  readonly icon: unknown;
  readonly cover: unknown;
  readonly properties: Record<string, unknown>;
  readonly inTrash: boolean;
  readonly trashedAt: string | null;
  readonly createdBy: string | null;
  readonly lastEditedBy: string | null;
  readonly createdAt: string;
  readonly lastEditedAt: string;
}

interface PageTreeResponse extends PageResponse {
  readonly children: PageTreeResponse[];
}

const PAGE_SUMMARY_KEYS = [
  "id",
  "workspaceId",
  "parentType",
  "parentId",
  "position",
  "title",
  "icon",
  "cover",
  "properties",
  "inTrash",
  "trashedAt",
  "createdBy",
  "lastEditedBy",
  "createdAt",
  "lastEditedAt",
];
const SORTED_PAGE_SUMMARY_KEYS = [...PAGE_SUMMARY_KEYS].sort();
const SORTED_PAGE_TREE_KEYS = [...PAGE_SUMMARY_KEYS, "children"].sort();
const STANDARD_ERROR_KEYS = ["code", "message", "object", "request_id", "status"];

const OWNER_EMAIL = "owner@example.com";
const OWNER_PASSWORD = "correct-horse-battery-staple";
const MEMBER_EMAIL = "member@example.com";
const MEMBER_PASSWORD = "member-secret-password";
const HOST = "localhost:7788";
const ORIGIN = `http://${HOST}`;

function delay(ms = 12): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function requireDefined<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`${label} is not defined`);
  }
  return value;
}

async function createAuthFixture(options: AppFixtureOptions = {}): Promise<AppFixture> {
  const created = await createAppFixture(options);
  await created.database.migrate();
  return created;
}

function setCookieHeader(response: Pick<ApiResponse, "headers">): string | undefined {
  const headers = response.headers as Record<string, unknown> | undefined;
  const value = headers?.["set-cookie"];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    return value[0];
  }
  return undefined;
}

function sessionToken(response: Pick<ApiResponse, "headers">): string {
  const header = setCookieHeader(response);
  expect(header).toBeDefined();
  const token = header?.match(/(?:^|;\s*)oo_session=([^;]*)/)?.[1];
  expect(token).toBeTruthy();
  return token as string;
}

function cookieHeader(token: string): Record<string, string> {
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function originHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { host: HOST, origin: ORIGIN, ...extra };
}

function authHeaders(token: string): Record<string, string> {
  return { ...originHeaders(), ...cookieHeader(token) };
}

function expectError(
  response: ApiResponse,
  status: number,
  code: string,
  message?: string,
): Record<string, unknown> {
  expect(response.statusCode).toBe(status);
  const body = response.json() as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(STANDARD_ERROR_KEYS);
  expect(body.object).toBe("error");
  expect(body.status).toBe(status);
  expect(body.code).toBe(code);
  expect(typeof body.request_id).toBe("string");
  expect(body.request_id).toMatch(UUID_V4_PATTERN);
  expect(typeof body.message).toBe("string");
  if (message !== undefined) {
    expect(body.message).toBe(message);
  }
  return body;
}

function parsePage(response: ApiResponse): PageResponse {
  const body = response.json() as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(["page"]);
  return body.page as PageResponse;
}

function parseTree(response: ApiResponse): PageTreeResponse[] {
  const body = response.json() as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(["pages"]);
  return body.pages as PageTreeResponse[];
}

function expectNoSecrets(response: ApiResponse, secrets: readonly string[]): void {
  for (const secret of secrets) {
    if (secret.length > 0) {
      expect(response.body).not.toContain(secret);
    }
  }
  expect(response.body).not.toContain("scrypt$");
  expect(response.body).not.toContain('"state":');
  expect(response.body).not.toContain('"documents":');
  expect(response.body).not.toContain('"blocks":');
  const lower = response.body.toLowerCase();
  expect(lower).not.toContain("passwordhash");
  expect(lower).not.toContain("password_hash");
  expect(lower).not.toContain("tokenhash");
  expect(lower).not.toContain("token_hash");
  expect(lower).not.toContain("sqlstate");
  expect(lower).not.toContain("syntax error");
  expect(lower).not.toContain("stack trace");
  expect(lower).not.toContain("node_modules");
}

async function createOwner(
  fixture: AppFixture,
  payload: Record<string, unknown> = {
    email: OWNER_EMAIL,
    name: "Owner",
    password: OWNER_PASSWORD,
    workspaceName: "Acme",
  },
): Promise<{ token: string; userId: string; workspaceId: string }> {
  const response = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/setup",
    headers: { host: HOST },
    payload: payload as InjectPayload,
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as {
    user: { id: string };
    workspace: { id: string };
    membership: { workspaceId: string };
  };
  return {
    token: sessionToken(response),
    userId: body.user.id,
    workspaceId: body.membership.workspaceId,
  };
}

async function createMember(
  fixture: AppFixture,
  ownerToken: string,
  email: string = MEMBER_EMAIL,
  password: string = MEMBER_PASSWORD,
): Promise<{ token: string; userId: string; workspaceId: string }> {
  const created = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/accounts",
    headers: authHeaders(ownerToken),
    payload: { email, name: "Member", password } as InjectPayload,
  });
  expect(created.statusCode).toBe(201);
  const createdBody = created.json() as {
    user: { id: string };
    membership: { workspaceId: string };
  };
  const signIn = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/sign-in",
    headers: originHeaders(),
    payload: { email, password } as InjectPayload,
  });
  expect(signIn.statusCode).toBe(200);
  const signInBody = signIn.json() as {
    user: { id: string };
  };
  expect(signInBody.user.id).toBe(createdBody.user.id);
  return {
    token: sessionToken(signIn),
    userId: createdBody.user.id,
    workspaceId: createdBody.membership.workspaceId,
  };
}

async function getTree(fixture: AppFixture, token: string): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "GET",
    url: "/api/pages/tree",
    headers: cookieHeader(token),
  });
}

async function getPage(fixture: AppFixture, token: string, pageId: string): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "GET",
    url: `/api/pages/${pageId}`,
    headers: cookieHeader(token),
  });
}

async function createPageViaApi(
  fixture: AppFixture,
  token: string,
  payload: Record<string, unknown> = {},
): Promise<{ response: ApiResponse; page: PageResponse }> {
  const response = await fixture.app.inject({
    method: "POST",
    url: "/api/pages",
    headers: authHeaders(token),
    payload: payload as InjectPayload,
  });
  expect(response.statusCode).toBe(201);
  return { response, page: parsePage(response) };
}

async function patchPageViaApi(
  fixture: AppFixture,
  token: string,
  pageId: string,
  payload: Record<string, unknown>,
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "PATCH",
    url: `/api/pages/${pageId}`,
    headers: authHeaders(token),
    payload: payload as InjectPayload,
  });
}

async function movePageViaApi(
  fixture: AppFixture,
  token: string,
  pageId: string,
  payload: Record<string, unknown>,
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "POST",
    url: `/api/pages/${pageId}/move`,
    headers: authHeaders(token),
    payload: payload as InjectPayload,
  });
}

async function selectPageRow(
  fixture: AppFixture,
  pageId: string,
): Promise<typeof pages.$inferSelect | undefined> {
  const [row] = await fixture.database.db.select().from(pages).where(eq(pages.id, pageId));
  return row;
}

async function pageRows(fixture: AppFixture): Promise<Array<typeof pages.$inferSelect>> {
  return fixture.database.db.select().from(pages);
}

async function insertRawPage(
  fixture: AppFixture,
  workspaceId: string,
  overrides: Partial<typeof pages.$inferInsert> = {},
): Promise<typeof pages.$inferSelect> {
  const now = new Date();
  const parentType = overrides.parentType ?? "workspace";
  const parentId =
    overrides.parentId !== undefined
      ? overrides.parentId
      : parentType === "workspace"
        ? null
        : newId();
  const [row] = await fixture.database.db
    .insert(pages)
    .values({
      id: newId(),
      workspaceId,
      parentType,
      parentId,
      position: fractionalIndexBetween(null, null),
      title: [],
      icon: null,
      cover: null,
      properties: {},
      inTrash: false,
      trashedAt: null,
      createdBy: null,
      lastEditedBy: null,
      createdAt: now,
      lastEditedAt: now,
      ...overrides,
    })
    .returning();
  return requireDefined(row, "inserted raw page");
}

async function createOtherWorkspacePage(
  fixture: AppFixture,
): Promise<{ workspaceId: string; page: typeof pages.$inferSelect }> {
  const [workspace] = await fixture.database.db
    .insert(workspaces)
    .values({ name: "Other workspace" })
    .returning();
  const workspaceId = requireDefined(workspace, "other workspace").id;
  const title = [{ type: "text", text: { content: "Secret cross page", link: null } }];
  const page = await insertRawPage(fixture, workspaceId, { title });
  return { workspaceId, page };
}

async function trashPage(fixture: AppFixture, pageId: string): Promise<Date> {
  const trashedAt = new Date();
  await fixture.database.db
    .update(pages)
    .set({ inTrash: true, trashedAt })
    .where(eq(pages.id, pageId));
  return trashedAt;
}

async function postTrash(fixture: AppFixture, token: string, pageId: string): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "POST",
    url: `/api/pages/${pageId}/trash`,
    headers: authHeaders(token),
  });
}

async function postDuplicate(
  fixture: AppFixture,
  token: string,
  pageId: string,
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "POST",
    url: `/api/pages/${pageId}/duplicate`,
    headers: authHeaders(token),
  });
}

async function postRestore(
  fixture: AppFixture,
  token: string,
  pageId: string,
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "POST",
    url: `/api/pages/${pageId}/restore`,
    headers: authHeaders(token),
  });
}

async function deletePageViaApi(
  fixture: AppFixture,
  token: string,
  pageId: string,
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "DELETE",
    url: `/api/pages/${pageId}`,
    headers: authHeaders(token),
  });
}

async function getTrashList(fixture: AppFixture, token: string): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "GET",
    url: "/api/pages/trash",
    headers: cookieHeader(token),
  });
}

async function getFavoritesList(fixture: AppFixture, token: string): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "GET",
    url: "/api/pages/favorites",
    headers: cookieHeader(token),
  });
}

async function postFavorite(
  fixture: AppFixture,
  token: string,
  pageId: string,
  payload: unknown,
  headers: Record<string, string> = authHeaders(token),
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "POST",
    url: `/api/pages/${pageId}/favorite`,
    headers,
    ...(payload === undefined ? {} : { payload: payload as InjectPayload }),
  });
}

async function favoriteRows(
  fixture: AppFixture,
): Promise<Array<typeof pageFavorites.$inferSelect>> {
  return fixture.database.db.select().from(pageFavorites);
}

async function uploadFileForPage(
  fixture: AppFixture,
  token: string,
  pageId: string | null,
  options: { name: string; data: string },
): Promise<{ id: string; pageId: string | null; name: string }> {
  const params = new URLSearchParams();
  params.set("name", options.name);
  if (pageId !== null) {
    params.set("pageId", pageId);
  }
  const response = await fixture.app.inject({
    method: "POST",
    url: `/api/files?${params.toString()}`,
    headers: { ...authHeaders(token), "content-type": "text/plain" },
    payload: options.data,
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as { file: { id: string; pageId: string | null; name: string } };
  return body.file;
}

async function getFileViaApi(
  fixture: AppFixture,
  token: string,
  fileId: string,
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "GET",
    url: `/api/files/${fileId}`,
    headers: cookieHeader(token),
  });
}

function expectMetadataPreserved(page: PageResponse, original: PageResponse): void {
  expect(page.title).toEqual(original.title);
  expect(page.icon).toEqual(original.icon);
  expect(page.cover).toEqual(original.cover);
  expect(page.properties).toEqual(original.properties);
  expect(page.createdBy).toBe(original.createdBy);
  expect(page.createdAt).toBe(original.createdAt);
}

function duplicateBlockId(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}

function decodeBlocks(state: Uint8Array): EditorBlock[] {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return yDocToBlocks(doc);
  } finally {
    doc.destroy();
  }
}

function projectState(state: Uint8Array): ReturnType<typeof projectBlocks> {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return projectBlocks(doc);
  } finally {
    doc.destroy();
  }
}

function blockStructure(blocks: readonly EditorBlock[]): unknown[] {
  return blocks.map((block) => ({
    type: block.type,
    props: block.props,
    content: block.content,
    children: blockStructure((block.children ?? []) as EditorBlock[]),
  }));
}

function blockIds(blocks: readonly EditorBlock[]): string[] {
  const ids: string[] = [];
  for (const block of blocks) {
    ids.push(block.id);
    ids.push(...blockIds((block.children ?? []) as EditorBlock[]));
  }
  return ids;
}

describe("page routes", () => {
  let fixture: AppFixture | undefined;

  afterEach(async () => {
    await fixture?.cleanup();
    fixture = undefined;
  });

  it("returns an empty tree and creates root pages with initial document, block and safe response shape", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);

    const emptyTree = await getTree(fixture, owner.token);
    expect(emptyTree.statusCode).toBe(200);
    expect(emptyTree.json()).toEqual({ pages: [] });

    const createdResponse = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: authHeaders(owner.token),
      payload: { title: "Root" } as InjectPayload,
    });
    expect(createdResponse.statusCode).toBe(201);
    const createdBody = createdResponse.json() as Record<string, unknown>;
    expect(Object.keys(createdBody)).toEqual(["page"]);
    const created = parsePage(createdResponse);
    expect(Object.keys(created).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(created.workspaceId).toBe(owner.workspaceId);
    expect(created.parentType).toBe("workspace");
    expect(created.parentId).toBeNull();
    expect(created.title).toEqual([{ type: "text", text: { content: "Root", link: null } }]);
    expect(created.icon).toBeNull();
    expect(created.cover).toBeNull();
    expect(created.properties).toEqual({});
    expect(created.inTrash).toBe(false);
    expect(created.trashedAt).toBeNull();
    expect(created.createdBy).toBe(owner.userId);
    expect(created.lastEditedBy).toBe(owner.userId);
    expect(created.position).toBe(fractionalIndexBetween(null, null));
    expect(new Date(created.createdAt).toISOString()).toBe(created.createdAt);
    expect(new Date(created.lastEditedAt).toISOString()).toBe(created.lastEditedAt);
    expectNoSecrets(createdResponse, [OWNER_PASSWORD, owner.token]);

    const row = requireDefined(await selectPageRow(fixture, created.id), "page row");
    expect(row.workspaceId).toBe(owner.workspaceId);
    expect(row.parentType).toBe("workspace");
    expect(row.parentId).toBeNull();
    expect(row.position).toBe(fractionalIndexBetween(null, null));
    expect(row.position).toBe(created.position);
    expect(row.title).toEqual(created.title);
    expect(row.icon).toBeNull();
    expect(row.cover).toBeNull();
    expect(row.properties).toEqual({});
    expect(row.inTrash).toBe(false);
    expect(row.trashedAt).toBeNull();
    expect(row.createdBy).toBe(owner.userId);
    expect(row.lastEditedBy).toBe(owner.userId);
    expect(row.createdAt.toISOString()).toBe(created.createdAt);
    expect(row.lastEditedAt.toISOString()).toBe(created.lastEditedAt);

    const docRows = await fixture.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, created.id));
    expect(docRows).toHaveLength(1);
    const doc = requireDefined(docRows[0], "document row");
    expect(doc.state).toBeInstanceOf(Uint8Array);
    expect(doc.state.length).toBeGreaterThan(0);

    const blockRows = await fixture.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, created.id));
    expect(blockRows).toHaveLength(1);
    const block = requireDefined(blockRows[0], "block row");
    expect(block.parentBlockId).toBeNull();
    expect(block.position).toBe(0);
    expect(block.type).toBe("paragraph");
    expect(block.plainText).toBe("");
    expect(block.hasChildren).toBe(false);
    expect(block.createdBy).toBe(owner.userId);
    expect(block.lastEditedBy).toBe(owner.userId);

    const untitled = await createPageViaApi(fixture, owner.token, {});
    expect(untitled.page.title).toEqual([]);
    expect(untitled.page.parentType).toBe("workspace");
    expect(untitled.page.parentId).toBeNull();
    expect(untitled.page.position > created.position).toBe(true);

    const countBeforeInvalid = (await pageRows(fixture)).length;
    const rejected = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: authHeaders(owner.token),
      payload: { workspaceId: newId(), title: "Rejected" } as InjectPayload,
    });
    expectError(rejected, 400, "validation_error", "Invalid request body.");
    expect((await pageRows(fixture)).length).toBe(countBeforeInvalid);
  }, 20_000);

  it("creates nested pages and returns nested tree nodes", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const parent = await createPageViaApi(fixture, owner.token, { title: "Parent" });
    const child = await createPageViaApi(fixture, owner.token, {
      parentType: "page",
      parentId: parent.page.id,
      title: "Child",
    });
    expect(child.page.parentType).toBe("page");
    expect(child.page.parentId).toBe(parent.page.id);

    const treeResponse = await getTree(fixture, owner.token);
    expect(treeResponse.statusCode).toBe(200);
    const tree = parseTree(treeResponse);
    expect(tree).toHaveLength(1);
    const root = requireDefined(tree[0], "root node");
    expect(Object.keys(root).sort()).toEqual(SORTED_PAGE_TREE_KEYS);
    expect(root.id).toBe(parent.page.id);
    expect(root.children).toHaveLength(1);
    const childNode = requireDefined(root.children[0], "child node");
    expect(Object.keys(childNode).sort()).toEqual(SORTED_PAGE_TREE_KEYS);
    expect(childNode.id).toBe(child.page.id);
    expect(childNode.parentId).toBe(parent.page.id);
    expect(childNode.children).toEqual([]);
    expect(childNode.title).toEqual(child.page.title);
  }, 20_000);

  it("orders siblings with append, beforeId and afterId and rejects invalid bounds and parents", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const a = (await createPageViaApi(fixture, owner.token, { title: "A" })).page;
    const b = (await createPageViaApi(fixture, owner.token, { title: "B" })).page;
    const c = (await createPageViaApi(fixture, owner.token, { title: "C" })).page;
    const p = (await createPageViaApi(fixture, owner.token, { title: "P", beforeId: a.id })).page;
    const d = (await createPageViaApi(fixture, owner.token, { title: "D", afterId: a.id })).page;
    const e = (await createPageViaApi(fixture, owner.token, { title: "E" })).page;

    const ordered = [p, a, d, b, c, e];
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = requireDefined(ordered[index - 1], "previous page");
      const current = requireDefined(ordered[index], "current page");
      expect(previous.position < current.position).toBe(true);
      expect(
        Buffer.compare(Buffer.from(previous.position, "utf8"), Buffer.from(current.position)),
      ).toBeLessThan(0);
    }

    const tieLow = "00000000-0000-4000-8000-000000000001";
    const tieHigh = "00000000-0000-4000-8000-000000000002";
    await insertRawPage(fixture, owner.workspaceId, {
      id: tieHigh,
      parentType: "workspace",
      parentId: null,
      position: "Z",
    });
    await insertRawPage(fixture, owner.workspaceId, {
      id: tieLow,
      parentType: "workspace",
      parentId: null,
      position: "Z",
    });

    const tree = parseTree(await getTree(fixture, owner.token));
    const expectedIds = [p.id, a.id, d.id, b.id, c.id, e.id, tieLow, tieHigh];
    expect(tree.map((node) => node.id)).toEqual(expectedIds);
    const sortedByPosition = [...tree].sort((left, right) => {
      if (left.position < right.position) return -1;
      if (left.position > right.position) return 1;
      if (left.id < right.id) return -1;
      if (left.id > right.id) return 1;
      return 0;
    });
    expect(tree.map((node) => node.id)).toEqual(sortedByPosition.map((node) => node.id));

    const nested = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: a.id,
        title: "Nested",
      })
    ).page;
    const trashed = (await createPageViaApi(fixture, owner.token, { title: "Trashed" })).page;
    await trashPage(fixture, trashed.id);
    const blockParent = await insertRawPage(fixture, owner.workspaceId, {
      parentType: "block",
      parentId: newId(),
    });
    const other = await createOtherWorkspacePage(fixture);
    const countBeforeInvalid = (await pageRows(fixture)).length;

    const invalidCases: Array<Record<string, unknown>> = [
      { title: "bad", afterId: nested.id },
      { title: "bad", beforeId: nested.id },
      { title: "bad", afterId: trashed.id },
      { title: "bad", afterId: a.id, beforeId: a.id },
      { title: "bad", afterId: c.id, beforeId: a.id },
      { title: "bad", afterId: newId() },
      { title: "bad", beforeId: newId() },
      { parentType: "page", parentId: newId() },
      { parentType: "page", parentId: "not-a-uuid" },
      { parentType: "page", parentId: trashed.id },
      { parentType: "page", parentId: other.page.id },
      { parentType: "page", parentId: blockParent.id },
      { parentType: "page" },
      { parentType: "workspace", parentId: a.id },
      { parentType: "block" },
      { parentType: "workspace", title: "x", workspaceId: owner.workspaceId },
    ];
    for (const payload of invalidCases) {
      const response = await fixture.app.inject({
        method: "POST",
        url: "/api/pages",
        headers: authHeaders(owner.token),
        payload: payload as InjectPayload,
      });
      if (payload.workspaceId !== undefined || payload.parentType === "block") {
        expectError(response, 400, "validation_error", "Invalid request body.");
      } else {
        expectError(response, 400, "validation_error");
      }
    }
    expect((await pageRows(fixture)).length).toBe(countBeforeInvalid);
  }, 30_000);

  it("reads pages and returns 404 for missing, malformed and cross-workspace ids", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const created = (await createPageViaApi(fixture, owner.token, { title: "Read me" })).page;

    const response = await getPage(fixture, owner.token, created.id);
    expect(response.statusCode).toBe(200);
    expect(parsePage(response)).toEqual(created);

    for (const pageId of [newId(), "not-a-uuid"]) {
      const missing = await getPage(fixture, owner.token, pageId);
      expectError(missing, 404, "object_not_found", "Page not found.");
    }

    const other = await createOtherWorkspacePage(fixture);
    const cross = await getPage(fixture, owner.token, other.page.id);
    expectError(cross, 404, "object_not_found", "Page not found.");
    expect(cross.body).not.toContain(other.workspaceId);
    expect(cross.body).not.toContain("Secret cross page");
  }, 20_000);

  it("updates metadata with last-write-wins and preserves document and block rows", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const original = (await createPageViaApi(fixture, owner.token, { title: "Original" })).page;
    const beforeDocs = await fixture.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, original.id));
    const beforeBlocks = await fixture.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, original.id));

    await delay();
    const firstResponse = await patchPageViaApi(fixture, member.token, original.id, {
      title: "First",
      icon: { type: "emoji", value: "📄" },
      cover: ["cover", 1],
      properties: { done: false, count: 2, nested: { list: [1, null, "x"] } },
    });
    expect(firstResponse.statusCode).toBe(200);
    const first = parsePage(firstResponse);
    expect(Object.keys(first).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(first.title).toEqual([{ type: "text", text: { content: "First", link: null } }]);
    expect(first.icon).toEqual({ type: "emoji", value: "📄" });
    expect(first.cover).toEqual(["cover", 1]);
    expect(first.properties).toEqual({ done: false, count: 2, nested: { list: [1, null, "x"] } });
    expect(first.createdBy).toBe(owner.userId);
    expect(first.createdAt).toBe(original.createdAt);
    expect(first.lastEditedBy).toBe(member.userId);
    expect(new Date(first.lastEditedAt).getTime()).toBeGreaterThan(
      new Date(original.lastEditedAt).getTime(),
    );
    expect(first.inTrash).toBe(false);
    expect(
      await fixture.database.db.select().from(documents).where(eq(documents.pageId, original.id)),
    ).toEqual(beforeDocs);
    expect(
      await fixture.database.db.select().from(blocks).where(eq(blocks.pageId, original.id)),
    ).toEqual(beforeBlocks);

    await delay();
    const secondResponse = await patchPageViaApi(fixture, member.token, original.id, {
      title: "Second",
      icon: null,
      cover: null,
      properties: {},
    });
    expect(secondResponse.statusCode).toBe(200);
    const second = parsePage(secondResponse);
    expect(second.title).toEqual([{ type: "text", text: { content: "Second", link: null } }]);
    expect(second.icon).toBeNull();
    expect(second.cover).toBeNull();
    expect(second.properties).toEqual({});
    expect(second.createdBy).toBe(owner.userId);
    expect(second.createdAt).toBe(original.createdAt);
    expect(second.lastEditedBy).toBe(member.userId);
    expect(new Date(second.lastEditedAt).getTime()).toBeGreaterThan(
      new Date(first.lastEditedAt).getTime(),
    );
    const secondRow = requireDefined(await selectPageRow(fixture, original.id), "second row");
    expect(secondRow.title).toEqual(second.title);
    expect(secondRow.icon).toBeNull();
    expect(secondRow.cover).toBeNull();
    expect(secondRow.properties).toEqual({});
    expect(secondRow.lastEditedBy).toBe(member.userId);

    await delay();
    const thirdResponse = await patchPageViaApi(fixture, member.token, original.id, {
      cover: "cover-url",
    });
    expect(thirdResponse.statusCode).toBe(200);
    const third = parsePage(thirdResponse);
    expect(third.title).toEqual(second.title);
    expect(third.icon).toBeNull();
    expect(third.cover).toBe("cover-url");
    expect(third.properties).toEqual({});
    const finalRow = requireDefined(await selectPageRow(fixture, original.id), "final row");
    expect(finalRow.title).toEqual(second.title);
    expect(finalRow.icon).toBeNull();
    expect(finalRow.cover).toBe("cover-url");
    expect(finalRow.properties).toEqual({});
    expect(finalRow.lastEditedBy).toBe(member.userId);
    expect(
      await fixture.database.db.select().from(documents).where(eq(documents.pageId, original.id)),
    ).toEqual(beforeDocs);
    expect(
      await fixture.database.db.select().from(blocks).where(eq(blocks.pageId, original.id)),
    ).toEqual(beforeBlocks);
  }, 20_000);

  it("rejects invalid update shapes and core validation failures without mutating", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const page = (await createPageViaApi(fixture, owner.token, { title: "Before" })).page;
    const beforePage = parsePage(await getPage(fixture, owner.token, page.id));
    const beforeDocs = await fixture.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, page.id));
    const beforeBlocks = await fixture.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, page.id));
    const countBefore = (await pageRows(fixture)).length;

    const shapeCases: Array<Record<string, unknown>> = [
      {},
      { unknown: true },
      { title: "ok", extra: true },
      { workspaceId: owner.workspaceId, title: "x" },
      { title: null },
      { title: 7 },
      { properties: [] },
      { properties: null },
      { properties: "text" },
    ];
    for (const payload of shapeCases) {
      const response = await patchPageViaApi(fixture, owner.token, page.id, payload);
      expectError(response, 400, "validation_error", "Invalid request body.");
    }

    const coreCases: Array<{ payload: Record<string, unknown>; message: string }> = [
      { payload: { title: "x".repeat(2001) }, message: "Title must be at most 2000 characters." },
      { payload: { title: "bad\u0000title" }, message: "Title contains unsupported characters." },
      {
        payload: { title: "bad\ud800title" },
        message: "Title contains unsupported characters.",
      },
      { payload: { icon: "bad\u0000icon" }, message: "Icon contains unsupported characters." },
      { payload: { icon: "\ud800" }, message: "Icon contains unsupported characters." },
      {
        payload: { cover: { "bad\u0000key": 1 } },
        message: "Cover contains an unsupported key.",
      },
      { payload: { icon: "x".repeat(65 * 1024) }, message: "Icon must be at most 64 KiB." },
      {
        payload: { properties: { "bad\ud800key": 1 } },
        message: "Properties contains an unsupported key.",
      },
      {
        payload: { properties: { value: "\ud800" } },
        message: "Properties contains unsupported characters.",
      },
      {
        payload: { properties: { big: "x".repeat(65 * 1024) } },
        message: "Properties must be at most 64 KiB.",
      },
    ];
    for (const testCase of coreCases) {
      const response = await patchPageViaApi(fixture, owner.token, page.id, testCase.payload);
      expectError(response, 400, "validation_error", testCase.message);
      expectNoSecrets(response, [OWNER_PASSWORD, owner.token]);
    }

    expect(parsePage(await getPage(fixture, owner.token, page.id))).toEqual(beforePage);
    expect(
      await fixture.database.db.select().from(documents).where(eq(documents.pageId, page.id)),
    ).toEqual(beforeDocs);
    expect(
      await fixture.database.db.select().from(blocks).where(eq(blocks.pageId, page.id)),
    ).toEqual(beforeBlocks);
    expect((await pageRows(fixture)).length).toBe(countBefore);
    const row = requireDefined(await selectPageRow(fixture, page.id), "page row");
    expect(row.title).toEqual([{ type: "text", text: { content: "Before", link: null } }]);
  }, 30_000);

  it("moves pages within a parent, across parents, to root and keeps children with them", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const a = (await createPageViaApi(fixture, owner.token, { title: "A" })).page;
    const b = (await createPageViaApi(fixture, owner.token, { title: "B" })).page;
    const c = (await createPageViaApi(fixture, owner.token, { title: "C" })).page;
    const p = (await createPageViaApi(fixture, owner.token, { title: "P" })).page;
    const cChild = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: c.id,
        title: "CChild",
      })
    ).page;
    const existing = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: p.id,
        title: "Existing",
      })
    ).page;

    const metadataResponse = await patchPageViaApi(fixture, owner.token, c.id, {
      icon: "c-icon",
      cover: { url: "cover" },
      properties: { p: 1 },
    });
    expect(metadataResponse.statusCode).toBe(200);
    const beforeC = parsePage(metadataResponse);
    const beforeDocs = await fixture.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, c.id));
    const beforeBlocks = await fixture.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, c.id));

    await delay();
    const reorderResponse = await movePageViaApi(fixture, member.token, c.id, {
      parentType: "workspace",
      afterId: a.id,
    });
    expect(reorderResponse.statusCode).toBe(200);
    const reordered = parsePage(reorderResponse);
    expect(Object.keys(reordered).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(reordered.parentType).toBe("workspace");
    expect(reordered.parentId).toBeNull();
    expect(a.position < reordered.position).toBe(true);
    expect(reordered.position < b.position).toBe(true);
    expectMetadataPreserved(reordered, beforeC);
    expect(reordered.lastEditedBy).toBe(member.userId);
    expect(new Date(reordered.lastEditedAt).getTime()).toBeGreaterThan(
      new Date(beforeC.lastEditedAt).getTime(),
    );
    expect(reordered.trashedAt).toBeNull();

    let tree = parseTree(await getTree(fixture, owner.token));
    expect(tree.map((node) => node.id)).toEqual([a.id, c.id, b.id, p.id]);
    const movedRoot = requireDefined(
      tree.find((node) => node.id === c.id),
      "moved root node",
    );
    expect(movedRoot.children.map((node) => node.id)).toEqual([cChild.id]);

    await delay();
    const crossParentResponse = await movePageViaApi(fixture, member.token, c.id, {
      parentType: "page",
      parentId: p.id,
    });
    expect(crossParentResponse.statusCode).toBe(200);
    const crossParent = parsePage(crossParentResponse);
    expect(crossParent.parentType).toBe("page");
    expect(crossParent.parentId).toBe(p.id);
    expect(existing.position < crossParent.position).toBe(true);
    expectMetadataPreserved(crossParent, beforeC);
    expect(crossParent.lastEditedBy).toBe(member.userId);
    tree = parseTree(await getTree(fixture, owner.token));
    expect(tree.map((node) => node.id)).toEqual([a.id, b.id, p.id]);
    const pNode = requireDefined(
      tree.find((node) => node.id === p.id),
      "parent node",
    );
    expect(pNode.children.map((node) => node.id)).toEqual([existing.id, c.id]);
    const nestedC = requireDefined(
      pNode.children.find((node) => node.id === c.id),
      "nested c node",
    );
    expect(nestedC.children.map((node) => node.id)).toEqual([cChild.id]);

    await delay();
    const beforeSiblingResponse = await movePageViaApi(fixture, member.token, c.id, {
      parentType: "page",
      parentId: p.id,
      beforeId: existing.id,
    });
    expect(beforeSiblingResponse.statusCode).toBe(200);
    const beforeSibling = parsePage(beforeSiblingResponse);
    expect(beforeSibling.position < existing.position).toBe(true);
    tree = parseTree(await getTree(fixture, owner.token));
    const pNodeBefore = requireDefined(
      tree.find((node) => node.id === p.id),
      "parent node",
    );
    expect(pNodeBefore.children.map((node) => node.id)).toEqual([c.id, existing.id]);

    await delay();
    const afterSiblingResponse = await movePageViaApi(fixture, member.token, c.id, {
      parentType: "page",
      parentId: p.id,
      afterId: existing.id,
    });
    expect(afterSiblingResponse.statusCode).toBe(200);
    const afterSibling = parsePage(afterSiblingResponse);
    expect(existing.position < afterSibling.position).toBe(true);
    tree = parseTree(await getTree(fixture, owner.token));
    const pNodeAfter = requireDefined(
      tree.find((node) => node.id === p.id),
      "parent node",
    );
    expect(pNodeAfter.children.map((node) => node.id)).toEqual([existing.id, c.id]);

    await delay();
    const explicitRootResponse = await movePageViaApi(fixture, member.token, c.id, {
      parentType: "workspace",
      parentId: null,
    });
    expect(explicitRootResponse.statusCode).toBe(200);
    const explicitRoot = parsePage(explicitRootResponse);
    expect(explicitRoot.parentType).toBe("workspace");
    expect(explicitRoot.parentId).toBeNull();
    expect(p.position < explicitRoot.position).toBe(true);
    expectMetadataPreserved(explicitRoot, beforeC);
    tree = parseTree(await getTree(fixture, owner.token));
    expect(tree.map((node) => node.id)).toEqual([a.id, b.id, p.id, c.id]);
    const rootC = requireDefined(
      tree.find((node) => node.id === c.id),
      "root c node",
    );
    expect(rootC.children.map((node) => node.id)).toEqual([cChild.id]);

    await delay();
    const omittedRootResponse = await movePageViaApi(fixture, member.token, c.id, {
      parentType: "workspace",
    });
    expect(omittedRootResponse.statusCode).toBe(200);
    const omittedRoot = parsePage(omittedRootResponse);
    expect(omittedRoot.parentType).toBe("workspace");
    expect(omittedRoot.parentId).toBeNull();
    expectMetadataPreserved(omittedRoot, beforeC);
    expect(omittedRoot.lastEditedBy).toBe(member.userId);
    expect(
      await fixture.database.db.select().from(documents).where(eq(documents.pageId, c.id)),
    ).toEqual(beforeDocs);
    expect(await fixture.database.db.select().from(blocks).where(eq(blocks.pageId, c.id))).toEqual(
      beforeBlocks,
    );
    tree = parseTree(await getTree(fixture, owner.token));
    expect(tree.map((node) => node.id)).toEqual([a.id, b.id, p.id, c.id]);
  }, 30_000);

  it("rejects invalid move targets, bounds, bodies and missing pages without mutating", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const rootA = (await createPageViaApi(fixture, owner.token, { title: "Root A" })).page;
    const rootB = (await createPageViaApi(fixture, owner.token, { title: "Root B" })).page;
    const rootC = (await createPageViaApi(fixture, owner.token, { title: "Root C" })).page;
    const moving = (await createPageViaApi(fixture, owner.token, { title: "Moving" })).page;
    const nested = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: rootA.id,
        title: "Nested",
      })
    ).page;
    const grandchild = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: nested.id,
        title: "Grandchild",
      })
    ).page;
    const trashedParent = (
      await createPageViaApi(fixture, owner.token, { title: "Trashed parent" })
    ).page;
    await trashPage(fixture, trashedParent.id);
    const trashedSibling = (
      await createPageViaApi(fixture, owner.token, { title: "Trashed sibling" })
    ).page;
    await trashPage(fixture, trashedSibling.id);
    const blockParent = await insertRawPage(fixture, owner.workspaceId, {
      parentType: "block",
      parentId: newId(),
    });
    const other = await createOtherWorkspacePage(fixture);

    const beforeMoving = parsePage(await getPage(fixture, owner.token, moving.id));
    const beforeCrossRow = requireDefined(await selectPageRow(fixture, other.page.id), "cross row");
    const beforeDocs = await fixture.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, moving.id));
    const beforeBlocks = await fixture.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, moving.id));
    const countBefore = (await pageRows(fixture)).length;

    const invalidMoves: Array<{ pageId: string; payload: Record<string, unknown> }> = [
      { pageId: moving.id, payload: { parentType: "page", parentId: moving.id } },
      { pageId: rootA.id, payload: { parentType: "page", parentId: grandchild.id } },
      { pageId: moving.id, payload: { parentType: "page", parentId: newId() } },
      { pageId: moving.id, payload: { parentType: "page", parentId: "bad-id" } },
      { pageId: moving.id, payload: { parentType: "page", parentId: trashedParent.id } },
      { pageId: moving.id, payload: { parentType: "page", parentId: other.page.id } },
      { pageId: moving.id, payload: { parentType: "page", parentId: blockParent.id } },
      { pageId: moving.id, payload: { parentType: "workspace", parentId: rootB.id } },
      { pageId: moving.id, payload: { parentType: "workspace", afterId: nested.id } },
      { pageId: moving.id, payload: { parentType: "workspace", beforeId: nested.id } },
      { pageId: moving.id, payload: { parentType: "workspace", afterId: moving.id } },
      { pageId: moving.id, payload: { parentType: "workspace", beforeId: moving.id } },
      {
        pageId: moving.id,
        payload: { parentType: "workspace", afterId: trashedSibling.id },
      },
      { pageId: moving.id, payload: { parentType: "workspace", afterId: other.page.id } },
      {
        pageId: moving.id,
        payload: { parentType: "workspace", afterId: rootB.id, beforeId: rootB.id },
      },
      {
        pageId: moving.id,
        payload: { parentType: "workspace", afterId: rootC.id, beforeId: rootA.id },
      },
      { pageId: moving.id, payload: { parentType: "workspace", afterId: "not-a-uuid" } },
      { pageId: moving.id, payload: { parentType: "workspace", afterId: 7 } },
      { pageId: moving.id, payload: { parentType: "page", parentId: null } },
    ];
    for (const testCase of invalidMoves) {
      const response = await movePageViaApi(
        fixture,
        owner.token,
        testCase.pageId,
        testCase.payload,
      );
      expectError(response, 400, "validation_error");
    }

    const invalidBodies: Array<Record<string, unknown>> = [
      {},
      { parentType: "block" },
      { parentType: "page", parentId: 7 },
      { parentType: "workspace", extra: true },
      { parentType: "workspace", afterId: 5 },
      { parentType: "workspace", workspaceId: owner.workspaceId },
    ];
    for (const payload of invalidBodies) {
      const response = await movePageViaApi(fixture, owner.token, moving.id, payload);
      expectError(response, 400, "validation_error", "Invalid request body.");
    }

    for (const pageId of [newId(), "not-a-uuid", other.page.id]) {
      const response = await movePageViaApi(fixture, owner.token, pageId, {
        parentType: "workspace",
      });
      expectError(response, 404, "object_not_found", "Page not found.");
      expect(response.body).not.toContain(other.workspaceId);
      expect(response.body).not.toContain("Secret cross page");
    }

    expect(parsePage(await getPage(fixture, owner.token, moving.id))).toEqual(beforeMoving);
    expect(requireDefined(await selectPageRow(fixture, other.page.id), "cross row")).toEqual(
      beforeCrossRow,
    );
    expect((await pageRows(fixture)).length).toBe(countBefore);
    expect(
      await fixture.database.db.select().from(documents).where(eq(documents.pageId, moving.id)),
    ).toEqual(beforeDocs);
    expect(
      await fixture.database.db.select().from(blocks).where(eq(blocks.pageId, moving.id)),
    ).toEqual(beforeBlocks);
  }, 30_000);

  it("requires authentication and relies on core can() for active, trashed and cross-workspace pages", async () => {
    fixture = await createAuthFixture();
    const randomId = newId();
    const anonymousCases: Array<{
      method: "GET" | "POST" | "PATCH";
      url: string;
      payload?: Record<string, unknown>;
    }> = [
      { method: "GET", url: "/api/pages/tree" },
      { method: "GET", url: `/api/pages/${randomId}` },
      { method: "POST", url: "/api/pages", payload: { title: "Anon" } },
      { method: "PATCH", url: `/api/pages/${randomId}`, payload: { title: "Anon" } },
      {
        method: "POST",
        url: `/api/pages/${randomId}/move`,
        payload: { parentType: "workspace" },
      },
    ];
    for (const testCase of anonymousCases) {
      const response = await fixture.app.inject({
        method: testCase.method,
        url: testCase.url,
        headers: testCase.method === "GET" ? {} : originHeaders(),
        ...(testCase.payload === undefined ? {} : { payload: testCase.payload as InjectPayload }),
      });
      expectError(response, 401, "unauthorized", "Authentication required.");
    }
    expect(await pageRows(fixture)).toEqual([]);

    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const memberPage = (await createPageViaApi(fixture, member.token, { title: "Member page" }))
      .page;
    expect(memberPage.createdBy).toBe(member.userId);
    expect(memberPage.lastEditedBy).toBe(member.userId);
    expect(parsePage(await getPage(fixture, member.token, memberPage.id)).id).toBe(memberPage.id);
    const memberPatch = await patchPageViaApi(fixture, member.token, memberPage.id, {
      title: "Member updated",
    });
    expect(memberPatch.statusCode).toBe(200);
    expect(parsePage(memberPatch).lastEditedBy).toBe(member.userId);
    const memberMove = await movePageViaApi(fixture, member.token, memberPage.id, {
      parentType: "workspace",
    });
    expect(memberMove.statusCode).toBe(200);
    expect(parsePage(memberMove).lastEditedBy).toBe(member.userId);
    const memberTree = parseTree(await getTree(fixture, member.token));
    expect(memberTree.map((node) => node.id)).toContain(memberPage.id);

    const trashed = (await createPageViaApi(fixture, owner.token, { title: "Trashed" })).page;
    const trashedAt = await trashPage(fixture, trashed.id);
    const memberTrashedRead = await getPage(fixture, member.token, trashed.id);
    expect(memberTrashedRead.statusCode).toBe(200);
    const memberTrashedPage = parsePage(memberTrashedRead);
    expect(memberTrashedPage.inTrash).toBe(true);
    expect(memberTrashedPage.trashedAt).toBe(trashedAt.toISOString());
    const trashedRowBefore = requireDefined(
      await selectPageRow(fixture, trashed.id),
      "trashed row",
    );
    const memberTrashedPatch = await patchPageViaApi(fixture, member.token, trashed.id, {
      title: "Nope",
    });
    expectError(
      memberTrashedPatch,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    const memberTrashedMove = await movePageViaApi(fixture, member.token, trashed.id, {
      parentType: "workspace",
    });
    expectError(
      memberTrashedMove,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    expect(requireDefined(await selectPageRow(fixture, trashed.id), "trashed row")).toEqual(
      trashedRowBefore,
    );

    await delay();
    const ownerTrashedPatch = await patchPageViaApi(fixture, owner.token, trashed.id, {
      title: "Owner edited",
    });
    expect(ownerTrashedPatch.statusCode).toBe(200);
    const ownerEdited = parsePage(ownerTrashedPatch);
    expect(ownerEdited.title).toEqual([
      { type: "text", text: { content: "Owner edited", link: null } },
    ]);
    expect(ownerEdited.inTrash).toBe(true);
    expect(ownerEdited.trashedAt).toBe(trashedAt.toISOString());
    expect(ownerEdited.lastEditedBy).toBe(owner.userId);
    const ownerTrashedMove = await movePageViaApi(fixture, owner.token, trashed.id, {
      parentType: "workspace",
    });
    expect(ownerTrashedMove.statusCode).toBe(200);
    const ownerMoved = parsePage(ownerTrashedMove);
    expect(ownerMoved.inTrash).toBe(true);
    expect(ownerMoved.trashedAt).toBe(trashedAt.toISOString());
    expect(ownerMoved.parentType).toBe("workspace");
    expect(ownerMoved.parentId).toBeNull();
    expect(ownerMoved.lastEditedBy).toBe(owner.userId);
    const ownerTree = parseTree(await getTree(fixture, owner.token));
    expect(ownerTree.map((node) => node.id)).toContain(memberPage.id);
    expect(ownerTree.map((node) => node.id)).not.toContain(trashed.id);
    const memberTreeAfter = parseTree(await getTree(fixture, member.token));
    expect(memberTreeAfter.map((node) => node.id)).not.toContain(trashed.id);

    const other = await createOtherWorkspacePage(fixture);
    const otherRowBefore = requireDefined(await selectPageRow(fixture, other.page.id), "other row");
    const crossResponses: ApiResponse[] = [];
    for (const token of [owner.token, member.token]) {
      crossResponses.push(await getPage(fixture, token, other.page.id));
    }
    crossResponses.push(
      await patchPageViaApi(fixture, owner.token, other.page.id, { title: "Hacked" }),
    );
    crossResponses.push(
      await movePageViaApi(fixture, owner.token, other.page.id, { parentType: "workspace" }),
    );
    for (const response of crossResponses) {
      expectError(response, 404, "object_not_found", "Page not found.");
      expect(response.body).not.toContain(other.workspaceId);
      expect(response.body).not.toContain("Secret cross page");
    }
    expect(requireDefined(await selectPageRow(fixture, other.page.id), "other row")).toEqual(
      otherRowBefore,
    );
  }, 30_000);

  it("enforces same-origin on state-changing routes while allowing GETs and missing or matching Origin", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const original = (await createPageViaApi(fixture, owner.token, { title: "Original" })).page;
    const originalRowBefore = requireDefined(
      await selectPageRow(fixture, original.id),
      "original row",
    );

    const badHeaders: Record<string, string>[] = [
      { host: HOST, origin: "https://evil.example" },
      { host: HOST, origin: "null" },
      { host: HOST, origin: "not a url" },
      { host: HOST, origin: "http://localhost:9999" },
      { host: HOST, origin: ORIGIN, "sec-fetch-site": "cross-site" },
      { host: HOST, "sec-fetch-site": "cross-site" },
      { origin: ORIGIN },
      { host: HOST, origin: "" },
    ];
    for (const headers of badHeaders) {
      const withCookie = { ...headers, ...cookieHeader(owner.token) };
      const createResponse = await fixture.app.inject({
        method: "POST",
        url: "/api/pages",
        headers: withCookie,
        payload: { title: "Cross" } as InjectPayload,
      });
      expectError(createResponse, 403, "restricted_resource", "Cross-origin request denied.");
      const patchResponse = await fixture.app.inject({
        method: "PATCH",
        url: `/api/pages/${original.id}`,
        headers: withCookie,
        payload: { title: "Hacked" } as InjectPayload,
      });
      expectError(patchResponse, 403, "restricted_resource", "Cross-origin request denied.");
      const moveResponse = await fixture.app.inject({
        method: "POST",
        url: `/api/pages/${original.id}/move`,
        headers: withCookie,
        payload: { parentType: "workspace" } as InjectPayload,
      });
      expectError(moveResponse, 403, "restricted_resource", "Cross-origin request denied.");
    }

    const anonymousCrossOrigin = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: { host: HOST, origin: "https://evil.example" },
      payload: { title: "Cross" } as InjectPayload,
    });
    expectError(anonymousCrossOrigin, 403, "restricted_resource", "Cross-origin request denied.");

    expect((await pageRows(fixture)).length).toBe(1);
    expect(parsePage(await getPage(fixture, owner.token, original.id))).toEqual(original);
    expect(requireDefined(await selectPageRow(fixture, original.id), "original row")).toEqual(
      originalRowBefore,
    );

    const allowedCreate = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: {
        host: "LOCALHOST:7788",
        origin: "HTTP://LOCALHOST:7788",
        "sec-fetch-site": "same-origin",
        ...cookieHeader(owner.token),
      },
      payload: { title: "Allowed" } as InjectPayload,
    });
    expect(allowedCreate.statusCode).toBe(201);
    expect(parsePage(allowedCreate).title).toEqual([
      { type: "text", text: { content: "Allowed", link: null } },
    ]);

    const missingOriginPatch = await fixture.app.inject({
      method: "PATCH",
      url: `/api/pages/${original.id}`,
      headers: { host: HOST, ...cookieHeader(owner.token) },
      payload: { title: "Renamed" } as InjectPayload,
    });
    expect(missingOriginPatch.statusCode).toBe(200);
    expect(parsePage(missingOriginPatch).title).toEqual([
      { type: "text", text: { content: "Renamed", link: null } },
    ]);

    const matchingOriginMove = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${original.id}/move`,
      headers: { ...authHeaders(owner.token), "sec-fetch-site": "same-origin" },
      payload: { parentType: "workspace" } as InjectPayload,
    });
    expect(matchingOriginMove.statusCode).toBe(200);
    expect(parsePage(matchingOriginMove).title).toEqual([
      { type: "text", text: { content: "Renamed", link: null } },
    ]);

    const crossOriginGetHeaders = {
      host: HOST,
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
      ...cookieHeader(owner.token),
    };
    const treeGet = await fixture.app.inject({
      method: "GET",
      url: "/api/pages/tree",
      headers: crossOriginGetHeaders,
    });
    expect(treeGet.statusCode).toBe(200);
    const pageGet = await fixture.app.inject({
      method: "GET",
      url: `/api/pages/${original.id}`,
      headers: crossOriginGetHeaders,
    });
    expect(pageGet.statusCode).toBe(200);
  }, 30_000);

  it("rejects missing, non-object and malformed JSON bodies with standard errors", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const page = (await createPageViaApi(fixture, owner.token, { title: "Body page" })).page;
    const beforePage = parsePage(await getPage(fixture, owner.token, page.id));
    const countBefore = (await pageRows(fixture)).length;
    const routes: Array<readonly ["POST" | "PATCH", string]> = [
      ["POST", "/api/pages"],
      ["PATCH", `/api/pages/${page.id}`],
      ["POST", `/api/pages/${page.id}/move`],
    ];

    for (const [method, url] of routes) {
      const response = await fixture.app.inject({
        method,
        url,
        headers: authHeaders(owner.token),
      });
      expectError(response, 400, "validation_error", "Invalid request body.");
    }

    const nonObjectPayloads = ["[]", '"text"', "42", "true", "null"];
    for (const rawPayload of nonObjectPayloads) {
      for (const [method, url] of routes) {
        const response = await fixture.app.inject({
          method,
          url,
          headers: { ...authHeaders(owner.token), "content-type": "application/json" },
          payload: rawPayload,
        });
        expectError(response, 400, "validation_error", "Invalid request body.");
      }
    }

    for (const [method, url] of routes) {
      const response = await fixture.app.inject({
        method,
        url,
        headers: { ...authHeaders(owner.token), "content-type": "application/json" },
        payload: '{"title":',
      });
      expectError(response, 400, "invalid_json", "The request body is not valid JSON.");
      expect(response.body).not.toContain("SyntaxError");
      expect(response.body).not.toContain("Unexpected");
      expect(response.body).not.toContain("at position");
      expect(response.body).not.toContain("stack");
    }

    expect(parsePage(await getPage(fixture, owner.token, page.id))).toEqual(beforePage);
    expect((await pageRows(fixture)).length).toBe(countBefore);
  }, 30_000);

  it("keeps prototype gating, health, web and auth routes working alongside page routes", async () => {
    fixture = await createAuthFixture({ prototype: false });
    const owner = await createOwner(fixture);
    const page = (await createPageViaApi(fixture, owner.token, { title: "Page" })).page;
    expect(parsePage(await getPage(fixture, owner.token, page.id)).id).toBe(page.id);
    expect(parseTree(await getTree(fixture, owner.token)).map((node) => node.id)).toContain(
      page.id,
    );

    const prototype = await fixture.app.inject({
      method: "POST",
      url: "/api/prototype/pages",
      headers: authHeaders(owner.token),
    });
    expect(prototype.statusCode).toBe(404);

    const health = await fixture.app.inject({
      method: "GET",
      url: "/api/health",
      headers: cookieHeader(owner.token),
    });
    expect(health.statusCode).toBe(200);
    const web = await fixture.app.inject({
      method: "GET",
      url: "/",
      headers: cookieHeader(owner.token),
    });
    expect(web.statusCode).toBe(200);
    expect(web.body).toBe(INDEX_HTML);
    const me = await fixture.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: cookieHeader(owner.token),
    });
    expect(me.statusCode).toBe(200);
    const status = await fixture.app.inject({ method: "GET", url: "/api/auth/status" });
    expect(status.json()).toEqual({ setupRequired: false });
  }, 20_000);

  it("keeps unauthenticated prototype routes when enabled while page routes still require auth", async () => {
    fixture = await createAuthFixture({ prototype: true });
    const owner = await createOwner(fixture);

    const anonymousTree = await getTree(fixture, "unused");
    expectError(anonymousTree, 401, "unauthorized", "Authentication required.");
    const anonymousCreate = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: originHeaders(),
      payload: { title: "Anon" } as InjectPayload,
    });
    expectError(anonymousCreate, 401, "unauthorized", "Authentication required.");
    expect(await pageRows(fixture)).toEqual([]);

    const prototype = await fixture.app.inject({
      method: "POST",
      url: "/api/prototype/pages",
    });
    expect(prototype.statusCode).toBe(201);
    const prototypeId = (prototype.json() as { id: unknown }).id;
    expect(typeof prototypeId).toBe("string");

    const treeResponse = await getTree(fixture, owner.token);
    expect(treeResponse.statusCode).toBe(200);
    parseTree(treeResponse);
    const created = await createPageViaApi(fixture, owner.token, { title: "Page" });
    expect(created.page.workspaceId).toBe(owner.workspaceId);
    expect(parseTree(await getTree(fixture, owner.token)).map((node) => node.id)).toContain(
      created.page.id,
    );
    expect(prototypeId).not.toBe(created.page.id);
  }, 20_000);

  it("never leaks document state, blocks, credentials, tokens or hashes in page responses", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const createdResponse = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: authHeaders(owner.token),
      payload: { title: "Secret page" } as InjectPayload,
    });
    expect(createdResponse.statusCode).toBe(201);
    const page = parsePage(createdResponse);
    const treeResponse = await getTree(fixture, owner.token);
    const pageResponse = await getPage(fixture, owner.token, page.id);
    const patchResponse = await patchPageViaApi(fixture, owner.token, page.id, {
      icon: "secret-icon",
      cover: ["secret-cover"],
      properties: { secret: "value" },
    });
    expect(patchResponse.statusCode).toBe(200);
    const moveResponse = await movePageViaApi(fixture, member.token, page.id, {
      parentType: "workspace",
    });
    expect(moveResponse.statusCode).toBe(200);

    const secrets = [owner.token, member.token, OWNER_PASSWORD, MEMBER_PASSWORD];
    for (const response of [
      createdResponse,
      treeResponse,
      pageResponse,
      patchResponse,
      moveResponse,
    ]) {
      expectNoSecrets(response, secrets);
    }

    const missing = await getPage(fixture, owner.token, newId());
    expectError(missing, 404, "object_not_found", "Page not found.");
    expectNoSecrets(missing, secrets);
    const invalid = await patchPageViaApi(fixture, owner.token, page.id, {
      title: "x".repeat(2001),
    });
    expectError(invalid, 400, "validation_error", "Title must be at most 2000 characters.");
    expectNoSecrets(invalid, secrets);
    const unauthorized = await getTree(fixture, "bogus-token");
    expectError(unauthorized, 401, "unauthorized", "Authentication required.");
    expectNoSecrets(unauthorized, secrets);
  }, 20_000);

  it("trashes pages and active descendants via POST /api/pages/:pageId/trash with permissions, same-origin and errors", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const root = (await createPageViaApi(fixture, owner.token, { title: "Root" })).page;
    const child = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: root.id,
        title: "Child",
      })
    ).page;
    const grandchild = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: child.id,
        title: "Grandchild",
      })
    ).page;
    expect(
      (
        await patchPageViaApi(fixture, owner.token, root.id, {
          icon: "root-icon",
          properties: { keep: true },
        })
      ).statusCode,
    ).toBe(200);
    const beforeRoot = parsePage(await getPage(fixture, owner.token, root.id));
    const beforeDocs = await fixture.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, root.id));
    const beforeBlocks = await fixture.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, root.id));

    const anonymous = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${root.id}/trash`,
      headers: originHeaders(),
    });
    expectError(anonymous, 401, "unauthorized", "Authentication required.");
    expect((await selectPageRow(fixture, root.id))?.inTrash).toBe(false);

    const crossOrigin = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${root.id}/trash`,
      headers: { host: HOST, origin: "https://evil.example", ...cookieHeader(member.token) },
    });
    expectError(crossOrigin, 403, "restricted_resource", "Cross-origin request denied.");
    expect((await selectPageRow(fixture, root.id))?.inTrash).toBe(false);

    await delay();
    const trashedResponse = await postTrash(fixture, member.token, root.id);
    expect(trashedResponse.statusCode).toBe(200);
    const trashed = parsePage(trashedResponse);
    expect(Object.keys(trashed).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(trashed.inTrash).toBe(true);
    expect(typeof trashed.trashedAt).toBe("string");
    expect(new Date(trashed.trashedAt as string).toISOString()).toBe(trashed.trashedAt);
    expect(trashed.lastEditedBy).toBe(member.userId);
    expect(trashed.title).toEqual(beforeRoot.title);
    expect(trashed.icon).toBe("root-icon");
    expect(trashed.properties).toEqual({ keep: true });
    expectNoSecrets(trashedResponse, [OWNER_PASSWORD, MEMBER_PASSWORD, owner.token, member.token]);
    expect(trashedResponse.body).not.toContain("storageKey");
    expect(trashedResponse.body).not.toContain("storage_key");

    for (const id of [root.id, child.id, grandchild.id]) {
      const row = requireDefined(await selectPageRow(fixture, id), "trashed row");
      expect(row.inTrash).toBe(true);
      expect(row.trashedAt?.toISOString()).toBe(trashed.trashedAt);
      expect(row.lastEditedBy).toBe(member.userId);
    }
    expect(
      await fixture.database.db.select().from(documents).where(eq(documents.pageId, root.id)),
    ).toEqual(beforeDocs);
    expect(
      await fixture.database.db.select().from(blocks).where(eq(blocks.pageId, root.id)),
    ).toEqual(beforeBlocks);

    const memberReadAfterTrash = await getPage(fixture, member.token, root.id);
    expect(memberReadAfterTrash.statusCode).toBe(200);
    expect(parsePage(memberReadAfterTrash).inTrash).toBe(true);
    const memberPatchAfterTrash = await patchPageViaApi(fixture, member.token, root.id, {
      title: "After trash",
    });
    expectError(
      memberPatchAfterTrash,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    const memberRetrash = await postTrash(fixture, member.token, root.id);
    expectError(
      memberRetrash,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    const ownerRetrash = await postTrash(fixture, owner.token, root.id);
    expectError(ownerRetrash, 400, "validation_error", "Page is already in trash.");

    const other = await createOtherWorkspacePage(fixture);
    for (const pageId of [newId(), "not-a-uuid", other.page.id]) {
      const missing = await postTrash(fixture, owner.token, pageId);
      expectError(missing, 404, "object_not_found", "Page not found.");
      expect(missing.body).not.toContain(other.workspaceId);
      expect(missing.body).not.toContain("Secret cross page");
    }

    const missingOriginPage = (await createPageViaApi(fixture, owner.token, { title: "No origin" }))
      .page;
    const missingOrigin = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${missingOriginPage.id}/trash`,
      headers: { host: HOST, ...cookieHeader(member.token) },
    });
    expect(missingOrigin.statusCode).toBe(200);
    expect(parsePage(missingOrigin).inTrash).toBe(true);
  }, 30_000);

  it("restores batches, ancestors and separate trash batches via POST /api/pages/:pageId/restore", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const parent = (await createPageViaApi(fixture, owner.token, { title: "Parent" })).page;
    const child = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: parent.id,
        title: "Child",
      })
    ).page;
    const grandchild = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: child.id,
        title: "Grandchild",
      })
    ).page;
    const separate = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: child.id,
        title: "Separate",
      })
    ).page;
    const sibling = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: parent.id,
        title: "Sibling",
      })
    ).page;

    const memberActiveRestore = await postRestore(fixture, member.token, child.id);
    expectError(
      memberActiveRestore,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    const ownerActiveRestore = await postRestore(fixture, owner.token, child.id);
    expectError(ownerActiveRestore, 400, "validation_error", "Page is not in trash.");

    expect((await postTrash(fixture, owner.token, separate.id)).statusCode).toBe(200);
    await delay();
    expect((await postTrash(fixture, owner.token, child.id)).statusCode).toBe(200);
    await delay();
    expect((await postTrash(fixture, owner.token, parent.id)).statusCode).toBe(200);
    const separateBefore = requireDefined(
      await selectPageRow(fixture, separate.id),
      "separate row",
    );
    const siblingBefore = requireDefined(await selectPageRow(fixture, sibling.id), "sibling row");

    const anonymousRestore = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${child.id}/restore`,
      headers: originHeaders(),
    });
    expectError(anonymousRestore, 401, "unauthorized", "Authentication required.");
    const crossOriginRestore = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${child.id}/restore`,
      headers: { host: HOST, origin: "https://evil.example", ...cookieHeader(member.token) },
    });
    expectError(crossOriginRestore, 403, "restricted_resource", "Cross-origin request denied.");
    expect((await selectPageRow(fixture, child.id))?.inTrash).toBe(true);

    await delay();
    const restoreResponse = await postRestore(fixture, member.token, child.id);
    expect(restoreResponse.statusCode).toBe(200);
    const restored = parsePage(restoreResponse);
    expect(Object.keys(restored).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(restored.id).toBe(child.id);
    expect(restored.inTrash).toBe(false);
    expect(restored.trashedAt).toBeNull();
    expect(restored.lastEditedBy).toBe(member.userId);
    expectNoSecrets(restoreResponse, [OWNER_PASSWORD, MEMBER_PASSWORD, owner.token, member.token]);
    for (const id of [child.id, grandchild.id, parent.id]) {
      const row = requireDefined(await selectPageRow(fixture, id), "restored row");
      expect(row.inTrash).toBe(false);
      expect(row.trashedAt).toBeNull();
      expect(row.lastEditedBy).toBe(member.userId);
    }
    const separateAfter = requireDefined(await selectPageRow(fixture, separate.id), "separate row");
    expect(separateAfter.inTrash).toBe(true);
    expect(separateAfter.trashedAt?.getTime()).toBe(separateBefore.trashedAt?.getTime());
    const siblingAfter = requireDefined(await selectPageRow(fixture, sibling.id), "sibling row");
    expect(siblingAfter.inTrash).toBe(true);
    expect(siblingAfter.trashedAt?.getTime()).toBe(siblingBefore.trashedAt?.getTime());
    expect(parsePage(await getPage(fixture, member.token, parent.id)).inTrash).toBe(false);
    expect(parsePage(await getPage(fixture, member.token, child.id)).inTrash).toBe(false);

    const other = await createOtherWorkspacePage(fixture);
    for (const pageId of [newId(), "not-a-uuid", other.page.id]) {
      const missing = await postRestore(fixture, owner.token, pageId);
      expectError(missing, 404, "object_not_found", "Page not found.");
      expect(missing.body).not.toContain(other.workspaceId);
      expect(missing.body).not.toContain("Secret cross page");
    }
  }, 30_000);

  it("permanently deletes trashed pages, descendants, files and blobs via DELETE /api/pages/:pageId", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const root = (await createPageViaApi(fixture, owner.token, { title: "Root" })).page;
    const child = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: root.id,
        title: "Child",
      })
    ).page;
    const grandchild = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: child.id,
        title: "Grandchild",
      })
    ).page;
    const active = (await createPageViaApi(fixture, owner.token, { title: "Active" })).page;
    const rootFile = await uploadFileForPage(fixture, owner.token, root.id, {
      name: "root.txt",
      data: "root",
    });
    const childFile = await uploadFileForPage(fixture, owner.token, grandchild.id, {
      name: "child.txt",
      data: "child",
    });
    const workspaceFile = await uploadFileForPage(fixture, owner.token, null, {
      name: "workspace.txt",
      data: "workspace",
    });
    const filesDir = join(fixture.config.dataDir, "files");
    expect(await readdir(filesDir)).toHaveLength(3);

    const ownerActiveDelete = await deletePageViaApi(fixture, owner.token, active.id);
    expectError(
      ownerActiveDelete,
      400,
      "validation_error",
      "Only trashed pages can be permanently deleted.",
    );
    expect(await selectPageRow(fixture, active.id)).toBeDefined();

    expect((await postTrash(fixture, owner.token, root.id)).statusCode).toBe(200);
    const anonymousDelete = await fixture.app.inject({
      method: "DELETE",
      url: `/api/pages/${root.id}`,
      headers: originHeaders(),
    });
    expectError(anonymousDelete, 401, "unauthorized", "Authentication required.");
    const memberDelete = await deletePageViaApi(fixture, member.token, root.id);
    expectError(
      memberDelete,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    const crossOriginDelete = await fixture.app.inject({
      method: "DELETE",
      url: `/api/pages/${root.id}`,
      headers: { host: HOST, origin: "https://evil.example", ...cookieHeader(owner.token) },
    });
    expectError(crossOriginDelete, 403, "restricted_resource", "Cross-origin request denied.");
    expect(await selectPageRow(fixture, root.id)).toBeDefined();
    expect(await selectPageRow(fixture, child.id)).toBeDefined();

    const other = await createOtherWorkspacePage(fixture);
    for (const pageId of [newId(), "not-a-uuid", other.page.id]) {
      const missing = await deletePageViaApi(fixture, owner.token, pageId);
      expectError(missing, 404, "object_not_found", "Page not found.");
      expect(missing.body).not.toContain(other.workspaceId);
      expect(missing.body).not.toContain("Secret cross page");
    }

    const deleteResponse = await deletePageViaApi(fixture, owner.token, root.id);
    expect(deleteResponse.statusCode).toBe(200);
    const body = deleteResponse.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["deletedFileIds", "deletedPageIds", "ok", "page"]);
    expect(body.ok).toBe(true);
    const deletedPage = body.page as PageResponse;
    expect(Object.keys(deletedPage).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(deletedPage.id).toBe(root.id);
    expect(deletedPage.inTrash).toBe(true);
    expect(body.deletedPageIds).toEqual([root.id, child.id, grandchild.id]);
    const deletedFileIds = body.deletedFileIds as string[];
    expect([...deletedFileIds].sort()).toEqual([rootFile.id, childFile.id].sort());
    expectNoSecrets(deleteResponse, [OWNER_PASSWORD, MEMBER_PASSWORD, owner.token, member.token]);
    expect(deleteResponse.body).not.toContain("storageKey");
    expect(deleteResponse.body).not.toContain("storage_key");
    expect(deleteResponse.body).not.toContain(fixture.config.dataDir);

    for (const id of [root.id, child.id, grandchild.id]) {
      expect(await selectPageRow(fixture, id)).toBeUndefined();
    }
    expect(
      await fixture.database.db.select().from(documents).where(eq(documents.pageId, root.id)),
    ).toEqual([]);
    expect(
      await fixture.database.db.select().from(blocks).where(eq(blocks.pageId, grandchild.id)),
    ).toEqual([]);
    expect(await fixture.database.db.select().from(files).where(eq(files.id, rootFile.id))).toEqual(
      [],
    );
    expect(
      await fixture.database.db.select().from(files).where(eq(files.id, childFile.id)),
    ).toEqual([]);
    expect(
      await fixture.database.db.select().from(files).where(eq(files.id, workspaceFile.id)),
    ).toHaveLength(1);
    const workspaceFileGet = await getFileViaApi(fixture, owner.token, workspaceFile.id);
    expect(workspaceFileGet.statusCode).toBe(200);
    expect(workspaceFileGet.body).toBe("workspace");
    const deletedFileGet = await getFileViaApi(fixture, owner.token, rootFile.id);
    expectError(deletedFileGet, 404, "object_not_found", "File not found.");
    expect(await readdir(filesDir)).toHaveLength(1);
  }, 30_000);

  it("lists trashed pages via static GET /api/pages/trash for owner and member only", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const emptyList = await getTrashList(fixture, owner.token);
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json()).toEqual({ pages: [] });

    const active = (await createPageViaApi(fixture, owner.token, { title: "Active" })).page;
    const first = (await createPageViaApi(fixture, owner.token, { title: "First trashed" })).page;
    const second = (await createPageViaApi(fixture, owner.token, { title: "Second trashed" })).page;
    expect((await postTrash(fixture, member.token, first.id)).statusCode).toBe(200);
    await delay();
    expect((await postTrash(fixture, owner.token, second.id)).statusCode).toBe(200);
    const other = await createOtherWorkspacePage(fixture);
    await trashPage(fixture, other.page.id);

    const ownerListResponse = await getTrashList(fixture, owner.token);
    expect(ownerListResponse.statusCode).toBe(200);
    const ownerBody = ownerListResponse.json() as Record<string, unknown>;
    expect(Object.keys(ownerBody)).toEqual(["pages"]);
    const ownerPages = ownerBody.pages as PageResponse[];
    expect(ownerPages.map((page) => page.id)).toEqual([second.id, first.id]);
    for (const page of ownerPages) {
      expect(Object.keys(page).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
      expect(page.inTrash).toBe(true);
      expect(typeof page.trashedAt).toBe("string");
    }
    const memberListResponse = await getTrashList(fixture, member.token);
    expect(memberListResponse.statusCode).toBe(200);
    expect(memberListResponse.json()).toEqual(ownerListResponse.json());
    expect(ownerPages.map((page) => page.id)).not.toContain(active.id);
    expect(ownerPages.map((page) => page.id)).not.toContain(other.page.id);
    expectNoSecrets(ownerListResponse, [
      OWNER_PASSWORD,
      MEMBER_PASSWORD,
      owner.token,
      member.token,
    ]);
    expect(ownerListResponse.body).not.toContain(other.workspaceId);
    expect(ownerListResponse.body).not.toContain("Secret cross page");

    const anonymous = await fixture.app.inject({ method: "GET", url: "/api/pages/trash" });
    expectError(anonymous, 401, "unauthorized", "Authentication required.");

    const crossOriginGet = await fixture.app.inject({
      method: "GET",
      url: "/api/pages/trash",
      headers: {
        host: HOST,
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
        ...cookieHeader(owner.token),
      },
    });
    expect(crossOriginGet.statusCode).toBe(200);
    expect(crossOriginGet.json()).toEqual(ownerListResponse.json());
  }, 20_000);

  it("publishes trash, restore and delete events only after successful requests", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const root = (await createPageViaApi(fixture, owner.token, { title: "Root" })).page;
    const child = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: root.id,
        title: "Child",
      })
    ).page;
    const active = (await createPageViaApi(fixture, owner.token, { title: "Active" })).page;
    const events: PageEvent[] = [];
    const unsubscribe = fixture.app.metadataBroadcaster.subscribe(
      owner.workspaceId,
      { userId: owner.userId, workspaceId: owner.workspaceId, role: "owner" },
      (event) => {
        events.push(event);
      },
    );

    const failureResponses = [
      await postRestore(fixture, member.token, active.id),
      await postRestore(fixture, owner.token, active.id),
      await fixture.app.inject({
        method: "POST",
        url: `/api/pages/${active.id}/trash`,
        headers: originHeaders(),
      }),
      await fixture.app.inject({
        method: "POST",
        url: `/api/pages/${active.id}/trash`,
        headers: { host: HOST, origin: "https://evil.example", ...cookieHeader(owner.token) },
      }),
      await postTrash(fixture, owner.token, newId()),
      await deletePageViaApi(fixture, member.token, active.id),
      await deletePageViaApi(fixture, owner.token, active.id),
      await fixture.app.inject({
        method: "DELETE",
        url: `/api/pages/${active.id}`,
        headers: originHeaders(),
      }),
    ];
    expect(failureResponses.map((response) => response.statusCode)).toEqual([
      403, 400, 401, 403, 404, 403, 400, 401,
    ]);
    expect(events).toEqual([]);

    const trashResponse = await postTrash(fixture, member.token, root.id);
    expect(trashResponse.statusCode).toBe(200);
    expect(events).toHaveLength(1);
    const trashEvent = requireDefined(events[0], "trash event");
    expect(trashEvent.type).toBe("page.trashed");
    expect(Object.keys(trashEvent.page).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(trashEvent.page.id).toBe(root.id);
    expect(trashEvent.page.inTrash).toBe(true);
    expect(trashEvent.page.lastEditedBy).toBe(member.userId);
    const trashEventJson = JSON.stringify(trashEvent);
    for (const secret of [owner.token, member.token, OWNER_PASSWORD, MEMBER_PASSWORD]) {
      expect(trashEventJson).not.toContain(secret);
    }
    expect(trashEventJson).not.toContain("storageKey");
    events.length = 0;

    const restoreResponse = await postRestore(fixture, member.token, root.id);
    expect(restoreResponse.statusCode).toBe(200);
    expect(events).toHaveLength(1);
    const restoreEvent = requireDefined(events[0], "restore event");
    expect(restoreEvent.type).toBe("page.restored");
    expect(restoreEvent.page.id).toBe(root.id);
    expect(restoreEvent.page.inTrash).toBe(false);
    events.length = 0;

    const secondTrashResponse = await postTrash(fixture, owner.token, root.id);
    expect(secondTrashResponse.statusCode).toBe(200);
    expect(events).toHaveLength(1);
    expect(requireDefined(events[0], "second trash event").type).toBe("page.trashed");
    events.length = 0;

    const deleteResponse = await deletePageViaApi(fixture, owner.token, root.id);
    expect(deleteResponse.statusCode).toBe(200);
    expect(events).toHaveLength(1);
    const deleteEvent = requireDefined(events[0], "delete event");
    expect(deleteEvent.type).toBe("page.deleted");
    expect(Object.keys(deleteEvent.page).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(deleteEvent.page.id).toBe(root.id);
    expect(deleteEvent.page.inTrash).toBe(true);
    const deleteBody = deleteResponse.json() as { deletedPageIds: string[] };
    expect(deleteBody.deletedPageIds).toEqual([root.id, child.id]);
    expect(await selectPageRow(fixture, child.id)).toBeUndefined();
    unsubscribe();
  }, 30_000);

  it("requires authentication for GET favorites and POST favorite and writes nothing", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const page = (await createPageViaApi(fixture, owner.token, { title: "Fav" })).page;

    const anonList = await fixture.app.inject({
      method: "GET",
      url: "/api/pages/favorites",
      headers: {},
    });
    expectError(anonList, 401, "unauthorized", "Authentication required.");

    const anonPost = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${page.id}/favorite`,
      headers: originHeaders(),
      payload: { favorite: true } as InjectPayload,
    });
    expectError(anonPost, 401, "unauthorized", "Authentication required.");

    const anonBadBody = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${page.id}/favorite`,
      headers: originHeaders(),
      payload: { favorite: "yes" } as InjectPayload,
    });
    expectError(anonBadBody, 401, "unauthorized", "Authentication required.");

    const crossOrigin = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${page.id}/favorite`,
      headers: { host: HOST, origin: "https://evil.example" },
      payload: { favorite: true } as InjectPayload,
    });
    expectError(crossOrigin, 403, "restricted_resource", "Cross-origin request denied.");

    expect(await favoriteRows(fixture)).toEqual([]);
  }, 30_000);

  it("favorites idempotently, lists newest first with canonical summaries and publishes no SSE event", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const first = (await createPageViaApi(fixture, owner.token, { title: "First" })).page;
    const second = (await createPageViaApi(fixture, owner.token, { title: "Second" })).page;

    const events: PageEvent[] = [];
    const unsubscribe = fixture.app.metadataBroadcaster.subscribe(
      owner.workspaceId,
      { userId: owner.userId, workspaceId: owner.workspaceId, role: "owner" },
      (event) => {
        events.push(event);
      },
    );

    const initial = await getFavoritesList(fixture, owner.token);
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ pages: [] });

    const firstFavorite = await postFavorite(fixture, owner.token, first.id, { favorite: true });
    expect(firstFavorite.statusCode).toBe(200);
    expect(firstFavorite.json()).toEqual({ pageId: first.id, favorite: true });
    expectNoSecrets(firstFavorite, [owner.token, OWNER_PASSWORD]);

    const repeated = await postFavorite(fixture, owner.token, first.id, { favorite: true });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toEqual({ pageId: first.id, favorite: true });
    expect(await favoriteRows(fixture)).toHaveLength(1);

    await delay();
    const secondFavorite = await postFavorite(fixture, owner.token, second.id, {
      favorite: true,
    });
    expect(secondFavorite.statusCode).toBe(200);
    expect(secondFavorite.json()).toEqual({ pageId: second.id, favorite: true });
    expect(await favoriteRows(fixture)).toHaveLength(2);

    const listed = await getFavoritesList(fixture, owner.token);
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as { pages: PageResponse[] };
    expect(Object.keys(body)).toEqual(["pages"]);
    expect(body.pages.map((item) => item.id)).toEqual([second.id, first.id]);
    for (const item of body.pages) {
      expect(Object.keys(item).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    }
    expectNoSecrets(listed, [owner.token, OWNER_PASSWORD, "storageKey", "page_favorites"]);

    const removed = await postFavorite(fixture, owner.token, first.id, { favorite: false });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ pageId: first.id, favorite: false });
    expect((await favoriteRows(fixture)).map((row) => row.pageId)).toEqual([second.id]);

    const removedAgain = await postFavorite(fixture, owner.token, first.id, { favorite: false });
    expect(removedAgain.statusCode).toBe(200);
    expect(removedAgain.json()).toEqual({ pageId: first.id, favorite: false });

    const removeLast = await postFavorite(fixture, owner.token, second.id, { favorite: false });
    expect(removeLast.statusCode).toBe(200);
    expect((await getFavoritesList(fixture, owner.token)).json()).toEqual({ pages: [] });

    expect(events).toEqual([]);
    unsubscribe();
  }, 30_000);

  it("isolates favorites per user and lets members favorite active pages", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const ownerPage = (await createPageViaApi(fixture, owner.token, { title: "Owner page" })).page;
    const memberPage = (await createPageViaApi(fixture, member.token, { title: "Member page" }))
      .page;

    expect(
      (await postFavorite(fixture, owner.token, ownerPage.id, { favorite: true })).statusCode,
    ).toBe(200);
    const memberFavorite = await postFavorite(fixture, member.token, memberPage.id, {
      favorite: true,
    });
    expect(memberFavorite.statusCode).toBe(200);
    expect(memberFavorite.json()).toEqual({ pageId: memberPage.id, favorite: true });

    const ownerList = await getFavoritesList(fixture, owner.token);
    expect((ownerList.json() as { pages: PageResponse[] }).pages.map((item) => item.id)).toEqual([
      ownerPage.id,
    ]);
    const memberList = await getFavoritesList(fixture, member.token);
    expect((memberList.json() as { pages: PageResponse[] }).pages.map((item) => item.id)).toEqual([
      memberPage.id,
    ]);

    const memberUnfavorite = await postFavorite(fixture, member.token, memberPage.id, {
      favorite: false,
    });
    expect(memberUnfavorite.statusCode).toBe(200);
    expect(memberUnfavorite.json()).toEqual({ pageId: memberPage.id, favorite: false });
    expect((await getFavoritesList(fixture, member.token)).json()).toEqual({ pages: [] });
    expect((await favoriteRows(fixture)).map((row) => row.userId)).toEqual([owner.userId]);
  }, 30_000);

  it("hides trashed favorites, restores them and enforces trash permissions per role", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const active = (await createPageViaApi(fixture, owner.token, { title: "Active" })).page;
    const trashed = (await createPageViaApi(fixture, owner.token, { title: "Trashed" })).page;

    expect(
      (await postFavorite(fixture, owner.token, active.id, { favorite: true })).statusCode,
    ).toBe(200);
    expect(
      (await postFavorite(fixture, member.token, active.id, { favorite: true })).statusCode,
    ).toBe(200);

    const trashResponse = await postTrash(fixture, owner.token, active.id);
    expect(trashResponse.statusCode).toBe(200);
    for (const token of [owner.token, member.token]) {
      expect((await getFavoritesList(fixture, token)).json()).toEqual({ pages: [] });
    }

    const restoreResponse = await postRestore(fixture, owner.token, active.id);
    expect(restoreResponse.statusCode).toBe(200);
    for (const token of [owner.token, member.token]) {
      const listed = await getFavoritesList(fixture, token);
      expect((listed.json() as { pages: PageResponse[] }).pages.map((item) => item.id)).toEqual([
        active.id,
      ]);
    }

    await postTrash(fixture, owner.token, trashed.id);
    const rowsBefore = (await favoriteRows(fixture)).length;
    const memberFavoriteTrashed = await postFavorite(fixture, member.token, trashed.id, {
      favorite: true,
    });
    expectError(
      memberFavoriteTrashed,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    const memberUnfavoriteTrashed = await postFavorite(fixture, member.token, trashed.id, {
      favorite: false,
    });
    expectError(
      memberUnfavoriteTrashed,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    expect(await favoriteRows(fixture)).toHaveLength(rowsBefore);

    const ownerFavoriteTrashed = await postFavorite(fixture, owner.token, trashed.id, {
      favorite: true,
    });
    expect(ownerFavoriteTrashed.statusCode).toBe(200);
    expect(ownerFavoriteTrashed.json()).toEqual({ pageId: trashed.id, favorite: true });
    const ownerList = await getFavoritesList(fixture, owner.token);
    expect(
      (ownerList.json() as { pages: PageResponse[] }).pages.map((item) => item.id),
    ).not.toContain(trashed.id);

    const memberUnfavoriteOwnerTrashed = await postFavorite(fixture, member.token, trashed.id, {
      favorite: false,
    });
    expectError(
      memberUnfavoriteOwnerTrashed,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    expect(
      (await favoriteRows(fixture)).some(
        (row) => row.userId === owner.userId && row.pageId === trashed.id,
      ),
    ).toBe(true);
  }, 30_000);

  it("validates favorite bodies, enforces origin and maps not-found and cross-workspace errors", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const page = (await createPageViaApi(fixture, owner.token, { title: "Favorite target" })).page;
    const beforeRows = await favoriteRows(fixture);

    const missingBody = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${page.id}/favorite`,
      headers: authHeaders(owner.token),
    });
    expectError(missingBody, 400, "validation_error", "Invalid request body.");

    const badPayloads: unknown[] = [
      "[]",
      '"text"',
      "42",
      "true",
      "null",
      JSON.stringify({ favorite: "yes" }),
      JSON.stringify({ favorite: true, extra: 1 }),
      JSON.stringify({}),
      JSON.stringify({ favorite: null }),
    ];
    for (const payload of badPayloads) {
      const response = await fixture.app.inject({
        method: "POST",
        url: `/api/pages/${page.id}/favorite`,
        headers: { ...authHeaders(owner.token), "content-type": "application/json" },
        payload: payload as string,
      });
      expectError(response, 400, "validation_error", "Invalid request body.");
    }

    const malformed = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${page.id}/favorite`,
      headers: { ...authHeaders(owner.token), "content-type": "application/json" },
      payload: '{"favorite":',
    });
    expectError(malformed, 400, "invalid_json", "The request body is not valid JSON.");
    expect(malformed.body).not.toContain("SyntaxError");
    expect(malformed.body).not.toContain("Unexpected");
    expect(malformed.body).not.toContain("stack");

    for (const headers of [
      { host: HOST, origin: "https://evil.example" },
      { host: HOST, origin: "http://localhost:9999" },
      { host: HOST, origin: "null" },
      { host: HOST, origin: "not a url" },
    ]) {
      const response = await postFavorite(
        fixture,
        owner.token,
        page.id,
        { favorite: true },
        { ...headers, ...cookieHeader(owner.token) },
      );
      expectError(response, 403, "restricted_resource", "Cross-origin request denied.");
    }

    const matchingOrigin = await postFavorite(
      fixture,
      owner.token,
      page.id,
      { favorite: true },
      { ...authHeaders(owner.token), "sec-fetch-site": "same-origin" },
    );
    expect(matchingOrigin.statusCode).toBe(200);
    expect(matchingOrigin.json()).toEqual({ pageId: page.id, favorite: true });
    await postFavorite(fixture, owner.token, page.id, { favorite: false });

    const crossOriginGet = await fixture.app.inject({
      method: "GET",
      url: "/api/pages/favorites",
      headers: {
        host: HOST,
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
        ...cookieHeader(owner.token),
      },
    });
    expect(crossOriginGet.statusCode).toBe(200);

    for (const badId of ["not-a-uuid", "short", newId()]) {
      const response = await postFavorite(fixture, owner.token, badId, { favorite: true });
      expectError(response, 404, "object_not_found", "Page not found.");
      expect(response.body).not.toContain("sqlstate");
      expect(response.body).not.toContain("syntax error");
    }

    const other = await createOtherWorkspacePage(fixture);
    const crossWorkspace = await postFavorite(fixture, owner.token, other.page.id, {
      favorite: true,
    });
    expectError(crossWorkspace, 404, "object_not_found", "Page not found.");
    expect(crossWorkspace.body).not.toContain(other.workspaceId);
    expect(crossWorkspace.body).not.toContain("Secret cross page");
    expect(await favoriteRows(fixture)).toHaveLength(beforeRows.length);
  }, 30_000);

  it("duplicates pages for owners and members with new ids, fresh block ids and an untouched source", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const created = (await createPageViaApi(fixture, owner.token, { title: "Original" })).page;
    const patched = await patchPageViaApi(fixture, owner.token, created.id, {
      title: "Source page",
      icon: { type: "emoji", emoji: "📄" },
      cover: { type: "file", fileId: "file-1", url: "/api/files/file-1" },
      properties: { custom: "keep", nested: { list: [1, null, "x"] } },
    });
    expect(patched.statusCode).toBe(200);
    const source = parsePage(patched);

    const sourceBlocks: EditorPartialBlock[] = [
      {
        id: duplicateBlockId(1),
        type: "callout",
        props: { icon: "⚠️" },
        content: "Remember this",
        children: [
          {
            id: duplicateBlockId(2),
            type: "paragraph",
            props: {},
            content: "child text",
            children: [],
          },
        ],
      },
      {
        id: duplicateBlockId(3),
        type: "paragraph",
        props: {},
        content: "after",
        children: [],
      },
    ];
    const sourceDoc = blocksToYDoc(sourceBlocks);
    try {
      await saveDocument(fixture.database.db, source.id, sourceDoc);
    } finally {
      sourceDoc.destroy();
    }

    const sourceRowBefore = requireDefined(await selectPageRow(fixture, source.id), "source row");
    const sourceDocRows = await fixture.database.db
      .select()
      .from(documents)
      .where(eq(documents.pageId, source.id));
    expect(sourceDocRows).toHaveLength(1);
    const sourceDocBefore = requireDefined(sourceDocRows[0], "source document");
    const sourceBlocksBefore = await fixture.database.db
      .select()
      .from(blocks)
      .where(eq(blocks.pageId, source.id));
    expect(sourceBlocksBefore).toHaveLength(3);
    expect(blockIds(decodeBlocks(sourceDocBefore.state))).toEqual([
      duplicateBlockId(1),
      duplicateBlockId(2),
      duplicateBlockId(3),
    ]);

    const ownerResponse = await postDuplicate(fixture, owner.token, source.id);
    expect(ownerResponse.statusCode).toBe(201);
    expectNoSecrets(ownerResponse, [owner.token, member.token, OWNER_PASSWORD, MEMBER_PASSWORD]);
    const ownerCopy = parsePage(ownerResponse);
    expect(Object.keys(ownerCopy).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(ownerCopy.id).toMatch(UUID_V4_PATTERN);
    expect(ownerCopy.id).not.toBe(source.id);
    expect(ownerCopy.workspaceId).toBe(owner.workspaceId);
    expect(ownerCopy.parentType).toBe("workspace");
    expect(ownerCopy.parentId).toBeNull();
    expect(ownerCopy.position > source.position).toBe(true);
    expect(ownerCopy.title).toEqual(source.title);
    expect(ownerCopy.icon).toEqual(source.icon);
    expect(ownerCopy.cover).toEqual(source.cover);
    expect(ownerCopy.properties).toEqual(source.properties);
    expect(ownerCopy.inTrash).toBe(false);
    expect(ownerCopy.trashedAt).toBeNull();
    expect(ownerCopy.createdBy).toBe(owner.userId);
    expect(ownerCopy.lastEditedBy).toBe(owner.userId);
    expect(ownerCopy.createdAt).toBe(ownerCopy.lastEditedAt);

    const memberResponse = await postDuplicate(fixture, member.token, source.id);
    expect(memberResponse.statusCode).toBe(201);
    expectNoSecrets(memberResponse, [owner.token, member.token, OWNER_PASSWORD, MEMBER_PASSWORD]);
    const memberCopy = parsePage(memberResponse);
    expect(memberCopy.id).not.toBe(source.id);
    expect(memberCopy.id).not.toBe(ownerCopy.id);
    expect(memberCopy.title).toEqual(source.title);
    expect(memberCopy.icon).toEqual(source.icon);
    expect(memberCopy.cover).toEqual(source.cover);
    expect(memberCopy.properties).toEqual(source.properties);
    expect(memberCopy.createdBy).toBe(member.userId);
    expect(memberCopy.lastEditedBy).toBe(member.userId);

    expect(await selectPageRow(fixture, source.id)).toEqual(sourceRowBefore);
    expect(
      await fixture.database.db.select().from(documents).where(eq(documents.pageId, source.id)),
    ).toEqual([sourceDocBefore]);
    expect(
      await fixture.database.db.select().from(blocks).where(eq(blocks.pageId, source.id)),
    ).toEqual(sourceBlocksBefore);

    const sourceDecoded = decodeBlocks(sourceDocBefore.state);
    const sourceIds = blockIds(sourceDecoded);
    for (const [copy, actor] of [
      [ownerCopy, owner],
      [memberCopy, member],
    ] as const) {
      const docRows = await fixture.database.db
        .select()
        .from(documents)
        .where(eq(documents.pageId, copy.id));
      expect(docRows).toHaveLength(1);
      const copyDoc = requireDefined(docRows[0], "duplicated document");
      expect(Buffer.from(copyDoc.state).equals(Buffer.from(sourceDocBefore.state))).toBe(false);
      const decodedCopy = decodeBlocks(copyDoc.state);
      expect(blockStructure(decodedCopy)).toEqual(blockStructure(sourceDecoded));
      const copiedIds = blockIds(decodedCopy);
      expect(copiedIds).toHaveLength(sourceIds.length);
      expect(new Set(copiedIds).size).toBe(copiedIds.length);
      for (const id of copiedIds) {
        expect(id).toMatch(UUID_V4_PATTERN);
        expect(sourceIds).not.toContain(id);
      }

      const copyBlocks = await fixture.database.db
        .select()
        .from(blocks)
        .where(eq(blocks.pageId, copy.id));
      expect(copyBlocks).toHaveLength(3);
      const storedProjection = copyBlocks
        .map((row) => ({
          id: row.id,
          parentBlockId: row.parentBlockId,
          position: row.position,
          type: row.type,
          data: row.data,
          plainText: row.plainText,
          hasChildren: row.hasChildren,
        }))
        .sort((left, right) => left.id.localeCompare(right.id));
      const projectedDocument = projectState(copyDoc.state)
        .map((row) => ({
          id: row.id,
          parentBlockId: row.parentBlockId,
          position: row.position,
          type: row.type,
          data: row.data,
          plainText: row.plainText,
          hasChildren: row.hasChildren,
        }))
        .sort((left, right) => left.id.localeCompare(right.id));
      expect(storedProjection).toEqual(projectedDocument);
      expect(copyBlocks.map((row) => row.id).sort()).toEqual([...copiedIds].sort());
      for (const row of copyBlocks) {
        expect(row.createdBy).toBe(actor.userId);
        expect(row.lastEditedBy).toBe(actor.userId);
        expect(row.createdAt.toISOString()).toBe(copy.createdAt);
        expect(row.lastEditedAt.toISOString()).toBe(copy.createdAt);
      }
    }
  }, 30_000);

  it("keeps nested parents and orders duplicated pages immediately after the source in the tree", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const root1 = (await createPageViaApi(fixture, owner.token, { title: "Root one" })).page;
    const root2 = (await createPageViaApi(fixture, owner.token, { title: "Root two" })).page;
    const child1 = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: root1.id,
        title: "Child one",
      })
    ).page;
    const child2 = (
      await createPageViaApi(fixture, owner.token, {
        parentType: "page",
        parentId: root1.id,
        title: "Child two",
      })
    ).page;

    const childResponse = await postDuplicate(fixture, member.token, child1.id);
    expect(childResponse.statusCode).toBe(201);
    const childCopy = parsePage(childResponse);
    expect(childCopy.parentType).toBe("page");
    expect(childCopy.parentId).toBe(root1.id);
    expect(child1.position < childCopy.position).toBe(true);
    expect(childCopy.position < child2.position).toBe(true);

    const rootResponse = await postDuplicate(fixture, owner.token, root1.id);
    expect(rootResponse.statusCode).toBe(201);
    const rootCopy = parsePage(rootResponse);
    expect(rootCopy.parentType).toBe("workspace");
    expect(rootCopy.parentId).toBeNull();
    expect(root1.position < rootCopy.position).toBe(true);
    expect(rootCopy.position < root2.position).toBe(true);

    const tree = parseTree(await getTree(fixture, owner.token));
    expect(tree.map((node) => node.id)).toEqual([root1.id, rootCopy.id, root2.id]);
    const rootNode = requireDefined(tree[0], "root node");
    expect(rootNode.children.map((node) => node.id)).toEqual([child1.id, childCopy.id, child2.id]);
  }, 30_000);

  it("enforces auth and origin, maps trashed and missing errors and publishes page.created only on success", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const active = (await createPageViaApi(fixture, owner.token, { title: "Active" })).page;
    const trashed = (await createPageViaApi(fixture, owner.token, { title: "Trashed" })).page;
    const trashResponse = await postTrash(fixture, owner.token, trashed.id);
    expect(trashResponse.statusCode).toBe(200);
    const other = await createOtherWorkspacePage(fixture);

    const events: PageEvent[] = [];
    const unsubscribe = fixture.app.metadataBroadcaster.subscribe(
      owner.workspaceId,
      { userId: owner.userId, workspaceId: owner.workspaceId, role: "owner" },
      (event) => {
        events.push(event);
      },
    );

    const rowsBeforeFailures = await pageRows(fixture);
    const anonymous = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${active.id}/duplicate`,
      headers: originHeaders(),
    });
    expectError(anonymous, 401, "unauthorized", "Authentication required.");

    const crossOrigin = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${active.id}/duplicate`,
      headers: {
        host: HOST,
        origin: "https://evil.example",
        ...cookieHeader(owner.token),
      },
    });
    expectError(crossOrigin, 403, "restricted_resource", "Cross-origin request denied.");

    const crossWorkspace = await postDuplicate(fixture, owner.token, other.page.id);
    expectError(crossWorkspace, 404, "object_not_found", "Page not found.");
    expect(crossWorkspace.body).not.toContain(other.workspaceId);
    expect(crossWorkspace.body).not.toContain("Secret cross page");
    expectNoSecrets(crossWorkspace, [owner.token, member.token, OWNER_PASSWORD, MEMBER_PASSWORD]);

    for (const badId of [newId(), "not-a-uuid"]) {
      const missing = await postDuplicate(fixture, owner.token, badId);
      expectError(missing, 404, "object_not_found", "Page not found.");
    }

    const trashedResponse = await postDuplicate(fixture, owner.token, trashed.id);
    expectError(trashedResponse, 400, "validation_error", "Trashed pages cannot be duplicated.");
    expect(events).toEqual([]);
    expect(await pageRows(fixture)).toHaveLength(rowsBeforeFailures.length);

    const success = await fixture.app.inject({
      method: "POST",
      url: `/api/pages/${active.id}/duplicate`,
      headers: { ...authHeaders(owner.token), "sec-fetch-site": "same-origin" },
    });
    expect(success.statusCode).toBe(201);
    expectNoSecrets(success, [owner.token, member.token, OWNER_PASSWORD, MEMBER_PASSWORD]);
    const copy = parsePage(success);
    expect(copy.id).toMatch(UUID_V4_PATTERN);
    expect(copy.id).not.toBe(active.id);
    expect(copy.createdBy).toBe(owner.userId);
    expect(copy.lastEditedBy).toBe(owner.userId);
    expect(events).toHaveLength(1);
    const event = requireDefined(events[0], "duplicate event");
    expect(event.type).toBe("page.created");
    expect(Object.keys(event.page).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(event.page.id).toBe(copy.id);
    expect(event.page.workspaceId).toBe(copy.workspaceId);
    expect(event.page.parentType).toBe(copy.parentType);
    expect(event.page.parentId).toBe(copy.parentId);
    expect(event.page.position).toBe(copy.position);
    expect(event.page.title).toEqual(copy.title);
    expect(event.page.icon).toEqual(copy.icon);
    expect(event.page.cover).toEqual(copy.cover);
    expect(event.page.properties).toEqual(copy.properties);
    expect(event.page.inTrash).toBe(false);
    expect(event.page.trashedAt).toBeNull();
    expect(event.page.createdBy).toBe(owner.userId);
    expect(event.page.lastEditedBy).toBe(owner.userId);
    const eventJson = JSON.stringify(event);
    for (const secret of [owner.token, member.token, OWNER_PASSWORD, MEMBER_PASSWORD]) {
      expect(eventJson).not.toContain(secret);
    }
    expect(eventJson).not.toContain("state");

    const failureAfterSuccess = await postDuplicate(fixture, owner.token, trashed.id);
    expectError(
      failureAfterSuccess,
      400,
      "validation_error",
      "Trashed pages cannot be duplicated.",
    );
    expect(events).toHaveLength(1);
    unsubscribe();
  }, 30_000);
});
