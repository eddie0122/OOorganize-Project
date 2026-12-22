import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Database } from "@ooorganize/db";
import { files, pages } from "@ooorganize/db/schema";
import { eq } from "drizzle-orm";
import { FileForbiddenError, FileNotFoundError, FileValidationError } from "./fileErrors.js";
import { newId, parseId } from "./ids.js";
import { type Action, type AuthUser, can, type Resource } from "./permissions.js";

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILENAME_LENGTH = 255;
export const MAX_MIME_TYPE_LENGTH = 255;

const STORAGE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIME_TYPE_PATTERN = /^[a-z0-9!#$%&'*+\-.^_`|~]+\/[a-z0-9!#$%&'*+\-.^_`|~]+$/;

/** Storage seam for stored file bytes; a remote implementation can replace local disk later. */
export interface FileStorage {
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
}

/** Safe public file metadata; deliberately omits the server-internal storage key. */
export interface FileSummary {
  id: string;
  workspaceId: string;
  pageId: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateFileInput {
  pageId?: string | null;
  name: string;
  mimeType: string;
  data: Uint8Array;
}

type FileRow = typeof files.$inferSelect;

function authorize(actor: AuthUser | null, action: Action, resource: Resource): AuthUser {
  if (!can(actor, action, resource)) {
    throw new FileForbiddenError();
  }
  if (actor === null) {
    throw new FileForbiddenError();
  }
  return actor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Removes C0/C1 control characters and unpaired surrogates while keeping valid Unicode. */
function stripUnsafeFileNameCharacters(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value.charAt(index);
        result += value.charAt(index + 1);
        index += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    result += value.charAt(index);
  }
  return result;
}

/**
 * Sanitizes an untrusted display filename: strips `/` and `\\` directory
 * components, control characters and unpaired surrogates, trims whitespace and
 * falls back to `"file"` for empty or dot-only names. Preserves Unicode and
 * internal spaces; rejects non-strings and names longer than 255 UTF-16 units.
 */
export function sanitizeFileName(name: unknown): string {
  if (typeof name !== "string") {
    throw new FileValidationError("File name must be text.");
  }
  const normalized = name.replaceAll("\\", "/");
  const segment = normalized.slice(normalized.lastIndexOf("/") + 1);
  const cleaned = stripUnsafeFileNameCharacters(segment).trim();
  const safe = cleaned === "" || cleaned === "." || cleaned === ".." ? "file" : cleaned;
  if (safe.length > MAX_FILENAME_LENGTH) {
    throw new FileValidationError(`File name must be at most ${MAX_FILENAME_LENGTH} characters.`);
  }
  return safe;
}

/**
 * Normalizes and validates an untrusted MIME type: trimmed lowercase
 * `type/subtype` tokens up to 255 characters, rejecting control characters,
 * whitespace and malformed values.
 */
export function normalizeMimeType(mimeType: unknown): string {
  if (typeof mimeType !== "string") {
    throw new FileValidationError("MIME type must be text.");
  }
  if (hasControlCharacters(mimeType)) {
    throw new FileValidationError("MIME type contains unsupported characters.");
  }
  const normalized = mimeType.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new FileValidationError("MIME type is required.");
  }
  if (normalized.length > MAX_MIME_TYPE_LENGTH) {
    throw new FileValidationError(`MIME type must be at most ${MAX_MIME_TYPE_LENGTH} characters.`);
  }
  if (!MIME_TYPE_PATTERN.test(normalized)) {
    throw new FileValidationError("MIME type must be in type/subtype form.");
  }
  return normalized;
}

function validateStorageKey(key: string): string {
  if (typeof key !== "string" || !STORAGE_KEY_PATTERN.test(key)) {
    throw new FileValidationError("Invalid storage key.");
  }
  return key;
}

function resolveStoragePath(root: string, key: string): string {
  const safeKey = validateStorageKey(key);
  const target = resolve(join(root, safeKey));
  const rel = relative(root, target);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    throw new FileValidationError("Invalid storage key.");
  }
  return target;
}

