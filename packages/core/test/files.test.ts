// biome-ignore-all lint/style/noNonNullAssertion: tests assert rows exist before indexing
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthUser,
  type CreateFileInput,
  createFile,
  createLocalFileStorage,
  createMemberAccount,
  createPage,
  type FileError,
  FileForbiddenError,
  FileNotFoundError,
  type FileStorage,
  FileValidationError,
  getFile,
  MAX_FILE_BYTES,
  MAX_FILENAME_LENGTH,
  MAX_MIME_TYPE_LENGTH,
  normalizeMimeType,
  readFileContent,
  sanitizeFileName,
  setupOwner,
} from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import { files, pages, workspaces } from "@ooorganize/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../db/test/helpers.js";

const PASSWORD = "file-test-password-123";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

async function captureError(factory: () => Promise<unknown>): Promise<unknown> {
  try {
    await factory();
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to reject");
}

function expectSyncValidation(factory: () => unknown): FileError {
  try {
    factory();
  } catch (error) {
    expect(error).toBeInstanceOf(FileValidationError);
    expect((error as FileError).code).toBe("file_validation_error");
    return error as FileError;
  }
  throw new Error("expected validation to throw");
}

async function expectFileValidation(factory: () => Promise<unknown>): Promise<FileError> {
  const error = await captureError(factory);
  expect(error).toBeInstanceOf(FileValidationError);
  expect((error as FileError).code).toBe("file_validation_error");
  expect((error as Error).message.length).toBeGreaterThan(0);
  return error as FileError;
}

async function expectFileForbidden(factory: () => Promise<unknown>): Promise<FileError> {
  const error = await captureError(factory);
  expect(error).toBeInstanceOf(FileForbiddenError);
  expect((error as FileError).code).toBe("file_forbidden");
  return error as FileError;
}

async function expectFileNotFound(factory: () => Promise<unknown>): Promise<FileError> {
  const error = await captureError(factory);
  expect(error).toBeInstanceOf(FileNotFoundError);
  expect((error as FileError).code).toBe("file_not_found");
  expect((error as Error).message).toBe("File not found.");
  return error as FileError;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

interface StorageCalls {
  put: string[];
  get: string[];
  delete: string[];
}

function spyStorage(base: FileStorage): { storage: FileStorage; calls: StorageCalls } {
  const calls: StorageCalls = { put: [], get: [], delete: [] };
  return {
    calls,
    storage: {
      async put(key, data) {
        calls.put.push(key);
        await base.put(key, data);
      },
      async get(key) {
        calls.get.push(key);
        return base.get(key);
      },
      async delete(key) {
        calls.delete.push(key);
        await base.delete(key);
      },
    },
  };
}

function forbiddenDatabase(): Database {
  const target: Record<string, unknown> = {};
  return new Proxy(target, {
    get() {
      throw new Error("database must not be accessed");
    },
  }) as unknown as Database;
}

function databaseWithFailingInsert(db: Database): Database {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === "insert") {
        return () => ({
          values: () => ({
            returning: async () => {
              throw new Error("insert failed");
            },
          }),
        });
      }
      return Reflect.get(target, property, receiver);
    },
  }) as Database;
}

