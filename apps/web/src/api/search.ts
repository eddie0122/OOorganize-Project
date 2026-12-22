/**
 * Client for the internal `GET /api/search` route. Every request is a
 * same-origin cookie request; no tokens or storage are used. Responses are
 * validated strictly before use and failures become {@link SearchApiError}
 * with fixed safe messages (or the server's standard error message).
 */
import {
  PageApiError,
  type PageApiErrorKind,
  type PageApiErrorOptions,
  type PageSummary,
  parsePageSummary,
} from "./pages.js";

export type SearchMatchKind = "title" | "property" | "block";

export interface SearchMatch {
  readonly kind: SearchMatchKind;
  readonly snippet: string;
  readonly blockId?: string;
}

export interface SearchResult {
  readonly page: PageSummary;
  readonly match: SearchMatch;
}

export interface SearchOptions {
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

const NETWORK_ERROR_MESSAGE = "Could not reach the server. Check your connection and try again.";
const INVALID_RESPONSE_MESSAGE = "The server returned an unexpected response.";

/** A safe, typed search failure. `instanceof PageApiError` remains true. */
export class SearchApiError extends PageApiError {
  constructor(kind: PageApiErrorKind, message: string, options: PageApiErrorOptions = {}) {
    super(kind, message, options);
    this.name = "SearchApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(value, key);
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

function invalidResponse(status: number | null): SearchApiError {
  return new SearchApiError("invalid-response", INVALID_RESPONSE_MESSAGE, {
    status,
    code: "invalid_response",
  });
}

async function httpErrorFromResponse(response: Response): Promise<SearchApiError> {
  const json = await readJson(response);
  if (json.ok) {
    const parsed = parseErrorBody(json.body);
    if (parsed !== null) {
      return new SearchApiError("http", parsed.message, {
        status: response.status,
        code: parsed.code,
        requestId: parsed.requestId,
      });
    }
  }
  return new SearchApiError("http", `The request failed with status ${response.status}.`, {
    status: response.status,
    code: "http_error",
  });
}

function parseMatchKind(value: unknown): SearchMatchKind | null {
  return value === "title" || value === "property" || value === "block" ? value : null;
}

function parseSearchMatch(value: unknown): SearchMatch | null {
  if (!isRecord(value)) return null;
  const kind = parseMatchKind(value.kind);
  if (kind === null) return null;
  if (typeof value.snippet !== "string") return null;
  if (kind === "block") {
    if (typeof value.blockId !== "string" || value.blockId.length === 0) return null;
    return { kind, snippet: value.snippet, blockId: value.blockId };
  }
  if (hasOwn(value, "blockId")) return null;
  return { kind, snippet: value.snippet };
}

function parseSearchResult(value: unknown): SearchResult | null {
  if (!isRecord(value)) return null;
  const page = parsePageSummary(value.page);
  if (page === null) return null;
  const match = parseSearchMatch(value.match);
  if (match === null) return null;
  return { page, match };
}

/**
 * `GET /api/search?q=<query>&limit=<n>` — searches active pages in the
 * signed-in workspace. An empty or whitespace-only query returns `[]` without
 * making a request.
 */
export async function searchPages(
  query: string,
  options: SearchOptions = {},
): Promise<SearchResult[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];

  const params = new URLSearchParams();
  params.set("q", trimmed);
  if (options.limit !== undefined) {
    params.set("limit", String(options.limit));
  }

  const headers: Record<string, string> = { accept: "application/json" };
  const init: RequestInit = {
    method: "GET",
    credentials: "same-origin",
    headers,
  };
  if (options.signal !== undefined) {
    init.signal = options.signal;
  }

  let response: Response;
  try {
    response = await fetch(`/api/search?${params.toString()}`, init);
  } catch {
    throw new SearchApiError("network", NETWORK_ERROR_MESSAGE, {
      status: null,
      code: "network_error",
    });
  }
  if (!response.ok) throw await httpErrorFromResponse(response);

  const json = await readJson(response);
  if (!json.ok || !isRecord(json.body) || !Array.isArray(json.body.results)) {
    throw invalidResponse(response.status);
  }
  const results: SearchResult[] = [];
  for (const entry of json.body.results) {
    const parsed = parseSearchResult(entry);
    if (parsed === null) throw invalidResponse(response.status);
    results.push(parsed);
  }
  return results;
}
