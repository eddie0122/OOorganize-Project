import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fractionalIndexBetween, MAX_FILE_BYTES, newId } from "@ooorganize/core";
import { files, pages, workspaces } from "@ooorganize/db/schema";
import { SESSION_COOKIE_NAME } from "@ooorganize/server";
import { eq } from "drizzle-orm";
import type { InjectOptions } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AppFixture, AppFixtureOptions } from "./helpers.js";
import { createAppFixture, INDEX_HTML, UUID_V4_PATTERN } from "./helpers.js";

type InjectPayload = NonNullable<InjectOptions["payload"]>;

interface ApiResponse {
  readonly statusCode: number;
  readonly headers: unknown;
  readonly body: string;
  readonly rawPayload: Buffer;
  json(): unknown;
}

interface FileSummaryResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly pageId: string | null;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly checksum: string;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PageResponse {
  readonly id: string;
  readonly workspaceId: string;
}

const OWNER_EMAIL = "owner@example.com";
const OWNER_PASSWORD = "correct-horse-battery-staple";
const MEMBER_EMAIL = "member@example.com";
const MEMBER_PASSWORD = "member-secret-password";
const HOST = "localhost:7788";
const ORIGIN = `http://${HOST}`;
const STANDARD_ERROR_KEYS = ["code", "message", "object", "request_id", "status"];
const SORTED_FILE_SUMMARY_KEYS = [
  "id",
  "workspaceId",
  "pageId",
  "name",
  "mimeType",
  "sizeBytes",
  "checksum",
  "createdBy",
  "createdAt",
  "updatedAt",
].sort();
const INLINE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "video/mp4",
  "video/webm",
  "text/plain",
];
const NON_INLINE_TYPES = [
  "text/html",
  "image/svg+xml",
  "application/javascript",
  "application/xhtml+xml",
  "application/xml",
  "application/x-thing",
];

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

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function responseHeader(response: Pick<ApiResponse, "headers">, name: string): string | undefined {
  const headers = response.headers as Record<string, unknown> | undefined;
  const value = headers?.[name.toLowerCase()];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    return value[0];
  }
  return undefined;
}

function setCookieHeader(response: Pick<ApiResponse, "headers">): string | undefined {
  return responseHeader(response, "set-cookie");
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

function expectNoSecrets(response: ApiResponse, secrets: readonly string[] = []): void {
  for (const secret of secrets) {
    if (secret.length > 0) {
      expect(response.body).not.toContain(secret);
    }
  }
  expect(response.body).not.toContain("scrypt$");
  expect(response.body).not.toContain("storageKey");
  expect(response.body).not.toContain("storage_key");
  const lower = response.body.toLowerCase();
  expect(lower).not.toContain("passwordhash");
  expect(lower).not.toContain("password_hash");
  expect(lower).not.toContain("tokenhash");
  expect(lower).not.toContain("token_hash");
  expect(lower).not.toContain("sqlstate");
  expect(lower).not.toContain("syntax error");
  expect(lower).not.toContain("stack trace");
  expect(lower).not.toContain("node_modules");
  expect(response.body).not.toMatch(/\n\s+at /);
}

async function createOwner(
  fixture: AppFixture,
): Promise<{ token: string; userId: string; workspaceId: string }> {
  const response = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/setup",
    headers: { host: HOST },
    payload: {
      email: OWNER_EMAIL,
      name: "Owner",
      password: OWNER_PASSWORD,
      workspaceName: "Acme",
    } as InjectPayload,
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as {
    user: { id: string };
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
): Promise<{ token: string; userId: string; workspaceId: string }> {
  const created = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/accounts",
    headers: authHeaders(ownerToken),
    payload: {
      email: MEMBER_EMAIL,
      name: "Member",
      password: MEMBER_PASSWORD,
    } as InjectPayload,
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
    payload: { email: MEMBER_EMAIL, password: MEMBER_PASSWORD } as InjectPayload,
  });
  expect(signIn.statusCode).toBe(200);
  return {
    token: sessionToken(signIn),
    userId: createdBody.user.id,
    workspaceId: createdBody.membership.workspaceId,
  };
}