function isErrnoError(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

/**
 * Creates a local-disk `FileStorage` rooted at `rootDir`. Keys are strict
 * lowercase UUIDs; any other key is rejected before touching the filesystem.
 */
export function createLocalFileStorage(rootDir: string): FileStorage {
  const root = resolve(rootDir);

  return {
    async put(key: string, data: Uint8Array): Promise<void> {
      const target = resolveStoragePath(root, key);
      if (!(data instanceof Uint8Array)) {
        throw new FileValidationError("File data must be bytes.");
      }
      await mkdir(root, { recursive: true });
      const tempPath = join(root, `.${key}.${randomBytes(8).toString("hex")}.tmp`);
      try {
        await writeFile(tempPath, data);
        await rename(tempPath, target);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
      }
    },

    async get(key: string): Promise<Uint8Array> {
      const target = resolveStoragePath(root, key);
      try {
        const data = await readFile(target);
        return new Uint8Array(data);
      } catch (error) {
        if (isErrnoError(error, "ENOENT")) {
          throw new FileNotFoundError();
        }
        throw error;
      }
    },

    async delete(key: string): Promise<void> {
      const target = resolveStoragePath(root, key);
      try {
        await unlink(target);
      } catch (error) {
        if (isErrnoError(error, "ENOENT")) {
          return;
        }
        throw error;
      }
    },
  };
}

function toFileSummary(row: FileRow): FileSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    pageId: row.pageId,
    name: row.name,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    checksum: row.checksum,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function cleanupStoredObject(storage: FileStorage, storageKey: string): Promise<void> {
  try {
    await storage.delete(storageKey);
  } catch {
    // Best-effort cleanup must not mask the original failure.
  }
}

/**
 * Creates file metadata and stores the bytes under a server-generated UUID
 * key. Authorization runs before validation, DB or storage work; validation
 * runs before page lookup, storage write and insert.
 */
export async function createFile(
  db: Database,
  storage: FileStorage,
  actor: AuthUser | null,
  input: CreateFileInput,
): Promise<FileSummary> {
  const user = authorize(actor, "file.create", {
    type: "file",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  if (!isPlainObject(input)) {
    throw new FileValidationError("File input must be an object.");
  }
  const rawPageId = input.pageId;
  const name = sanitizeFileName(input.name);
  const mimeType = normalizeMimeType(input.mimeType);
  const data = input.data;
  if (!(data instanceof Uint8Array)) {
    throw new FileValidationError("File data must be bytes.");
  }
  const sizeBytes = data.byteLength;
  if (sizeBytes > MAX_FILE_BYTES) {
    throw new FileValidationError(`File must be at most ${MAX_FILE_BYTES} bytes.`);
  }

  const workspaceId = user.workspaceId;
  let pageId: string | null = null;
  if (rawPageId !== undefined && rawPageId !== null) {
    if (typeof rawPageId !== "string") {
      throw new FileValidationError("Page id must be a valid page id.");
    }
    pageId = parseId(rawPageId);
    if (pageId === null) {
      throw new FileValidationError("Page id must be a valid page id.");
    }
    const [page] = await db.select().from(pages).where(eq(pages.id, pageId));
    if (page === undefined || page.workspaceId !== workspaceId || page.inTrash) {
      throw new FileValidationError("Page is not available.");
    }
    if (
      !can(user, "file.create", {
        type: "file",
        workspaceId: page.workspaceId,
        inTrash: page.inTrash,
      })
    ) {
      throw new FileForbiddenError();
    }
  }

  const id = newId();
  const storageKey = newId();
  const checksum = createHash("sha256").update(data).digest("hex");
  const now = new Date();

  await storage.put(storageKey, data);

  let inserted: FileRow | undefined;
  try {
    const rows = await db
      .insert(files)
      .values({
        id,
        workspaceId,
        pageId,
        createdBy: user.userId,
        name,
        storageKey,
        mimeType,
        sizeBytes,
        checksum,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    inserted = rows[0];
  } catch (error) {
    await cleanupStoredObject(storage, storageKey);
    throw error;
  }
  if (inserted === undefined) {
    await cleanupStoredObject(storage, storageKey);
    throw new FileValidationError("File could not be created.");
  }
  return toFileSummary(inserted);
}

/**
 * Reads authorized file metadata for the actor's workspace. Missing,
 * invalid and cross-workspace ids map to `FileNotFoundError`. Returns the
 * server-internal storage key for server-side callers only.
 */
export async function getFile(
  db: Database,
  actor: AuthUser | null,
  fileIdInput: string,
): Promise<{ file: FileSummary; storageKey: string }> {
  const user = authorize(actor, "file.read", {
    type: "file",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  const fileId = typeof fileIdInput === "string" ? parseId(fileIdInput) : null;
  if (fileId === null) {
    throw new FileNotFoundError();
  }
  const [row] = await db.select().from(files).where(eq(files.id, fileId));
  if (row === undefined || row.workspaceId !== user.workspaceId) {
    throw new FileNotFoundError();
  }

  let inTrash = false;
  if (row.pageId !== null) {
    const [page] = await db.select().from(pages).where(eq(pages.id, row.pageId));
    inTrash = page?.workspaceId === row.workspaceId ? page?.inTrash === true : false;
  }
  if (
    !can(user, "file.read", {
      type: "file",
      workspaceId: row.workspaceId,
      inTrash,
    })
  ) {
    throw new FileForbiddenError();
  }
  return { file: toFileSummary(row), storageKey: row.storageKey };
}

/** Authorizes metadata access and reads the stored bytes for the file. */
export async function readFileContent(
  db: Database,
  storage: FileStorage,
  actor: AuthUser | null,
  fileIdInput: string,
): Promise<{ file: FileSummary; data: Uint8Array }> {
  const { file, storageKey } = await getFile(db, actor, fileIdInput);
  const data = await storage.get(storageKey);
  return { file, data };
}