describe("file name and MIME helpers", () => {
  it("sanitizes filenames without trusting paths, preserving safe Unicode", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("dir\\file.txt")).toBe("file.txt");
    expect(sanitizeFileName("a/b/c.txt")).toBe("c.txt");
    expect(sanitizeFileName("bad\u0000name\u0007.txt")).toBe("badname.txt");
    expect(sanitizeFileName("line\nbreak\u0085.txt")).toBe("linebreak.txt");
    expect(sanitizeFileName("lone\uD800surrogate\uDC00.txt")).toBe("lonesurrogate.txt");
    expect(sanitizeFileName("  spaced  name.txt  ")).toBe("spaced  name.txt");
    expect(sanitizeFileName("한글 문서.txt")).toBe("한글 문서.txt");
    expect(sanitizeFileName("日本語 中文 \u{1f600}.txt")).toBe("日本語 中文 \u{1f600}.txt");
    expect(sanitizeFileName("😀.txt")).toBe("😀.txt");
    expect(sanitizeFileName("")).toBe("file");
    expect(sanitizeFileName("   ")).toBe("file");
    expect(sanitizeFileName(".")).toBe("file");
    expect(sanitizeFileName("..")).toBe("file");
    expect(sanitizeFileName("dir/")).toBe("file");
    expect(sanitizeFileName("dir\\")).toBe("file");
    expect(sanitizeFileName("a".repeat(MAX_FILENAME_LENGTH))).toHaveLength(MAX_FILENAME_LENGTH);

    const tooLong = expectSyncValidation(() =>
      sanitizeFileName("a".repeat(MAX_FILENAME_LENGTH + 1)),
    );
    expect(tooLong.message).not.toContain("aaaa");
    for (const invalid of [123, null, undefined, {}, []]) {
      expectSyncValidation(() => sanitizeFileName(invalid));
    }
  });

  it("normalizes MIME types and rejects malformed values", () => {
    expect(normalizeMimeType("  IMAGE/SVG+XML  ")).toBe("image/svg+xml");
    expect(normalizeMimeType("Application/PDF")).toBe("application/pdf");
    expect(
      normalizeMimeType("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(normalizeMimeType("text/x-custom_v1.2-+!#$&^`|~")).toBe("text/x-custom_v1.2-+!#$&^`|~");

    for (const invalid of [
      "",
      "   ",
      "textplain",
      "text/",
      "/plain",
      "text / plain",
      "text/plain\n",
      "text/plain\u0000",
      "text/plain\t",
      "text/pl ain",
      `${"a".repeat(MAX_MIME_TYPE_LENGTH)}/b`,
      123,
      null,
      undefined,
    ]) {
      expectSyncValidation(() => normalizeMimeType(invalid));
    }
  });
});

describe("local file storage", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "ooorganize-files-"));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("puts, gets and deletes bytes under a nested root without leftovers", async () => {
    const root = join(tempRoot, "nested", "root");
    const storage = createLocalFileStorage(root);
    const key = randomUUID();
    const data = encode("hello stored bytes");
    const updated = encode("replacement bytes");

    await storage.put(key, data);
    expect(await storage.get(key)).toEqual(data);
    expect(await readdir(root)).toEqual([key]);

    await storage.put(key, updated);
    expect(await storage.get(key)).toEqual(updated);
    expect(await readdir(root)).toEqual([key]);

    await storage.delete(key);
    await storage.delete(key);
    await expectFileNotFound(() => storage.get(key));
  });

  it("rejects unsafe keys before touching the disk", async () => {
    const root = join(tempRoot, "never-created");
    const storage = createLocalFileStorage(root);
    const invalidKeys = [
      "",
      "../x",
      "a/b",
      "a\\b",
      "..",
      "not-a-uuid",
      randomUUID().toUpperCase(),
      `${randomUUID()}/x`,
    ];

    for (const key of invalidKeys) {
      const putError = await expectFileValidation(() => storage.put(key, encode("x")));
      expect(putError.message).not.toContain(key || "root");
      await expectFileValidation(() => storage.get(key));
      await expectFileValidation(() => storage.delete(key));
    }

    const missing = await captureError(async () => stat(root));
    expect(isErrnoCode(missing, "ENOENT")).toBe(true);
  });

  it("maps missing objects to FileNotFoundError and treats delete as idempotent", async () => {
    const storage = createLocalFileStorage(tempRoot);
    const missingKey = randomUUID();
    await expectFileNotFound(() => storage.get(missingKey));
    await storage.delete(missingKey);
  });
});

