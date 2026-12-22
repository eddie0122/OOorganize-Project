/**
 * Client for the internal `/api/pages` routes. Every request is a same-origin
 * cookie request; no tokens are read or written by JS. Responses are validated
 * before use and failures become {@link PageApiError} with fixed safe messages
 * (or the server's standard error message).
 */

export interface PageTitleTextItem {
  readonly type: "text";
  readonly text: {
    readonly content: string;
    readonly link: null;
  };
}

export type PageTitle = PageTitleTextItem[];

export type PageParentType = "workspace" | "page" | "block" | "data_source";

export interface PageSummary {
  readonly id: string;
  readonly workspaceId: string;
  readonly parentType: PageParentType;
  readonly parentId: string | null;
  readonly position: string;
  readonly title: PageTitle;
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

export interface PageTreeNode extends PageSummary {
  readonly children: PageTreeNode[];
}

export interface DeletePageResult {
  readonly ok: true;
  readonly page: PageSummary;
  readonly deletedPageIds: string[];
  readonly deletedFileIds: string[];
}

export interface FavoriteState {
  readonly pageId: string;
  readonly favorite: boolean;
}

export interface CreatePageInput {
  readonly parentType?: "workspace" | "page";
  readonly parentId?: string | null;
  readonly title?: string;
  readonly afterId?: string;
  readonly beforeId?: string;
}

export interface PageUpdateInput {
  readonly title?: string;
  readonly icon?: unknown;
  readonly cover?: unknown;
  readonly properties?: Record<string, unknown>;
}

export interface MovePageTarget {
  readonly parentType: "workspace" | "page";
  readonly parentId?: string | null;
  readonly afterId?: string;
  readonly beforeId?: string;
}

export type PageEventType =
  | "page.created"
  | "page.updated"
  | "page.moved"
  | "page.trashed"
  | "page.restored"
  | "page.deleted";

export interface PageEvent {
  readonly type: PageEventType;
  readonly page: PageSummary;
}

export type PageApiErrorKind = "http" | "network" | "invalid-response";

export interface PageApiErrorOptions {
  readonly status?: number | null;
  readonly code?: string;
  readonly requestId?: string;
}

/** A safe, typed page failure. Messages never contain raw exception text or response bodies. */
export class PageApiError extends Error {
  readonly kind: PageApiErrorKind;
  readonly status: number | null;
  readonly code: string;
  readonly requestId?: string;

  constructor(kind: PageApiErrorKind, message: string, options: PageApiErrorOptions = {}) {
    super(message);
    this.name = "PageApiError";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(value, key);
}

function isIsoDateString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function parseParentType(value: unknown): PageParentType | null {
  if (value === "workspace" || value === "page" || value === "block" || value === "data_source") {
    return value;
  }
  return null;
}

function parseTitleItem(value: unknown): PageTitleTextItem | null {
  if (!isRecord(value)) return null;
  if (value.type !== "text") return null;
  const text = value.text;
  if (!isRecord(text)) return null;
  if (typeof text.content !== "string") return null;
  if (!hasOwn(text, "link") || text.link !== null) return null;
  return { type: "text", text: { content: text.content, link: null } };
}

function parsePageTitle(value: unknown): PageTitle | null {
  if (!Array.isArray(value)) return null;
  const items: PageTitleTextItem[] = [];
  for (const entry of value) {
    const item = parseTitleItem(entry);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

/** Validates one strict 15-field page summary from an API or SSE body. */
export function parsePageSummary(value: unknown): PageSummary | null {
  if (!isRecord(value)) return null;
  const { id, workspaceId, parentType, parentId, position, title, icon, cover, properties } = value;
  if (typeof id !== "string" || typeof workspaceId !== "string") return null;
  const parsedParentType = parseParentType(parentType);
  if (parsedParentType === null) return null;
  if (!hasOwn(value, "parentId")) return null;
  if (!(parentId === null || typeof parentId === "string")) return null;
  if (typeof position !== "string") return null;
  const parsedTitle = parsePageTitle(title);
  if (parsedTitle === null) return null;
  if (!hasOwn(value, "icon") || !hasOwn(value, "cover")) return null;
  if (!isRecord(properties)) return null;
  if (typeof value.inTrash !== "boolean") return null;
  if (!hasOwn(value, "trashedAt")) return null;
  if (!(value.trashedAt === null || isIsoDateString(value.trashedAt))) return null;
  if (!hasOwn(value, "createdBy")) return null;
  if (!(value.createdBy === null || typeof value.createdBy === "string")) return null;
  if (!hasOwn(value, "lastEditedBy")) return null;
  if (!(value.lastEditedBy === null || typeof value.lastEditedBy === "string")) return null;
  if (!isIsoDateString(value.createdAt)) return null;
  if (!isIsoDateString(value.lastEditedAt)) return null;
  return {
    id,
    workspaceId,
    parentType: parsedParentType,
    parentId,
    position,
    title: parsedTitle,
    icon,
    cover,
    properties: { ...properties },
    inTrash: value.inTrash,
    trashedAt: value.trashedAt,
    createdBy: value.createdBy,
    lastEditedBy: value.lastEditedBy,
    createdAt: value.createdAt,
    lastEditedAt: value.lastEditedAt,
  };
}

function parsePageTreeNode(value: unknown): PageTreeNode | null {
  const summary = parsePageSummary(value);
  if (summary === null) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.children)) return null;
  const children: PageTreeNode[] = [];
  for (const child of record.children) {
    const parsed = parsePageTreeNode(child);
    if (parsed === null) return null;
    children.push(parsed);
  }
  return { ...summary, children };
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

interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}

function withSignal(options: RequestOptions, signal: AbortSignal | undefined): RequestOptions {
  return signal === undefined ? options : { ...options, signal };
}

async function sendRequest(path: string, options: RequestOptions = {}): Promise<Response> {
  const { method = "GET", body, signal } = options;
  const headers: Record<string, string> = { accept: "application/json" };
  const init: RequestInit = { method, credentials: "same-origin", headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  if (signal !== undefined) {
    init.signal = signal;
  }
  try {
    return await fetch(path, init);
  } catch {
    throw new PageApiError("network", NETWORK_ERROR_MESSAGE, {
      status: null,
      code: "network_error",
    });
  }
}

function invalidResponse(status: number | null): PageApiError {
  return new PageApiError("invalid-response", INVALID_RESPONSE_MESSAGE, {
    status,
    code: "invalid_response",
  });
}

async function httpErrorFromResponse(response: Response): Promise<PageApiError> {
  const json = await readJson(response);
  if (json.ok) {
    const parsed = parseErrorBody(json.body);
    if (parsed !== null) {
      return new PageApiError("http", parsed.message, {
        status: response.status,
        code: parsed.code,
        requestId: parsed.requestId,
      });
    }
  }
  return new PageApiError("http", `The request failed with status ${response.status}.`, {
    status: response.status,
    code: "http_error",
  });
}

function pageFromBody(body: unknown): PageSummary | null {
  if (!isRecord(body)) return null;
  return parsePageSummary(body.page);
}

function definedFields<T extends Record<string, unknown>>(input: T): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      body[key] = value;
    }
  }
  return body;
}

