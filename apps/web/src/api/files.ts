/**
 * Client for the internal `/api/files` routes. Uploads are same-origin cookie
 * requests that send the raw file bytes with the declared MIME type; no tokens
 * are read or written by JS and nothing is logged. Responses are validated
 * before use and failures become {@link FileApiError} with fixed safe messages
 * (or the server's standard error message).
 */

export interface FileSummary {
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

export type FileApiErrorKind = "http" | "network" | "invalid-response" | "validation";

export interface FileApiErrorOptions {
  readonly status?: number | null;
  readonly code?: string;
  readonly requestId?: string;
}

/** A safe, typed file failure. Messages never contain raw exception text or response bodies. */
export class FileApiError extends Error {
  readonly kind: FileApiErrorKind;
  readonly status: number | null;
  readonly code: string;
  readonly requestId?: string;

  constructor(kind: FileApiErrorKind, message: string, options: FileApiErrorOptions = {}) {
    super(message);
    this.name = "FileApiError";
    this.kind = kind;
    this.status = options.status ?? null;
    this.code = options.code ?? kind;
    if (options.requestId !== undefined) {
      this.requestId = options.requestId;
    }
  }
}

const NETWORK_ERROR_MESSAGE = "Could not reach the server. Check your connection and try again.";
const INVALID_RESPONSE_MESSAGE = "The server returned an unexpected response.";
const ABORTED_MESSAGE = "The upload was cancelled.";
const CHOOSE_FILE_MESSAGE = "Choose a file to upload.";
const MISSING_PAGE_MESSAGE = "A page is required to upload a file.";
const MISSING_FILE_ID_MESSAGE = "A file id is required.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(value, key);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isIsoDateString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function isFileLike(value: unknown): value is File {
  if (!isRecord(value)) return false;
  return (
    typeof value.name === "string" &&
    typeof value.type === "string" &&
    typeof value.size === "number" &&
    Number.isFinite(value.size) &&
    value.size >= 0
  );
}

function isAbortError(value: unknown): boolean {
  return isRecord(value) && value.name === "AbortError";
}

function validationError(message: string): FileApiError {
  return new FileApiError("validation", message, { status: null, code: "invalid_request" });
}

function parseFileSummary(value: unknown): FileSummary | null {
  if (!isRecord(value)) return null;
  const {
    id,
    workspaceId,
    pageId,
    name,
    mimeType,
    sizeBytes,
    checksum,
    createdBy,
    createdAt,
    updatedAt,
  } = value;
  if (!isNonEmptyString(id)) return null;
  if (!isNonEmptyString(workspaceId)) return null;
  if (!hasOwn(value, "pageId")) return null;
  if (!(pageId === null || typeof pageId === "string")) return null;
  if (!isNonEmptyString(name)) return null;
  if (!isNonEmptyString(mimeType)) return null;
  if (
    typeof sizeBytes !== "number" ||
    !Number.isFinite(sizeBytes) ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes < 0
  ) {
    return null;
  }
  if (!isNonEmptyString(checksum)) return null;
  if (!hasOwn(value, "createdBy")) return null;
  if (!(createdBy === null || typeof createdBy === "string")) return null;
  if (!isIsoDateString(createdAt)) return null;
  if (!isIsoDateString(updatedAt)) return null;
  return {
    id,
    workspaceId,
    pageId,
    name,
    mimeType,
    sizeBytes,
    checksum,
    createdBy,
    createdAt,
    updatedAt,
  };
}

interface ParsedErrorBody {
  readonly code: string;
  readonly message: string;
  readonly requestId: string;
}

function parseErrorBody(value: unknown): ParsedErrorBody | null {
  if (!isRecord(value)) return null;
  if (value.object !== "error") return null;
  if (typeof value.status !== "number") return null;
  if (typeof value.code !== "string" || value.code.length === 0) return null;
  if (typeof value.message !== "string" || value.message.length === 0) return null;
  if (typeof value.request_id !== "string") return null;
  return { code: value.code, message: value.message, requestId: value.request_id };
}

type JsonRead = { readonly ok: true; readonly body: unknown } | { readonly ok: false };

async function readJson(response: Response): Promise<JsonRead> {
  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false };
  }
}

function invalidResponse(status: number | null): FileApiError {
  return new FileApiError("invalid-response", INVALID_RESPONSE_MESSAGE, {
    status,
    code: "invalid_response",
  });
}

async function httpErrorFromResponse(response: Response): Promise<FileApiError> {
  const json = await readJson(response);
  if (json.ok) {
    const parsed = parseErrorBody(json.body);
    if (parsed !== null) {
      return new FileApiError("http", parsed.message, {
        status: response.status,
        code: parsed.code,
        requestId: parsed.requestId,
      });
    }
  }
  return new FileApiError("http", `The request failed with status ${response.status}.`, {
    status: response.status,
    code: "http_error",
  });
}

/**
 * Uploads one file to a page through `POST /api/files?name=...&pageId=...`.
 * Sends the raw file body with the declared MIME type (or octet-stream when
 * empty) and same-origin cookies. Rejects with a safe {@link FileApiError}.
 */
export async function uploadFileForPage(
  file: File,
  pageId: string,
  signal?: AbortSignal,
): Promise<FileSummary> {
  if (!isFileLike(file)) {
    throw validationError(CHOOSE_FILE_MESSAGE);
  }
  if (typeof pageId !== "string" || pageId.trim().length === 0) {
    throw validationError(MISSING_PAGE_MESSAGE);
  }

  const name = file.name.trim().length > 0 ? file.name : "file";
  const url = `/api/files?name=${encodeURIComponent(name)}&pageId=${encodeURIComponent(pageId)}`;
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": file.type.trim() || "application/octet-stream",
  };
  const init: RequestInit = {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: file,
  };
  if (signal !== undefined) {
    init.signal = signal;
  }

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (caught) {
    if (signal?.aborted || isAbortError(caught)) {
      throw new FileApiError("network", ABORTED_MESSAGE, {
        status: null,
        code: "aborted",
      });
    }
    throw new FileApiError("network", NETWORK_ERROR_MESSAGE, {
      status: null,
      code: "network_error",
    });
  }

  if (!response.ok) {
    throw await httpErrorFromResponse(response);
  }

  const json = await readJson(response);
  if (!json.ok || !isRecord(json.body)) {
    throw invalidResponse(response.status);
  }
  const summary = parseFileSummary(json.body.file);
  if (summary === null) {
    throw invalidResponse(response.status);
  }
  return summary;
}

/** Same-origin authenticated URL for a stored file id. */
export function fileUrl(fileId: string): string {
  if (typeof fileId !== "string" || fileId.trim().length === 0) {
    throw validationError(MISSING_FILE_ID_MESSAGE);
  }
  return `/api/files/${encodeURIComponent(fileId)}`;
}