describe("file services", () => {
  let test: TestDatabase;
  let db: Database;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let owner: AuthUser;
  let member: AuthUser;
  let otherOwner: AuthUser;
  let tempRoot: string;
  let rootSeq = 0;

  beforeAll(async () => {
    test = await createTestDatabase();
    db = test.handle.db;
    const setup = await setupOwner(db, {
      email: "files-owner@example.com",
      password: PASSWORD,
      workspaceName: "Files workspace",
    });
    workspaceId = setup.workspace.id;
    owner = { userId: setup.user.id, workspaceId, role: "owner" };
    const memberAccount = await createMemberAccount(db, {
      workspaceId,
      email: "files-member@example.com",
      password: PASSWORD,
    });
    member = { userId: memberAccount.user.id, workspaceId, role: "member" };
    const [otherWorkspace] = await db
      .insert(workspaces)
      .values({ name: "Other files workspace" })
      .returning();
    otherWorkspaceId = otherWorkspace!.id;
    otherOwner = { userId: setup.user.id, workspaceId: otherWorkspaceId, role: "owner" };
  }, 60_000);

  afterAll(async () => {
    await test.cleanup();
  });

  beforeEach(async () => {
    await db.delete(files);
    await db.delete(pages);
    rootSeq += 1;
    tempRoot = await mkdtemp(join(tmpdir(), `ooorganize-files-${rootSeq}-`));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  async function insertPage(workspace: string, overrides: Partial<typeof pages.$inferInsert> = {}) {
    const now = new Date();
    const [row] = await db
      .insert(pages)
      .values({
        workspaceId: workspace,
        parentType: "workspace",
        parentId: null,
        position: "a0",
        title: [],
        properties: {},
        inTrash: false,
        createdBy: owner.userId,
        lastEditedBy: owner.userId,
        createdAt: now,
        lastEditedAt: now,
        ...overrides,
      })
      .returning();
    if (row === undefined) {
      throw new Error("raw page insert failed");
    }
    return row;
  }

  async function countFiles(): Promise<number> {
    return (await db.select().from(files)).length;
  }

  it("creates metadata and stored bytes, computes checksum and keeps storage keys private", async () => {
    const page = await createPage(db, owner, { title: "Files page" });
    const storage = createLocalFileStorage(tempRoot);
    const data = encode("file payload with \u0000 bytes");
    const input: CreateFileInput = {
      pageId: page.id,
      name: "  My Report.pdf  ",
      mimeType: "Application/PDF",
      data,
    };

    const summary = await createFile(db, storage, owner, input);
    expect(summary.id).toMatch(UUID_PATTERN);
    expect(summary.workspaceId).toBe(workspaceId);
    expect(summary.pageId).toBe(page.id);
    expect(summary.name).toBe("My Report.pdf");
    expect(summary.mimeType).toBe("application/pdf");
    expect(summary.sizeBytes).toBe(data.byteLength);
    expect(summary.checksum).toBe(sha256Hex(data));
    expect(summary.createdBy).toBe(owner.userId);
    expect(summary.createdAt).toBeInstanceOf(Date);
    expect(summary.updatedAt).toBeInstanceOf(Date);
    expect("storageKey" in summary).toBe(false);
    expect(JSON.stringify(summary)).not.toContain("storageKey");

    expect(input.name).toBe("  My Report.pdf  ");
    expect(input.mimeType).toBe("Application/PDF");
    expect(input.data).toBe(data);
    expect(input.pageId).toBe(page.id);

    const [row] = await db.select().from(files).where(eq(files.id, summary.id));
    expect(row).toBeDefined();
    expect(row?.workspaceId).toBe(workspaceId);
    expect(row?.pageId).toBe(page.id);
    expect(row?.createdBy).toBe(owner.userId);
    expect(row?.name).toBe("My Report.pdf");
    expect(row?.mimeType).toBe("application/pdf");
    expect(row?.sizeBytes).toBe(data.byteLength);
    expect(row?.checksum).toBe(summary.checksum);
    expect(row?.storageKey).toMatch(UUID_PATTERN);
    expect(row?.storageKey).not.toContain("Report");
    expect(row?.storageKey).not.toBe(row?.id);

    const diskBytes = new Uint8Array(await readFile(join(tempRoot, row!.storageKey)));
    expect(diskBytes).toEqual(data);
    expect(await readdir(tempRoot)).toEqual([row!.storageKey]);

    const fetched = await getFile(db, owner, summary.id);
    expect(fetched.file).toEqual(summary);
    expect("storageKey" in fetched.file).toBe(false);
    expect(fetched.storageKey).toBe(row?.storageKey);

    const read = await readFileContent(db, storage, owner, summary.id);
    expect(read.file).toEqual(summary);
    expect(read.data).toEqual(data);
  });

  it("allows empty data and enforces the maximum size before storage or database work", async () => {
    const storage = createLocalFileStorage(tempRoot);
    const { storage: spy, calls } = spyStorage(storage);

    const empty = await createFile(db, spy, owner, {
      name: "empty.bin",
      mimeType: "application/octet-stream",
      data: new Uint8Array(0),
    });
    expect(empty.sizeBytes).toBe(0);
    expect(empty.checksum).toBe(EMPTY_SHA256);
    expect(empty.pageId).toBeNull();
    const emptyRead = await readFileContent(db, spy, owner, empty.id);
    expect(emptyRead.data).toHaveLength(0);

    const maxData = new Uint8Array(MAX_FILE_BYTES);
    const maxFile = await createFile(db, spy, owner, {
      pageId: null,
      name: "max.bin",
      mimeType: "application/octet-stream",
      data: maxData,
    });
    expect(maxFile.sizeBytes).toBe(MAX_FILE_BYTES);
    expect(calls.put).toHaveLength(2);

    const filesBefore = await countFiles();
    const error = await expectFileValidation(() =>
      createFile(db, spy, owner, {
        name: "too-big.bin",
        mimeType: "application/octet-stream",
        data: new Uint8Array(MAX_FILE_BYTES + 1),
      }),
    );
    expect(error.message).toContain("at most");
    expect(calls.put).toHaveLength(2);
    expect(await countFiles()).toBe(filesBefore);
  });

  it("never uses the requested filename as a disk path", async () => {
    const storage = createLocalFileStorage(tempRoot);
    const summary = await createFile(db, storage, owner, {
      name: "../../etc/passwd",
      mimeType: "text/plain",
      data: encode("content"),
    });
    expect(summary.name).toBe("passwd");
    const entries = await readdir(tempRoot);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(UUID_PATTERN);
    expect(entries.join("")).not.toContain("passwd");
    const [row] = await db.select().from(files).where(eq(files.id, summary.id));
    expect(row?.name).toBe("passwd");
  });

  it("rejects invalid input objects, names, MIME types and data shapes", async () => {
    const storage = createLocalFileStorage(tempRoot);
    const { storage: spy, calls } = spyStorage(storage);

    await expectFileValidation(() =>
      createFile(db, spy, owner, null as unknown as CreateFileInput),
    );
    await expectFileValidation(() =>
      createFile(db, spy, owner, {
        name: "a".repeat(MAX_FILENAME_LENGTH + 1),
        mimeType: "text/plain",
        data: encode("x"),
      }),
    );
    await expectFileValidation(() =>
      createFile(db, spy, owner, {
        name: "ok.txt",
        mimeType: "not a mime",
        data: encode("x"),
      }),
    );
    await expectFileValidation(() =>
      createFile(db, spy, owner, {
        name: "ok.txt",
        mimeType: "text/plain",
        data: "not bytes" as unknown as Uint8Array,
      }),
    );
    expect(calls.put).toHaveLength(0);
    expect(await countFiles()).toBe(0);
  });

  it("denies anonymous actors before database or storage access", async () => {
    const { storage, calls } = spyStorage(createLocalFileStorage(tempRoot));
    const blockedDb = forbiddenDatabase();
    const input: CreateFileInput = {
      name: "anon.txt",
      mimeType: "text/plain",
      data: encode("x"),
    };

    await expectFileForbidden(() => createFile(blockedDb, storage, null, input));
    await expectFileForbidden(() => getFile(blockedDb, null, randomUUID()));
    await expectFileForbidden(() => readFileContent(blockedDb, storage, null, randomUUID()));
    expect(calls.put).toHaveLength(0);
    expect(calls.get).toHaveLength(0);
    expect(calls.delete).toHaveLength(0);
  });

  it("allows owner and member file operations on active pages", async () => {
    const page = await createPage(db, owner, { title: "Shared active page" });
    const storage = createLocalFileStorage(tempRoot);

    const memberFile = await createFile(db, storage, member, {
      pageId: page.id,
      name: "member.txt",
      mimeType: "text/plain",
      data: encode("member bytes"),
    });
    expect(memberFile.createdBy).toBe(member.userId);
    const memberRead = await readFileContent(db, storage, member, memberFile.id);
    expect(new TextDecoder().decode(memberRead.data)).toBe("member bytes");
    expect((await getFile(db, member, memberFile.id)).file.id).toBe(memberFile.id);

    const ownerFile = await createFile(db, storage, owner, {
      pageId: page.id,
      name: "owner.txt",
      mimeType: "text/plain",
      data: encode("owner bytes"),
    });
    expect(ownerFile.createdBy).toBe(owner.userId);
    expect((await readFileContent(db, storage, member, ownerFile.id)).data).toEqual(
      encode("owner bytes"),
    );
    expect((await getFile(db, owner, memberFile.id)).file.id).toBe(memberFile.id);
  });

  it("maps invalid, missing and cross-workspace file ids to FileNotFoundError", async () => {
    const storage = createLocalFileStorage(tempRoot);
    const mainFile = await createFile(db, storage, owner, {
      name: "main.txt",
      mimeType: "text/plain",
      data: encode("main"),
    });
    const otherPage = await insertPage(otherWorkspaceId);
    const otherFile = await createFile(db, storage, otherOwner, {
      pageId: otherPage.id,
      name: "other.txt",
      mimeType: "text/plain",
      data: encode("other"),
    });

    await expectFileNotFound(() => getFile(db, owner, "not-a-uuid"));
    await expectFileNotFound(() => getFile(db, owner, randomUUID()));
    await expectFileNotFound(() => getFile(db, owner, otherFile.id));
    await expectFileNotFound(() => getFile(db, otherOwner, mainFile.id));
    await expectFileNotFound(() => readFileContent(db, storage, otherOwner, mainFile.id));
    await expectFileNotFound(() => readFileContent(db, storage, owner, otherFile.id));
  });

  it("rejects missing, cross-workspace and trashed pages on create", async () => {
    const storage = createLocalFileStorage(tempRoot);
    const { storage: spy, calls } = spyStorage(storage);
    const otherPage = await insertPage(otherWorkspaceId);
    const trashedPage = await insertPage(workspaceId, {
      inTrash: true,
      trashedAt: new Date(),
    });

    for (const pageId of [randomUUID(), otherPage.id, trashedPage.id]) {
      const error = await expectFileValidation(() =>
        createFile(db, spy, owner, {
          pageId,
          name: "x.txt",
          mimeType: "text/plain",
          data: encode("x"),
        }),
      );
      expect(error.message).toBe("Page is not available.");
    }
    const invalidPageId = await expectFileValidation(() =>
      createFile(db, spy, owner, {
        pageId: "not-a-uuid",
        name: "x.txt",
        mimeType: "text/plain",
        data: encode("x"),
      }),
    );
    expect(invalidPageId.message).not.toContain("not-a-uuid");
    expect(calls.put).toHaveLength(0);
    expect(await countFiles()).toBe(0);
  });

  it("allows files without a page and rejects create on a trashed page", async () => {
    const storage = createLocalFileStorage(tempRoot);
    const page = await insertPage(workspaceId);

    const withAbsentPage = await createFile(db, storage, member, {
      name: "workspace file.txt",
      mimeType: "text/plain",
      data: encode("no page"),
    });
    expect(withAbsentPage.pageId).toBeNull();
    const withNullPage = await createFile(db, storage, owner, {
      pageId: null,
      name: "null page.txt",
      mimeType: "text/plain",
      data: encode("null page"),
    });
    expect(withNullPage.pageId).toBeNull();
    const read = await readFileContent(db, storage, member, withNullPage.id);
    expect(read.file.pageId).toBeNull();
    expect(read.file.id).toBe(withNullPage.id);

    await db
      .update(pages)
      .set({ inTrash: true, trashedAt: new Date() })
      .where(eq(pages.id, page.id));
    await expectFileValidation(() =>
      createFile(db, storage, owner, {
        pageId: page.id,
        name: "trashed.txt",
        mimeType: "text/plain",
        data: encode("trashed"),
      }),
    );
    await expectFileValidation(() =>
      createFile(db, storage, member, {
        pageId: page.id,
        name: "trashed.txt",
        mimeType: "text/plain",
        data: encode("trashed"),
      }),
    );
  });

  it("follows can() for reading files on trashed pages", async () => {
    const page = await insertPage(workspaceId);
    const storage = createLocalFileStorage(tempRoot);
    const created = await createFile(db, storage, owner, {
      pageId: page.id,
      name: "active.txt",
      mimeType: "text/plain",
      data: encode("active content"),
    });

    await db
      .update(pages)
      .set({ inTrash: true, trashedAt: new Date() })
      .where(eq(pages.id, page.id));

    expect((await getFile(db, owner, created.id)).file.id).toBe(created.id);
    const ownerRead = await readFileContent(db, storage, owner, created.id);
    expect(ownerRead.data).toEqual(encode("active content"));

    await expectFileForbidden(() => getFile(db, member, created.id));
    await expectFileForbidden(() => readFileContent(db, storage, member, created.id));
  });

  it("cascades page deletion to file metadata without touching storage", async () => {
    const page = await createPage(db, owner, { title: "Cascade page" });
    const storage = createLocalFileStorage(tempRoot);
    const created = await createFile(db, storage, owner, {
      pageId: page.id,
      name: "cascade.txt",
      mimeType: "text/plain",
      data: encode("cascade"),
    });
    const [row] = await db.select().from(files).where(eq(files.id, created.id));
    const storedKey = row!.storageKey;

    await db.delete(pages).where(eq(pages.id, page.id));
    expect(await db.select().from(files).where(eq(files.id, created.id))).toHaveLength(0);
    expect(await readdir(tempRoot)).toEqual([storedKey]);
  });

  it("propagates storage put failures without inserting metadata", async () => {
    let deleteCalls = 0;
    const failingStorage: FileStorage = {
      async put() {
        throw new Error("disk full");
      },
      async get() {
        throw new Error("unexpected get");
      },
      async delete() {
        deleteCalls += 1;
      },
    };
    const error = await captureError(() =>
      createFile(db, failingStorage, owner, {
        name: "fail.txt",
        mimeType: "text/plain",
        data: encode("x"),
      }),
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("disk full");
    expect(await countFiles()).toBe(0);
    expect(deleteCalls).toBe(0);
  });

  it("maps missing stored objects during readFileContent to FileNotFoundError", async () => {
    const storage = createLocalFileStorage(tempRoot);
    const created = await createFile(db, storage, owner, {
      name: "gone.txt",
      mimeType: "text/plain",
      data: encode("gone"),
    });
    const [row] = await db.select().from(files).where(eq(files.id, created.id));
    await unlink(join(tempRoot, row!.storageKey));

    await expectFileNotFound(() => readFileContent(db, storage, owner, created.id));
  });

  it("cleans up stored bytes best-effort when the database insert fails", async () => {
    const base = createLocalFileStorage(tempRoot);
    const { storage, calls } = spyStorage(base);
    const failingDb = databaseWithFailingInsert(db);

    const error = await captureError(() =>
      createFile(failingDb, storage, owner, {
        name: "orphan.txt",
        mimeType: "text/plain",
        data: encode("orphan"),
      }),
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("insert failed");
    expect(calls.put).toHaveLength(1);
    expect(calls.delete).toEqual(calls.put);
    expect(await readdir(tempRoot)).toEqual([]);
    expect(await countFiles()).toBe(0);
  });

  it("does not let cleanup delete failures mask the original insert error", async () => {
    let putKey = "";
    let deleteAttempts = 0;
    const failingCleanupStorage: FileStorage = {
      async put(key) {
        putKey = key;
      },
      async get() {
        throw new Error("unexpected get");
      },
      async delete() {
        deleteAttempts += 1;
        throw new Error("cleanup failed");
      },
    };
    const failingDb = databaseWithFailingInsert(db);

    const error = await captureError(() =>
      createFile(failingDb, failingCleanupStorage, owner, {
        name: "cleanup-fail.txt",
        mimeType: "text/plain",
        data: encode("x"),
      }),
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("insert failed");
    expect(putKey).toMatch(UUID_PATTERN);
    expect(deleteAttempts).toBe(1);
    expect(await countFiles()).toBe(0);
  });
});