async function createPageViaApi(
  fixture: AppFixture,
  token: string,
  payload: Record<string, unknown> = {},
): Promise<PageResponse> {
  const response = await fixture.app.inject({
    method: "POST",
    url: "/api/pages",
    headers: authHeaders(token),
    payload,
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as { page: PageResponse };
  return body.page;
}

interface UploadOptions {
  readonly name: string;
  readonly pageId?: string;
  readonly mimeType?: string;
  readonly data: Buffer | string;
  readonly headers?: Record<string, string>;
}

async function uploadFile(
  fixture: AppFixture,
  token: string | null,
  options: UploadOptions,
): Promise<ApiResponse> {
  const params = new URLSearchParams();
  params.set("name", options.name);
  if (options.pageId !== undefined) {
    params.set("pageId", options.pageId);
  }
  const base = token === null ? originHeaders() : authHeaders(token);
  const headers: Record<string, string> = { ...base };
  if (options.mimeType !== undefined) {
    headers["content-type"] = options.mimeType;
  }
  Object.assign(headers, options.headers ?? {});
  return fixture.app.inject({
    method: "POST",
    url: `/api/files?${params.toString()}`,
    headers,
    payload: options.data,
  });
}

async function postRawUpload(
  fixture: AppFixture,
  token: string,
  options: {
    readonly url: string;
    readonly headers?: Record<string, string>;
    readonly payload?: Buffer | string;
  },
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "POST",
    url: options.url,
    headers: {
      ...authHeaders(token),
      ...options.headers,
    },
    ...(options.payload !== undefined ? { payload: options.payload } : {}),
  });
}

function parseUploadedFile(response: ApiResponse): FileSummaryResponse {
  expect(response.statusCode).toBe(201);
  const body = response.json() as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(["file"]);
  return body.file as FileSummaryResponse;
}

async function downloadFile(
  fixture: AppFixture,
  token: string | null,
  fileId: string,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  return fixture.app.inject({
    method: "GET",
    url: `/api/files/${fileId}`,
    headers: {
      ...(token === null ? {} : cookieHeader(token)),
      ...headers,
    },
  });
}

async function fileRows(fixture: AppFixture): Promise<Array<typeof files.$inferSelect>> {
  return fixture.database.db.select().from(files);
}

async function selectFileRow(
  fixture: AppFixture,
  fileId: string,
): Promise<typeof files.$inferSelect | undefined> {
  const [row] = await fixture.database.db.select().from(files).where(eq(files.id, fileId));
  return row;
}

