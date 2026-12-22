import type { Database } from "@ooorganize/db";
import { blocks, pages } from "@ooorganize/db/schema";
import { sanitizeText } from "@ooorganize/editor";
import { and, asc, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { PageForbiddenError, PageValidationError } from "./pageErrors.js";
import {
  type PageJsonValue,
  type PageSummary,
  type PageTitle,
  type PageTitleTextItem,
  titlePlainText,
} from "./pages.js";
import { type Action, type AuthUser, can, type Resource } from "./permissions.js";

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;
export const MAX_SEARCH_QUERY_LENGTH = 200;
export const SEARCH_SNIPPET_MAX_LENGTH = 120;

const ELLIPSIS = "…";
const CANDIDATE_CAP = MAX_SEARCH_LIMIT * 2;

export type SearchMatchKind = "title" | "property" | "block";

export interface SearchMatch {
  kind: SearchMatchKind;
  snippet: string;
  blockId?: string;
}

export interface SearchResult {
  page: PageSummary;
  match: SearchMatch;
}

export interface SearchOptions {
  limit?: number;
}

type PageRow = typeof pages.$inferSelect;

/** Authorizes an action through `can()` and throws the typed denial error on failure. */
function authorize(actor: AuthUser | null, action: Action, resource: Resource): AuthUser {
  if (!can(actor, action, resource)) {
    throw new PageForbiddenError();
  }
  if (actor === null) {
    // `can()` denies null actors; this branch only narrows the type.
    throw new PageForbiddenError();
  }
  return actor;
}

/**
 * Escapes `\`, `%` and `_` so user text matches literally under
 * `ILIKE ... ESCAPE '\'`.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function toParentType(value: string): PageSummary["parentType"] {
  switch (value) {
    case "workspace":
    case "page":
    case "block":
    case "data_source":
      return value;
    default:
      return "page";
  }
}

function toPageJsonValue(value: unknown): PageJsonValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => toPageJsonValue(entry));
  }
  if (typeof value === "object") {
    const entries: Array<[string, PageJsonValue]> = [];
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      entries.push([key, toPageJsonValue(entry)]);
    }
    return Object.fromEntries(entries);
  }
  return null;
}

function toPageTitle(value: unknown): PageTitle {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: PageTitle = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (record.type !== "text") {
      continue;
    }
    const text = record.text;
    if (typeof text !== "object" || text === null) {
      continue;
    }
    const content = (text as Record<string, unknown>).content;
    if (typeof content !== "string") {
      continue;
    }
    const textItem: PageTitleTextItem = { type: "text", text: { content, link: null } };
    result.push(textItem);
  }
  return result;
}

function toPageProperties(value: unknown): Record<string, PageJsonValue> {
  if (!isPlainObject(value)) {
    return {};
  }
  const entries: Array<[string, PageJsonValue]> = [];
  for (const [key, entry] of Object.entries(value)) {
    entries.push([key, toPageJsonValue(entry)]);
  }
  return Object.fromEntries(entries);
}

/**
 * Defensive `PageSummary` mapper mirroring `pages.ts` (which is not writable by
 * this subtask). Tests assert equality with `readPage` so the shapes cannot drift.
 */
function toSearchPageSummary(row: PageRow): PageSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    parentType: toParentType(row.parentType),
    parentId: row.parentId,
    position: row.position,
    title: toPageTitle(row.title),
    icon: toPageJsonValue(row.icon),
    cover: toPageJsonValue(row.cover),
    properties: toPageProperties(row.properties),
    inTrash: row.inTrash,
    trashedAt: row.trashedAt,
    createdBy: row.createdBy,
    lastEditedBy: row.lastEditedBy,
    createdAt: row.createdAt,
    lastEditedAt: row.lastEditedAt,
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slices `[start, end)` without leaving a lone surrogate at either boundary.
 * Boundaries only move inward, so the result never exceeds the requested span.
 */
function safeExcerptBounds(text: string, start: number, end: number): [number, number] {
  let safeStart = Math.max(0, Math.min(start, text.length));
  let safeEnd = Math.max(safeStart, Math.min(end, text.length));
  if (safeStart > 0 && safeStart < text.length && isLowSurrogate(text.charCodeAt(safeStart))) {
    safeStart += 1;
  }
  if (safeEnd > safeStart && isLowSurrogate(text.charCodeAt(safeEnd))) {
    safeEnd -= 1;
  }
  if (safeEnd > safeStart && isHighSurrogate(text.charCodeAt(safeEnd - 1))) {
    safeEnd -= 1;
  }
  return [safeStart, safeEnd];
}

/** Removes NUL/unpaired surrogates and C0/C1 control characters (except tab/newline). */
function cleanSnippetText(text: string): string {
  const sanitized = sanitizeText(text);
  let result = "";
  for (let index = 0; index < sanitized.length; index += 1) {
    const code = sanitized.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      result += sanitized.charAt(index);
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    result += sanitized.charAt(index);
  }
  return result;
}

/**
 * Builds a bounded plain-text window centered on the first case-insensitive
 * match of `query`, with ellipses when truncated. Never returns HTML.
 */
function buildSnippet(text: string, query: string): string {
  const safe = cleanSnippetText(text);
  const maxLength = SEARCH_SNIPPET_MAX_LENGTH;
  if (safe.length <= maxLength) {
    return safe;
  }

  const lowerText = safe.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const matchStart = lowerQuery.length === 0 ? -1 : lowerText.indexOf(lowerQuery);
  const innerBudget = maxLength - 2;

  let start: number;
  let end: number;
  if (matchStart === -1) {
    start = 0;
    end = innerBudget;
  } else {
    const matchedLength = Math.min(query.length, safe.length - matchStart);
    const context = Math.max(0, innerBudget - matchedLength);
    start = matchStart - Math.floor(context / 2);
    if (start + innerBudget > safe.length) {
      start = safe.length - innerBudget;
    }
    start = Math.max(0, start);
    end = start + innerBudget;
  }

  const [safeStart, safeEnd] = safeExcerptBounds(safe, start, end);
  const leading = safeStart > 0 ? ELLIPSIS : "";
  const trailing = safeEnd < safe.length ? ELLIPSIS : "";
  return `${leading}${safe.slice(safeStart, safeEnd)}${trailing}`;
}

function normalizeOptions(options: SearchOptions): number {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new PageValidationError("Search options must be an object.");
  }
  const rawLimit: unknown = (options as { limit?: unknown }).limit;
  if (rawLimit === undefined) {
    return DEFAULT_SEARCH_LIMIT;
  }
  if (
    typeof rawLimit !== "number" ||
    !Number.isFinite(rawLimit) ||
    !Number.isInteger(rawLimit) ||
    rawLimit < 1
  ) {
    throw new PageValidationError("Search limit must be a positive integer.");
  }
  return Math.min(rawLimit, MAX_SEARCH_LIMIT);
}

