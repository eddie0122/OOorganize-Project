import {
  createFile,
  FileForbiddenError,
  FileNotFoundError,
  type FileStorage,
  type FileSummary,
  FileValidationError,
  MAX_FILE_BYTES,
  readFileContent,
} from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAuth, sameOriginGuard } from "./auth.js";
import { ApiError } from "./errors.js";

const INVALID_UPLOAD_REQUEST = "Invalid upload request.";
const INVALID_REQUEST_BODY = "Invalid request body.";
const FILE_NOT_FOUND = "File not found.";
const PERMISSION_DENIED = "You do not have permission to perform this action.";
const FILE_CSP = "default-src 'none'; sandbox";
const FILE_CACHE_CONTROL = "private, no-store";
const OCTET_STREAM = "application/octet-stream";
const FALLBACK_FILENAME = "file";

/** MIME types that are safe enough to serve inline with their declared type. */
const INLINE_MIME_TYPES: ReadonlySet<string> = new Set([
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
]);

/** Strict upload query: a non-blank `name` and an optional non-blank `pageId` only. */
const uploadQuerySchema = z
  .object({
    name: z.string().refine((value) => value.trim().length > 0),
    pageId: z
      .string()
      .refine((value) => value.trim().length > 0)
      .optional(),
  })
  .strict();

/**
 * Maps typed core file errors to standard API errors. Unknown errors rethrow
 * unchanged so the existing error handler decides their response.
 */
async function withFileErrors<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof FileNotFoundError) {
      throw new ApiError(404, "object_not_found", FILE_NOT_FOUND);
    }
    if (error instanceof FileForbiddenError) {
      throw new ApiError(403, "restricted_resource", PERMISSION_DENIED);
    }
    if (error instanceof FileValidationError) {
      throw new ApiError(400, "validation_error", error.message);
    }
    throw error;
  }
}

/** Explicit safe file metadata so no storage key or future extra column can leak. */
function serializeFileSummary(file: FileSummary) {
  return {
    id: file.id,
    workspaceId: file.workspaceId,
    pageId: file.pageId,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    checksum: file.checksum,
    createdBy: file.createdBy,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
  };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

/** Base `Content-Type` (parameters stripped, lowercased) or octet-stream. */
function requestMimeType(request: FastifyRequest): string {
  const raw = headerValue(request.headers["content-type"]);
  if (typeof raw !== "string") {
    return OCTET_STREAM;
  }
  const base = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return base.length > 0 ? base : OCTET_STREAM;
}

function isByteBody(body: unknown): body is Uint8Array {
  return Buffer.isBuffer(body) || body instanceof Uint8Array;
}

/**
 * Strips C0/C1 control characters (including CR/LF) and unpaired surrogates
 * from a filename before header encoding; falls back to `"file"` when empty.
 */
function sanitizeHeaderFileName(name: string): string {
  let result = "";
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < name.length ? name.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += name.slice(index, index + 2);
        index += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    result += name.charAt(index);
  }
  const trimmed = result.trim();
  return trimmed.length === 0 ? FALLBACK_FILENAME : trimmed;
}

/** RFC 5987 percent-encoding; also encodes `'`, `(`, `)`, `*`. */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

function contentDisposition(file: FileSummary): string {
  const mime = file.mimeType.toLowerCase();
  const inline = INLINE_MIME_TYPES.has(mime);
  const disposition = inline ? "inline" : "attachment";
  const filename = encodeRfc5987(sanitizeHeaderFileName(file.name));
  return `${disposition}; filename*=UTF-8''${filename}`;
}

function applyFileResponseHeaders(
  reply: FastifyReply,
  file: FileSummary,
  byteLength: number,
): void {
  const mime = file.mimeType.toLowerCase();
  const contentType = INLINE_MIME_TYPES.has(mime) ? mime : OCTET_STREAM;
  reply.header("content-type", contentType);
  reply.header("content-length", String(byteLength));
  reply.header("content-disposition", contentDisposition(file));
  reply.header("x-content-type-options", "nosniff");
  reply.header("content-security-policy", FILE_CSP);
  reply.header("cache-control", FILE_CACHE_CONTROL);
}

/**
 * Registers the authenticated internal `/api/files` upload and serve routes.
 * The buffer content-type parsers live in an encapsulated scope so existing
 * routes keep their JSON/text parsers and default limits.
 */
export function registerFileRoutes(
  app: FastifyInstance,
  database: Database,
  storage: FileStorage,
): void {
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      "text/plain",
      { parseAs: "buffer", bodyLimit: MAX_FILE_BYTES },
      (_request, body, done) => {
        done(null, body);
      },
    );
    scope.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: MAX_FILE_BYTES },
      (_request, body, done) => {
        done(null, body);
      },
    );

    scope.post(
      "/api/files",
      {
        bodyLimit: MAX_FILE_BYTES,
        onRequest: [
          sameOriginGuard,
          async (request) => {
            requireAuth(request);
          },
        ],
      },
      async (request, reply) => {
        const { actor } = requireAuth(request);
        const parsedQuery = uploadQuerySchema.safeParse(request.query);
        if (!parsedQuery.success) {
          throw new ApiError(400, "validation_error", INVALID_UPLOAD_REQUEST);
        }
        if (!isByteBody(request.body)) {
          throw new ApiError(400, "validation_error", INVALID_REQUEST_BODY);
        }
        const data = request.body;
        const pageId = parsedQuery.data.pageId;
        const mimeType = requestMimeType(request);
        const file = await withFileErrors(() =>
          createFile(database, storage, actor, {
            name: parsedQuery.data.name,
            mimeType,
            data,
            ...(pageId !== undefined ? { pageId } : {}),
          }),
        );
        reply.code(201);
        reply.header("cache-control", "no-store");
        return { file: serializeFileSummary(file) };
      },
    );

    scope.get<{ Params: { fileId: string } }>("/api/files/:fileId", async (request, reply) => {
      const { actor } = requireAuth(request);
      const { file, data } = await withFileErrors(() =>
        readFileContent(database, storage, actor, request.params.fileId),
      );
      const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      applyFileResponseHeaders(reply, file, buffer.byteLength);
      reply.code(200);
      return reply.send(buffer);
    });
  });
}