async function storedFileNames(fixture: AppFixture): Promise<string[]> {
  try {
    return await readdir(join(fixture.root, "files"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function storedFileBytes(fixture: AppFixture, storageKey: string): Promise<Buffer> {
  return readFile(join(fixture.root, "files", storageKey));
}

async function expectNoFileWrites(fixture: AppFixture): Promise<void> {
  expect(await fileRows(fixture)).toEqual([]);
  expect(await storedFileNames(fixture)).toEqual([]);
}

async function insertRawPage(
  fixture: AppFixture,
  workspaceId: string,
  overrides: Partial<typeof pages.$inferInsert> = {},
): Promise<typeof pages.$inferSelect> {
  const now = new Date();
  const parentType = overrides.parentType ?? "workspace";
  const [row] = await fixture.database.db
    .insert(pages)
    .values({
      id: newId(),
      workspaceId,
      parentType,
      parentId: parentType === "workspace" ? null : newId(),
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
): Promise<{ workspaceId: string; pageId: string; title: string }> {
  const [workspace] = await fixture.database.db
    .insert(workspaces)
    .values({ name: "Other workspace" })
    .returning();
  const workspaceId = requireDefined(workspace, "other workspace").id;
  const title = [{ type: "text", text: { content: "Secret cross page", link: null } }];
  const page = await insertRawPage(fixture, workspaceId, { title });
  return { workspaceId, pageId: page.id, title: "Secret cross page" };
}

async function insertOtherWorkspaceFile(fixture: AppFixture): Promise<{
  workspaceId: string;
  fileId: string;
  storageKey: string;
  name: string;
  data: Buffer;
}> {
  const [workspace] = await fixture.database.db
    .insert(workspaces)
    .values({ name: "Other workspace" })
    .returning();
  const workspaceId = requireDefined(workspace, "other workspace").id;
  const fileId = newId();
  const storageKey = newId();
  const data = Buffer.from("TOP SECRET OTHER WORKSPACE BYTES", "utf8");
  const name = "Secret cross-workspace file.txt";
  const now = new Date();
  await mkdir(join(fixture.root, "files"), { recursive: true });
  await writeFile(join(fixture.root, "files", storageKey), data);
  await fixture.database.db.insert(files).values({
    id: fileId,
    workspaceId,
    pageId: null,
    createdBy: null,
    name,
    storageKey,
    mimeType: "text/plain",
    sizeBytes: data.length,
    checksum: sha256(data),
    createdAt: now,
    updatedAt: now,
  });
  return { workspaceId, fileId, storageKey, name, data };
}

async function trashPage(fixture: AppFixture, pageId: string): Promise<void> {
  await fixture.database.db
    .update(pages)
    .set({ inTrash: true, trashedAt: new Date() })
    .where(eq(pages.id, pageId));
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

function expectedDisposition(kind: "inline" | "attachment", name: string): string {
  return `${kind}; filename*=UTF-8''${encodeRfc5987(name)}`;
}

describe("file routes", () => {
  let fixture: AppFixture | undefined;

  afterEach(async () => {
    await fixture?.cleanup();
    fixture = undefined;
  });

  it("uploads and downloads files with safe metadata, disk bytes and headers", async () => {
    fixture = await createAuthFixture();
    expect(await fileRows(fixture)).toEqual([]);
    expect(await storedFileNames(fixture)).toEqual([]);

    const owner = await createOwner(fixture);
    const page = await createPageViaApi(fixture, owner.token, { title: "Files page" });
    const data = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03, 0xff,
    ]);
    const name = "보고서 최종.png";
    const uploaded = await uploadFile(fixture, owner.token, {
      name,
      pageId: page.id,
      mimeType: "image/png; charset=binary",
      data,
    });
    const file = parseUploadedFile(uploaded);
    expect(Object.keys(file).sort()).toEqual(SORTED_FILE_SUMMARY_KEYS);
    expect(file.id).toMatch(UUID_V4_PATTERN);
    expect(file.workspaceId).toBe(owner.workspaceId);
    expect(file.pageId).toBe(page.id);
    expect(file.name).toBe(name);
    expect(file.mimeType).toBe("image/png");
    expect(file.sizeBytes).toBe(data.length);
    expect(file.checksum).toBe(sha256(data));
    expect(file.createdBy).toBe(owner.userId);
    expect(Number.isNaN(Date.parse(file.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(file.updatedAt))).toBe(false);
    expectNoSecrets(uploaded, [owner.token, OWNER_PASSWORD, fixture.root, "files"]);
    expect(responseHeader(uploaded, "cache-control")).toBe("no-store");

    const rows = await fileRows(fixture);
    expect(rows).toHaveLength(1);
    const row = requireDefined(rows[0], "file row");
    expect(row.id).toBe(file.id);
    expect(row.workspaceId).toBe(owner.workspaceId);
    expect(row.pageId).toBe(page.id);
    expect(row.name).toBe(name);
    expect(row.mimeType).toBe("image/png");
    expect(row.sizeBytes).toBe(data.length);
    expect(row.checksum).toBe(file.checksum);
    expect(row.createdBy).toBe(owner.userId);
    expect(row.storageKey).toMatch(UUID_V4_PATTERN);
    expect(row.storageKey).not.toBe(row.id);
    expect(await storedFileNames(fixture)).toEqual([row.storageKey]);
    expect(await storedFileBytes(fixture, row.storageKey)).toEqual(data);

    const downloaded = await downloadFile(fixture, owner.token, file.id);
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.rawPayload).toEqual(data);
    expect(responseHeader(downloaded, "content-type")).toBe("image/png");
    expect(responseHeader(downloaded, "content-length")).toBe(String(data.length));
    expect(responseHeader(downloaded, "x-content-type-options")).toBe("nosniff");
    expect(responseHeader(downloaded, "content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(responseHeader(downloaded, "cache-control")).toBe("private, no-store");
    expect(responseHeader(downloaded, "content-disposition")).toBe(
      expectedDisposition("inline", name),
    );
  }, 30_000);

  it("allows member and owner uploads and downloads with and without a page", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const page = await createPageViaApi(fixture, owner.token, { title: "Shared page" });

    const workspaceData = Buffer.from("member workspace notes", "utf8");
    const workspaceUpload = await uploadFile(fixture, member.token, {
      name: "member-notes.txt",
      mimeType: "text/plain; charset=utf-8",
      data: workspaceData,
    });
    const workspaceFile = parseUploadedFile(workspaceUpload);
    expect(workspaceFile.workspaceId).toBe(owner.workspaceId);
    expect(workspaceFile.pageId).toBeNull();
    expect(workspaceFile.createdBy).toBe(member.userId);
    expect(workspaceFile.mimeType).toBe("text/plain");
    const memberRead = await downloadFile(fixture, member.token, workspaceFile.id);
    expect(memberRead.statusCode).toBe(200);
    expect(memberRead.rawPayload).toEqual(workspaceData);

    const memberPageData = Buffer.from("member page file", "utf8");
    const memberPageUpload = await uploadFile(fixture, member.token, {
      name: "member-page.txt",
      pageId: page.id,
      mimeType: "text/plain",
      data: memberPageData,
    });
    const memberPageFile = parseUploadedFile(memberPageUpload);
    expect(memberPageFile.pageId).toBe(page.id);
    expect(memberPageFile.createdBy).toBe(member.userId);
    const ownerRead = await downloadFile(fixture, owner.token, memberPageFile.id);
    expect(ownerRead.statusCode).toBe(200);
    expect(ownerRead.rawPayload).toEqual(memberPageData);

    const ownerData = Buffer.from([1, 2, 3, 4, 5]);
    const ownerUpload = await uploadFile(fixture, owner.token, {
      name: "owner-page.png",
      pageId: page.id,
      mimeType: "image/png",
      data: ownerData,
    });
    const ownerFile = parseUploadedFile(ownerUpload);
    expect(ownerFile.createdBy).toBe(owner.userId);
    const memberReadOwner = await downloadFile(fixture, member.token, ownerFile.id);
    expect(memberReadOwner.statusCode).toBe(200);
    expect(memberReadOwner.rawPayload).toEqual(ownerData);
  }, 30_000);

  it("requires auth, hides cross-workspace files and exposes no public file URLs", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const data = Buffer.from("private bytes", "utf8");
    const anonymousUpload = await uploadFile(fixture, null, {
      name: "anonymous.txt",
      mimeType: "text/plain",
      data,
    });
    expectError(anonymousUpload, 401, "unauthorized", "Authentication required.");
    await expectNoFileWrites(fixture);

    const uploaded = await uploadFile(fixture, owner.token, {
      name: "private.txt",
      mimeType: "text/plain",
      data,
    });
    const file = parseUploadedFile(uploaded);
    const row = requireDefined(await selectFileRow(fixture, file.id), "stored file row");

    for (const headers of [{}, cookieHeader("bogus-token")]) {
      const get = await fixture.app.inject({
        method: "GET",
        url: `/api/files/${file.id}`,
        headers,
      });
      expectError(get, 401, "unauthorized", "Authentication required.");
    }
    const bogusPost = await uploadFile(fixture, "bogus-token", {
      name: "bogus.txt",
      mimeType: "text/plain",
      data,
    });
    expectError(bogusPost, 401, "unauthorized", "Authentication required.");

    for (const fileId of ["not-a-uuid", newId()]) {
      const missing = await downloadFile(fixture, owner.token, fileId);
      expectError(missing, 404, "object_not_found", "File not found.");
    }

    const other = await insertOtherWorkspaceFile(fixture);
    for (const token of [owner.token, member.token]) {
      const cross = await downloadFile(fixture, token, other.fileId);
      expectError(cross, 404, "object_not_found", "File not found.");
      expectNoSecrets(cross, [
        fixture.root,
        other.storageKey,
        other.name,
        other.workspaceId,
        owner.token,
        member.token,
        OWNER_PASSWORD,
        MEMBER_PASSWORD,
      ]);
    }

    const apiList = await fixture.app.inject({
      method: "GET",
      url: "/api/files",
      headers: { ...cookieHeader(owner.token) },
    });
    expect(apiList.statusCode).toBe(404);
    expect(apiList.json()).toMatchObject({ object: "error", code: "object_not_found" });
    expect(apiList.body).not.toContain("private bytes");

    const v1 = await fixture.app.inject({
      method: "GET",
      url: `/v1/files/${file.id}`,
      headers: { ...cookieHeader(owner.token) },
    });
    expect(v1.statusCode).toBe(404);
    expect(v1.json()).toMatchObject({ object: "error", code: "object_not_found" });
    expect(v1.rawPayload.includes(data)).toBe(false);

    const direct = await fixture.app.inject({
      method: "GET",
      url: `/files/${row.storageKey}`,
    });
    expect(direct.statusCode).toBe(200);
    expect(direct.body).toBe(INDEX_HTML);
    expect(direct.rawPayload.equals(data)).toBe(false);
  }, 30_000);

  it("rejects invalid queries and non-byte bodies without writing files", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const validBody = Buffer.from([1, 2, 3]);

    const badQueryUrls = [
      "/api/files",
      "/api/files?name=",
      "/api/files?name=%20%20",
      "/api/files?name=a&name=b",
      "/api/files?name=a&pageId=",
      "/api/files?name=a&pageId=p1&pageId=p2",
      "/api/files?name=a&extra=1",
    ];
    for (const url of badQueryUrls) {
      const response = await postRawUpload(fixture, owner.token, {
        url,
        headers: { "content-type": "image/png" },
        payload: validBody,
      });
      expectError(response, 400, "validation_error", "Invalid upload request.");
    }

    for (const payload of ['{"name":"a"}', "[]", '"text"', "42", "true", "null"]) {
      const response = await postRawUpload(fixture, owner.token, {
        url: "/api/files?name=a.png",
        headers: { "content-type": "application/json" },
        payload,
      });
      expectError(response, 400, "validation_error", "Invalid request body.");
    }

    const noBody = await postRawUpload(fixture, owner.token, {
      url: "/api/files?name=empty.png",
    });
    expectError(noBody, 400, "validation_error", "Invalid request body.");

    const invalidMediaType = await postRawUpload(fixture, owner.token, {
      url: "/api/files?name=invalid.png",
      headers: { "content-type": "not-a-mime" },
      payload: validBody,
    });
    expectError(invalidMediaType, 415, "validation_error");

    const oversizedMime = await postRawUpload(fixture, owner.token, {
      url: "/api/files?name=mime.png",
      headers: { "content-type": `application/${"x".repeat(260)}` },
      payload: validBody,
    });
    expectError(
      oversizedMime,
      400,
      "validation_error",
      "MIME type must be at most 255 characters.",
    );

    const oversizedName = await postRawUpload(fixture, owner.token, {
      url: `/api/files?name=${"n".repeat(256)}`,
      headers: { "content-type": "image/png" },
      payload: validBody,
    });
    expectError(
      oversizedName,
      400,
      "validation_error",
      "File name must be at most 255 characters.",
    );

    await expectNoFileWrites(fixture);

    const emptyBuffer = await postRawUpload(fixture, owner.token, {
      url: "/api/files?name=empty-buffer.png",
      headers: { "content-type": "image/png" },
      payload: Buffer.alloc(0),
    });
    if (emptyBuffer.statusCode === 201) {
      const emptyFile = parseUploadedFile(emptyBuffer);
      expect(emptyFile.sizeBytes).toBe(0);
      expect(emptyFile.checksum).toBe(sha256(Buffer.alloc(0)));
    } else {
      expectError(emptyBuffer, 400, "validation_error", "Invalid request body.");
      await expectNoFileWrites(fixture);
    }

    // Fastify treats a body with no Content-Type as application/octet-stream;
    // the route falls back to the same stored MIME type and accepts the upload.
    const rowsBeforeMissingType = (await fileRows(fixture)).length;
    const missingContentType = await postRawUpload(fixture, owner.token, {
      url: "/api/files?name=missing.png",
      payload: validBody,
    });
    const missingFile = parseUploadedFile(missingContentType);
    expect(missingFile.name).toBe("missing.png");
    expect(missingFile.mimeType).toBe("application/octet-stream");
    expect(missingFile.sizeBytes).toBe(validBody.length);
    expect(missingFile.checksum).toBe(sha256(validBody));
    expectNoSecrets(missingContentType, [owner.token, OWNER_PASSWORD, fixture.root]);
    expect((await fileRows(fixture)).length).toBe(rowsBeforeMissingType + 1);
    expect((await storedFileNames(fixture)).length).toBe(rowsBeforeMissingType === 0 ? 1 : 2);
  }, 30_000);

  it("rejects oversize uploads and keeps JSON parser limits isolated", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const page = await createPageViaApi(fixture, owner.token, { title: "JSON page" });

    const oversize = await postRawUpload(fixture, owner.token, {
      url: "/api/files?name=big.png",
      headers: { "content-type": "image/png" },
      payload: Buffer.alloc(MAX_FILE_BYTES + 1, 1),
    });
    expectError(oversize, 413, "validation_error");
    expectNoSecrets(oversize, [owner.token, OWNER_PASSWORD, fixture.root]);
    await expectNoFileWrites(fixture);

    const normalJson = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: { ...authHeaders(owner.token), "content-type": "application/json" },
      payload: JSON.stringify({ title: "After oversize" }),
    });
    expect(normalJson.statusCode).toBe(201);

    const malformedJson = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: { ...authHeaders(owner.token), "content-type": "application/json" },
      payload: '{"title":',
    });
    expectError(malformedJson, 400, "invalid_json", "The request body is not valid JSON.");

    const beforeRows = (await fixture.database.db.select().from(pages)).length;
    const largeJson = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: { ...authHeaders(owner.token), "content-type": "application/json" },
      payload: JSON.stringify({ title: "x".repeat(1_100_000) }),
    });
    expectError(largeJson, 413, "validation_error");
    expect((await fixture.database.db.select().from(pages)).length).toBe(beforeRows);
    expect(page.id).toMatch(UUID_V4_PATTERN);
  }, 60_000);

  it("maps unavailable page associations to safe validation errors", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const otherPage = await createOtherWorkspacePage(fixture);
    const trashedPage = await createPageViaApi(fixture, owner.token, { title: "Trashed page" });
    await trashPage(fixture, trashedPage.id);
    const data = Buffer.from("page-file", "utf8");

    const invalidUuid = await uploadFile(fixture, owner.token, {
      name: "invalid.txt",
      pageId: "not-a-uuid",
      mimeType: "text/plain",
      data,
    });
    expectError(invalidUuid, 400, "validation_error", "Page id must be a valid page id.");
    await expectNoFileWrites(fixture);

    for (const [pageId, forbidden] of [
      [newId(), []],
      [otherPage.pageId, [otherPage.workspaceId, otherPage.title]],
      [trashedPage.id, []],
    ] as const) {
      const response = await uploadFile(fixture, owner.token, {
        name: "unavailable.txt",
        pageId,
        mimeType: "text/plain",
        data,
      });
      expectError(response, 400, "validation_error", "Page is not available.");
      expectNoSecrets(response, [owner.token, OWNER_PASSWORD, fixture.root, ...forbidden]);
      await expectNoFileWrites(fixture);
    }
  }, 30_000);

  it("applies core can() rules to files on trashed pages", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const member = await createMember(fixture, owner.token);
    const page = await createPageViaApi(fixture, owner.token, { title: "Trash target" });
    const data = Buffer.from("trash page file", "utf8");
    const uploaded = await uploadFile(fixture, owner.token, {
      name: "trashed.txt",
      pageId: page.id,
      mimeType: "text/plain",
      data,
    });
    const file = parseUploadedFile(uploaded);
    await trashPage(fixture, page.id);

    const memberRead = await downloadFile(fixture, member.token, file.id);
    expectError(
      memberRead,
      403,
      "restricted_resource",
      "You do not have permission to perform this action.",
    );
    const ownerRead = await downloadFile(fixture, owner.token, file.id);
    expect(ownerRead.statusCode).toBe(200);
    expect(ownerRead.rawPayload).toEqual(data);

    for (const token of [member.token, owner.token]) {
      const upload = await uploadFile(fixture, token, {
        name: "blocked.txt",
        pageId: page.id,
        mimeType: "text/plain",
        data,
      });
      expectError(upload, 400, "validation_error", "Page is not available.");
    }
    expect(await fileRows(fixture)).toHaveLength(1);
    expect(await storedFileNames(fixture)).toHaveLength(1);
  }, 30_000);

  it("guards POST uploads with same-origin checks but not safe GET downloads", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const data = Buffer.from("origin bytes", "utf8");

    const badOriginHeaders: Array<Record<string, string>> = [
      { origin: "https://evil.example" },
      { origin: "null" },
      { origin: "not a url" },
      { origin: "http://localhost:9999" },
      { origin: ORIGIN, "sec-fetch-site": "cross-site" },
      { origin: "" },
      { origin: ORIGIN, host: "" },
    ];
    for (const headers of badOriginHeaders) {
      for (const token of [owner.token, null]) {
        const response = await uploadFile(fixture, token, {
          name: "cross.txt",
          mimeType: "text/plain",
          data,
          headers,
        });
        expectError(response, 403, "restricted_resource", "Cross-origin request denied.");
      }
    }
    await expectNoFileWrites(fixture);

    const missingOrigin = await fixture.app.inject({
      method: "POST",
      url: "/api/files?name=no-origin.txt",
      headers: { host: HOST, ...cookieHeader(owner.token), "content-type": "text/plain" },
      payload: data,
    });
    const missingOriginFile = parseUploadedFile(missingOrigin);

    const upperCase = await fixture.app.inject({
      method: "POST",
      url: "/api/files?name=upper.txt",
      headers: {
        host: "LOCALHOST:7788",
        origin: "HTTP://LOCALHOST:7788",
        "sec-fetch-site": "same-origin",
        ...cookieHeader(owner.token),
        "content-type": "text/plain",
      },
      payload: data,
    });
    parseUploadedFile(upperCase);

    const crossOriginGet = await downloadFile(fixture, owner.token, missingOriginFile.id, {
      host: HOST,
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    });
    expect(crossOriginGet.statusCode).toBe(200);
    expect(crossOriginGet.rawPayload).toEqual(data);
  }, 30_000);

  it("serves only safe MIME allowlist types inline and forces attachments otherwise", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const data = Buffer.from("serve-these-bytes", "utf8");

    for (const mimeType of INLINE_TYPES) {
      const uploaded = await uploadFile(fixture, owner.token, {
        name: `safe-${mimeType.replace("/", "-")}.bin`,
        mimeType,
        data,
      });
      const file = parseUploadedFile(uploaded);
      expect(file.mimeType).toBe(mimeType);
      const downloaded = await downloadFile(fixture, owner.token, file.id);
      expect(downloaded.statusCode).toBe(200);
      expect(downloaded.rawPayload).toEqual(data);
      expect(responseHeader(downloaded, "content-type")).toBe(mimeType);
      expect(responseHeader(downloaded, "content-disposition")).toBe(
        expectedDisposition("inline", file.name),
      );
      expect(responseHeader(downloaded, "x-content-type-options")).toBe("nosniff");
      expect(responseHeader(downloaded, "content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
      expect(responseHeader(downloaded, "cache-control")).toBe("private, no-store");
    }

    for (const mimeType of NON_INLINE_TYPES) {
      const uploaded = await uploadFile(fixture, owner.token, {
        name: `unsafe-${mimeType.replace("/", "-")}.bin`,
        mimeType,
        data,
      });
      const file = parseUploadedFile(uploaded);
      expect(file.mimeType).toBe(mimeType);
      const downloaded = await downloadFile(fixture, owner.token, file.id);
      expect(downloaded.statusCode).toBe(200);
      expect(downloaded.rawPayload).toEqual(data);
      expect(responseHeader(downloaded, "content-type")).toBe("application/octet-stream");
      expect(responseHeader(downloaded, "content-disposition")).toBe(
        expectedDisposition("attachment", file.name),
      );
      expect(responseHeader(downloaded, "content-type")).not.toBe(mimeType);
      expect(responseHeader(downloaded, "x-content-type-options")).toBe("nosniff");
      expect(responseHeader(downloaded, "content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
      expect(responseHeader(downloaded, "cache-control")).toBe("private, no-store");
    }
  }, 30_000);

  it("sanitizes and RFC 5987 encodes filenames without header injection", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const data = Buffer.from("filename bytes", "utf8");
    const cases: Array<{
      readonly name: string;
      readonly storedName: string;
      readonly mimeType: string;
      readonly disposition: "inline" | "attachment";
    }> = [
      {
        name: 'evil"name\r\nX-Injected: 1.html',
        storedName: 'evil"nameX-Injected: 1.html',
        mimeType: "text/html",
        disposition: "attachment",
      },
      {
        name: "../../etc/passwd",
        storedName: "passwd",
        mimeType: "text/plain",
        disposition: "inline",
      },
      {
        name: '보고서 "최종".pdf',
        storedName: '보고서 "최종".pdf',
        mimeType: "application/pdf",
        disposition: "inline",
      },
      {
        name: "a'b(c)d*e.pdf",
        storedName: "a'b(c)d*e.pdf",
        mimeType: "application/pdf",
        disposition: "inline",
      },
      {
        name: "..",
        storedName: "file",
        mimeType: "text/plain",
        disposition: "inline",
      },
    ];

    const storedNames: string[] = [];
    for (const testCase of cases) {
      const uploaded = await uploadFile(fixture, owner.token, {
        name: testCase.name,
        mimeType: testCase.mimeType,
        data,
      });
      const file = parseUploadedFile(uploaded);
      expect(file.name).toBe(testCase.storedName);
      const row = requireDefined(await selectFileRow(fixture, file.id), "filename row");
      expect(row.storageKey).toMatch(UUID_V4_PATTERN);
      storedNames.push(row.storageKey);

      const downloaded = await downloadFile(fixture, owner.token, file.id);
      expect(downloaded.statusCode).toBe(200);
      const disposition = requireDefined(
        responseHeader(downloaded, "content-disposition"),
        "content-disposition",
      );
      expect(disposition).toBe(expectedDisposition(testCase.disposition, testCase.storedName));
      expect(disposition.startsWith(`${testCase.disposition}; filename*=UTF-8''`)).toBe(true);
      expect(disposition).not.toMatch(/[\r\n"]/);
      const encoded = disposition.slice(disposition.indexOf("UTF-8''") + "UTF-8''".length);
      expect(encoded).toMatch(/^[A-Za-z0-9%._~-]*$/);
      expect(decodeURIComponent(encoded)).toBe(testCase.storedName);
      const headerKeys = Object.keys(downloaded.headers as Record<string, unknown>);
      expect(headerKeys).not.toContain("x-injected");
      expect(headerKeys.map((key) => key.toLowerCase())).not.toContain("x-injected");
      if (testCase.storedName === "a'b(c)d*e.pdf") {
        expect(encoded).toContain("%27b%28c%29d%2Ae.pdf");
      }
    }

    expect((await storedFileNames(fixture)).sort()).toEqual([...storedNames].sort());
    for (const storageKey of storedNames) {
      expect(storageKey).toMatch(UUID_V4_PATTERN);
      expect(storageKey).not.toContain("passwd");
      expect(storageKey).not.toContain("evil");
    }
  }, 30_000);

  it("returns a safe 404 when the stored object is missing and never leaks secrets", async () => {
    fixture = await createAuthFixture();
    const owner = await createOwner(fixture);
    const data = Buffer.from("vanishing bytes", "utf8");
    const uploaded = await uploadFile(fixture, owner.token, {
      name: "missing-object.txt",
      mimeType: "text/plain",
      data,
    });
    const file = parseUploadedFile(uploaded);
    expectNoSecrets(uploaded, [owner.token, OWNER_PASSWORD, fixture.root]);
    const row = requireDefined(await selectFileRow(fixture, file.id), "missing object row");
    await rm(join(fixture.root, "files", row.storageKey));
    expect(await storedFileNames(fixture)).toEqual([]);

    const missing = await downloadFile(fixture, owner.token, file.id);
    expectError(missing, 404, "object_not_found", "File not found.");
    expectNoSecrets(missing, [owner.token, OWNER_PASSWORD, fixture.root, row.storageKey]);

    const rowsBeforeInvalidMime = (await fileRows(fixture)).length;
    const invalidUpload = await uploadFile(fixture, owner.token, {
      name: "invalid.txt",
      mimeType: "not a mime",
      data,
    });
    expectError(invalidUpload, 415, "validation_error");
    expectNoSecrets(invalidUpload, [owner.token, OWNER_PASSWORD, fixture.root, row.storageKey]);
    expect((await fileRows(fixture)).length).toBe(rowsBeforeInvalidMime);
    expect(await storedFileNames(fixture)).toEqual([]);
  }, 30_000);

  it("keeps existing routes working with prototype disabled and file routes always registered", async () => {
    fixture = await createAuthFixture({ prototype: false });
    const owner = await createOwner(fixture);
    const data = Buffer.from("regression bytes", "utf8");
    const uploaded = await uploadFile(fixture, owner.token, {
      name: "regression.txt",
      mimeType: "text/plain",
      data,
    });
    const file = parseUploadedFile(uploaded);
    const downloaded = await downloadFile(fixture, owner.token, file.id);
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.rawPayload).toEqual(data);

    const health = await fixture.app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: "ok", database: "ok" });
    const web = await fixture.app.inject({ method: "GET", url: "/" });
    expect(web.statusCode).toBe(200);
    expect(web.body).toBe(INDEX_HTML);
    const me = await fixture.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: cookieHeader(owner.token),
    });
    expect(me.statusCode).toBe(200);

    const prototype = await fixture.app.inject({
      method: "POST",
      url: "/api/prototype/pages",
      headers: authHeaders(owner.token),
    });
    expect(prototype.statusCode).toBe(404);

    const page = await createPageViaApi(fixture, owner.token, { title: "Before" });
    const patched = await fixture.app.inject({
      method: "PATCH",
      url: `/api/pages/${page.id}`,
      headers: authHeaders(owner.token),
      payload: { title: "After" } as InjectPayload,
    });
    expect(patched.statusCode).toBe(200);
    const malformed = await fixture.app.inject({
      method: "POST",
      url: "/api/pages",
      headers: { ...authHeaders(owner.token), "content-type": "application/json" },
      payload: '{"title":',
    });
    expectError(malformed, 400, "invalid_json", "The request body is not valid JSON.");
  }, 30_000);

  it("keeps prototype routes opt-in while file routes still reject anonymous requests", async () => {
    fixture = await createAuthFixture({ prototype: true });
    const owner = await createOwner(fixture);
    const data = Buffer.from("prototype bytes", "utf8");

    const anonymousUpload = await uploadFile(fixture, null, {
      name: "anon.txt",
      mimeType: "text/plain",
      data,
    });
    expectError(anonymousUpload, 401, "unauthorized", "Authentication required.");
    await expectNoFileWrites(fixture);

    const uploaded = await uploadFile(fixture, owner.token, {
      name: "owner.txt",
      mimeType: "text/plain",
      data,
    });
    const file = parseUploadedFile(uploaded);
    const anonymousGet = await downloadFile(fixture, null, file.id);
    expectError(anonymousGet, 401, "unauthorized", "Authentication required.");

    const prototype = await fixture.app.inject({
      method: "POST",
      url: "/api/prototype/pages",
    });
    expect(prototype.statusCode).toBe(201);
    const prototypeId = (prototype.json() as { id: unknown }).id;
    expect(typeof prototypeId).toBe("string");
    expect(prototypeId).not.toBe(file.id);
  }, 30_000);
});