const KIND_RANK: Readonly<Record<SearchMatchKind, number>> = {
  title: 0,
  property: 1,
  block: 2,
};

/**
 * Searches active pages in the actor's workspace across SQL titles (all text
 * items), properties JSON text and the derived `blocks.plain_text` projection.
 * Read-only, workspace-scoped and filtered through `can()`.
 */
export async function searchWorkspace(
  db: Database,
  actor: AuthUser | null,
  query: string,
  options: SearchOptions = {},
): Promise<SearchResult[]> {
  const user = authorize(actor, "search.read", {
    type: "workspace",
    workspaceId: actor?.workspaceId ?? "",
  });

  if (typeof query !== "string") {
    throw new PageValidationError("Search query must be text.");
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new PageValidationError(
      `Search query must be at most ${MAX_SEARCH_QUERY_LENGTH} characters.`,
    );
  }
  if (sanitizeText(trimmed) !== trimmed) {
    throw new PageValidationError("Search query contains unsupported characters.");
  }

  const limit = normalizeOptions(options);
  const pattern = `%${escapeLikePattern(trimmed)}%`;

  const titleTextExpression = sql`coalesce((select string_agg(item->'text'->>'content', '' order by ord) from jsonb_array_elements(case when jsonb_typeof(${pages.title}) = 'array' then ${pages.title} else '[]'::jsonb end) with ordinality as items(item, ord) where item->>'type' = 'text' and jsonb_typeof(item->'text') = 'object' and jsonb_typeof(item->'text'->'content') = 'string'), '')`;
  const titleMatchExpression = sql<boolean>`(${titleTextExpression}) ilike ${pattern} escape '\\'`;

  const pageCandidates = await db
    .select({
      ...getTableColumns(pages),
      titleMatch: titleMatchExpression,
    })
    .from(pages)
    .where(
      and(
        eq(pages.workspaceId, user.workspaceId),
        eq(pages.inTrash, false),
        sql`(${titleMatchExpression} or ${pages.properties}::text ilike ${pattern} escape '\\')`,
      ),
    )
    .orderBy(desc(pages.lastEditedAt), asc(pages.id))
    .limit(CANDIDATE_CAP);

  const rankedBlocks = db
    .select({
      blockId: blocks.id,
      pageId: blocks.pageId,
      plainText: blocks.plainText,
      rowNumber:
        sql<number>`row_number() over (partition by ${blocks.pageId} order by ${blocks.position} asc, ${blocks.id} asc)`.as(
          "rn",
        ),
    })
    .from(blocks)
    .where(sql`${blocks.plainText} ilike ${pattern} escape '\\'`)
    .as("ranked_blocks");

  const blockCandidates = await db
    .select({
      ...getTableColumns(pages),
      blockId: rankedBlocks.blockId,
      plainText: rankedBlocks.plainText,
    })
    .from(rankedBlocks)
    .innerJoin(pages, eq(pages.id, rankedBlocks.pageId))
    .where(
      and(
        sql`${rankedBlocks.rowNumber} = 1`,
        eq(pages.workspaceId, user.workspaceId),
        eq(pages.inTrash, false),
      ),
    )
    .orderBy(desc(pages.lastEditedAt), asc(pages.id))
    .limit(CANDIDATE_CAP);

  const results = new Map<string, SearchResult>();

  const isVisiblePage = (row: PageRow): boolean =>
    row.workspaceId === user.workspaceId &&
    row.inTrash === false &&
    can(user, "page.read", {
      type: "page",
      workspaceId: row.workspaceId,
      inTrash: row.inTrash,
    });

  for (const candidate of pageCandidates) {
    if (results.has(candidate.id) || !isVisiblePage(candidate)) {
      continue;
    }
    const match =
      candidate.titleMatch === true
        ? {
            kind: "title" as const,
            snippet: buildSnippet(titlePlainText(candidate.title), trimmed),
          }
        : {
            kind: "property" as const,
            snippet: buildSnippet(JSON.stringify(candidate.properties), trimmed),
          };
    results.set(candidate.id, { page: toSearchPageSummary(candidate), match });
  }

  for (const candidate of blockCandidates) {
    if (results.has(candidate.id) || !isVisiblePage(candidate)) {
      continue;
    }
    results.set(candidate.id, {
      page: toSearchPageSummary(candidate),
      match: {
        kind: "block",
        snippet: buildSnippet(candidate.plainText, trimmed),
        blockId: candidate.blockId,
      },
    });
  }

  return [...results.values()]
    .sort((left, right) => {
      const kindDelta = KIND_RANK[left.match.kind] - KIND_RANK[right.match.kind];
      if (kindDelta !== 0) {
        return kindDelta;
      }
      const editedDelta = right.page.lastEditedAt.getTime() - left.page.lastEditedAt.getTime();
      if (editedDelta !== 0) {
        return editedDelta;
      }
      if (left.page.id < right.page.id) return -1;
      if (left.page.id > right.page.id) return 1;
      return 0;
    })
    .slice(0, limit);
}