/** `GET /api/pages/tree` — the active page tree for the signed-in workspace. */
export async function fetchPageTree(signal?: AbortSignal): Promise<PageTreeNode[]> {
  const response = await sendRequest("/api/pages/tree", withSignal({ method: "GET" }, signal));
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  if (!json.ok || !isRecord(json.body) || !Array.isArray(json.body.pages)) {
    throw invalidResponse(response.status);
  }
  const pages: PageTreeNode[] = [];
  for (const entry of json.body.pages) {
    const parsed = parsePageTreeNode(entry);
    if (parsed === null) throw invalidResponse(response.status);
    pages.push(parsed);
  }
  return pages;
}

/** `GET /api/pages/:pageId` — one page summary. */
export async function getPage(pageId: string, signal?: AbortSignal): Promise<PageSummary> {
  const response = await sendRequest(
    `/api/pages/${encodeURIComponent(pageId)}`,
    withSignal({ method: "GET" }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const page = json.ok ? pageFromBody(json.body) : null;
  if (page === null) throw invalidResponse(response.status);
  return page;
}

/** `POST /api/pages` — creates a page at the workspace root or under a page. */
export async function createPage(
  input: CreatePageInput = {},
  signal?: AbortSignal,
): Promise<PageSummary> {
  const body = definedFields({
    parentType: input.parentType,
    parentId: input.parentId,
    title: input.title,
    afterId: input.afterId,
    beforeId: input.beforeId,
  });
  const response = await sendRequest("/api/pages", withSignal({ method: "POST", body }, signal));
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const page = json.ok ? pageFromBody(json.body) : null;
  if (page === null) throw invalidResponse(response.status);
  return page;
}

/** `PATCH /api/pages/:pageId` — last-write-wins metadata update. */
export async function updatePage(
  pageId: string,
  patch: PageUpdateInput,
  signal?: AbortSignal,
): Promise<PageSummary> {
  const body = definedFields({
    title: patch.title,
    icon: patch.icon,
    cover: patch.cover,
    properties: patch.properties,
  });
  const response = await sendRequest(
    `/api/pages/${encodeURIComponent(pageId)}`,
    withSignal({ method: "PATCH", body }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const page = json.ok ? pageFromBody(json.body) : null;
  if (page === null) throw invalidResponse(response.status);
  return page;
}

/** `POST /api/pages/:pageId/move` — reorders or reparents a page. */
export async function movePage(
  pageId: string,
  target: MovePageTarget,
  signal?: AbortSignal,
): Promise<PageSummary> {
  const body = definedFields({
    parentType: target.parentType,
    parentId: target.parentId,
    afterId: target.afterId,
    beforeId: target.beforeId,
  });
  const response = await sendRequest(
    `/api/pages/${encodeURIComponent(pageId)}/move`,
    withSignal({ method: "POST", body }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const page = json.ok ? pageFromBody(json.body) : null;
  if (page === null) throw invalidResponse(response.status);
  return page;
}

/** `GET /api/pages/trash` — the readable trashed pages for the signed-in workspace. */
export async function listTrash(signal?: AbortSignal): Promise<PageSummary[]> {
  const response = await sendRequest("/api/pages/trash", withSignal({ method: "GET" }, signal));
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  if (!json.ok || !isRecord(json.body) || !Array.isArray(json.body.pages)) {
    throw invalidResponse(response.status);
  }
  const pages: PageSummary[] = [];
  for (const entry of json.body.pages) {
    const parsed = parsePageSummary(entry);
    if (parsed === null) throw invalidResponse(response.status);
    pages.push(parsed);
  }
  return pages;
}

/** `GET /api/pages/favorites` — the signed-in user's active favorite pages. */
export async function listFavorites(signal?: AbortSignal): Promise<PageSummary[]> {
  const response = await sendRequest("/api/pages/favorites", withSignal({ method: "GET" }, signal));
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  if (!json.ok || !isRecord(json.body) || !Array.isArray(json.body.pages)) {
    throw invalidResponse(response.status);
  }
  const pages: PageSummary[] = [];
  for (const entry of json.body.pages) {
    const parsed = parsePageSummary(entry);
    if (parsed === null) throw invalidResponse(response.status);
    pages.push(parsed);
  }
  return pages;
}

/** `POST /api/pages/:pageId/favorite` — idempotently adds or removes a favorite. */
export async function setFavorite(
  pageId: string,
  favorite: boolean,
  signal?: AbortSignal,
): Promise<FavoriteState> {
  const response = await sendRequest(
    `/api/pages/${encodeURIComponent(pageId)}/favorite`,
    withSignal({ method: "POST", body: { favorite } }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  if (
    !json.ok ||
    !isRecord(json.body) ||
    typeof json.body.pageId !== "string" ||
    json.body.pageId !== pageId ||
    typeof json.body.favorite !== "boolean"
  ) {
    throw invalidResponse(response.status);
  }
  return { pageId: json.body.pageId, favorite: json.body.favorite };
}

/** `POST /api/pages/:pageId/trash` — moves a page and its active descendants to trash. */
export async function trashPage(pageId: string, signal?: AbortSignal): Promise<PageSummary> {
  const response = await sendRequest(
    `/api/pages/${encodeURIComponent(pageId)}/trash`,
    withSignal({ method: "POST", body: {} }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const page = json.ok ? pageFromBody(json.body) : null;
  if (page === null) throw invalidResponse(response.status);
  return page;
}

/** `POST /api/pages/:pageId/restore` — restores a trashed page and its ancestors. */
export async function restorePage(pageId: string, signal?: AbortSignal): Promise<PageSummary> {
  const response = await sendRequest(
    `/api/pages/${encodeURIComponent(pageId)}/restore`,
    withSignal({ method: "POST", body: {} }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const page = json.ok ? pageFromBody(json.body) : null;
  if (page === null) throw invalidResponse(response.status);
  return page;
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const strings: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    strings.push(entry);
  }
  return strings;
}

/** `DELETE /api/pages/:pageId` — owner-only permanent deletion of a trashed page. */
export async function deletePagePermanently(
  pageId: string,
  signal?: AbortSignal,
): Promise<DeletePageResult> {
  const response = await sendRequest(
    `/api/pages/${encodeURIComponent(pageId)}`,
    withSignal({ method: "DELETE" }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  if (!json.ok || !isRecord(json.body) || json.body.ok !== true) {
    throw invalidResponse(response.status);
  }
  const page = parsePageSummary(json.body.page);
  const deletedPageIds = parseStringArray(json.body.deletedPageIds);
  const deletedFileIds = parseStringArray(json.body.deletedFileIds);
  if (page === null || deletedPageIds === null || deletedFileIds === null) {
    throw invalidResponse(response.status);
  }
  return { ok: true, page, deletedPageIds, deletedFileIds };
}

/** Defensively extracts plain text from a stored rich title; never throws. */
export function pageTitleText(title: unknown): string {
  if (!Array.isArray(title)) return "";
  let result = "";
  for (const item of title) {
    if (!isRecord(item)) continue;
    if (item.type !== "text") continue;
    const text = item.text;
    if (!isRecord(text)) continue;
    if (typeof text.content !== "string") continue;
    result += text.content;
  }
  return result;
}

const PAGE_EVENT_TYPES: readonly PageEventType[] = [
  "page.created",
  "page.updated",
  "page.moved",
  "page.trashed",
  "page.restored",
  "page.deleted",
];

function isPageEventType(value: string): value is PageEventType {
  return (PAGE_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * Parses one SSE metadata event payload. `data` is the raw JSON string from
 * the event frame; malformed JSON or shapes return `null` and never throw.
 */
export function parsePageEvent(eventType: string, data: unknown): PageEvent | null {
  if (!isPageEventType(eventType)) return null;
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.type !== eventType) return null;
  const page = parsePageSummary(parsed.page);
  if (page === null) return null;
  return { type: eventType, page };
}
