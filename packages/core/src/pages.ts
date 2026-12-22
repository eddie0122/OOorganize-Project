import type { Database } from "@ooorganize/db";
import { blocks, documents, files, pageFavorites, pages } from "@ooorganize/db/schema";
import {
  blocksToYDoc,
  createInitialPageContent,
  type EditorBlock,
  type EditorPartialBlock,
  type InitialPageContent,
  projectBlocks,
  sanitizeText,
  yDocToBlocks,
} from "@ooorganize/editor";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import * as Y from "yjs";
import type { FileStorage } from "./files.js";
import { fractionalIndexBetween } from "./fractionalIndex.js";
import { newId, parseId } from "./ids.js";
import { PageForbiddenError, PageNotFoundError, PageValidationError } from "./pageErrors.js";
import { type Action, type AuthUser, can, type Resource } from "./permissions.js";

const TITLE_MAX_LENGTH = 2000;
const MAX_PROPERTY_JSON_BYTES = 64 * 1024;
const MAX_PROPERTY_JSON_DEPTH = 64;

const PAGE_PARENT_TYPES = ["workspace", "page", "block", "data_source"] as const;
export type PageParentType = (typeof PAGE_PARENT_TYPES)[number];
type PhaseOneParentType = "workspace" | "page";

export type PageTitleTextItem = {
  type: "text";
  text: { content: string; link: null };
};
export type PageTitle = PageTitleTextItem[];

export type PageJsonValue =
  null | boolean | number | string | PageJsonValue[] | { [key: string]: PageJsonValue };

export interface PageSummary {
  id: string;
  workspaceId: string;
  parentType: "workspace" | "page" | "block" | "data_source";
  parentId: string | null;
  position: string;
  title: PageTitle;
  icon: PageJsonValue;
  cover: PageJsonValue;
  properties: Record<string, PageJsonValue>;
  inTrash: boolean;
  trashedAt: Date | null;
  createdBy: string | null;
  lastEditedBy: string | null;
  createdAt: Date;
  lastEditedAt: Date;
}

export interface PageTreeNode extends PageSummary {
  children: PageTreeNode[];
}

export type PermanentDeleteResult = {
  page: PageSummary;
  deletedPageIds: string[];
  deletedFileIds: string[];
};

export interface CreatePageInput {
  parentType?: "workspace" | "page";
  parentId?: string | null;
  title?: string;
  afterId?: string;
  beforeId?: string;
}

export interface PageUpdateInput {
  title?: string;
  icon?: PageJsonValue;
  cover?: PageJsonValue;
  properties?: Record<string, PageJsonValue>;
}

export interface MovePageTarget {
  parentType: "workspace" | "page";
  parentId?: string | null;
  afterId?: string;
  beforeId?: string;
}

export interface PageFavoriteState {
  readonly pageId: string;
  readonly favorite: boolean;
}

type PageRow = typeof pages.$inferSelect;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const POSITION_ORDER = sql`${pages.position} collate "C"`;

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new PageValidationError(`${label} must be an object.`);
  }
  return value;
}

function isUnsafeString(value: string): boolean {
  return sanitizeText(value) !== value;
}

function toParentType(value: string): PageParentType {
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
    result.push({ type: "text", text: { content, link: null } });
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

function toPageSummary(row: PageRow): PageSummary {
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

function comparePagePosition(
  left: { position: string; id: string },
  right: { position: string; id: string },
): number {
  if (left.position < right.position) return -1;
  if (left.position > right.position) return 1;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function validateJsonValue(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
  label: string,
): void {
  if (value === null) {
    return;
  }
  const valueType = typeof value;
  if (valueType === "boolean") {
    return;
  }
  if (valueType === "number") {
    if (!Number.isFinite(value as number)) {
      throw new PageValidationError(`${label} must contain only finite numbers.`);
    }
    return;
  }
  if (valueType === "string") {
    if (isUnsafeString(value as string)) {
      throw new PageValidationError(`${label} contains unsupported characters.`);
    }
    return;
  }
  if (valueType !== "object") {
    throw new PageValidationError(`${label} must be JSON-serializable.`);
  }
  const object = value as object;
  if (ancestors.has(object)) {
    throw new PageValidationError(`${label} must not contain circular references.`);
  }
  if (depth >= MAX_PROPERTY_JSON_DEPTH) {
    throw new PageValidationError(`${label} is nested too deeply.`);
  }
  ancestors.add(object);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        validateJsonValue(item, depth + 1, ancestors, label);
      }
      return;
    }
    if (!isPlainObject(value)) {
      throw new PageValidationError(`${label} must be JSON-serializable.`);
    }
    for (const [key, entry] of Object.entries(value)) {
      if (isUnsafeString(key)) {
        throw new PageValidationError(`${label} contains an unsupported key.`);
      }
      validateJsonValue(entry, depth + 1, ancestors, label);
    }
  } finally {
    ancestors.delete(object);
  }
}

function validateJsonField(value: unknown, label: string): void {
  validateJsonValue(value, 0, new Set<object>(), label);
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new PageValidationError(`${label} must be JSON-serializable.`);
  }
  if (serialized === undefined) {
    throw new PageValidationError(`${label} must be JSON-serializable.`);
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_PROPERTY_JSON_BYTES) {
    throw new PageValidationError(`${label} must be at most 64 KiB.`);
  }
}

function optionalPageBound(value: unknown, label: string): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw new PageValidationError(`${label} must be a page id.`);
  }
  const parsed = parseId(value);
  if (parsed === null) {
    throw new PageValidationError(`${label} must be a valid page id.`);
  }
  return parsed;
}

/**
 * Validates a plain-text title and converts it to the rich `PageTitle` shape.
 * Rejects non-strings, NUL/unpaired surrogates and titles over 2000 UTF-16
 * code units; empty text becomes `[]`.
 */
export function titleFromPlainText(text: string): PageTitle {
  if (typeof text !== "string") {
    throw new PageValidationError("Title must be text.");
  }
  if (text.length > TITLE_MAX_LENGTH) {
    throw new PageValidationError(`Title must be at most ${TITLE_MAX_LENGTH} characters.`);
  }
  if (isUnsafeString(text)) {
    throw new PageValidationError("Title contains unsupported characters.");
  }
  if (text.length === 0) {
    return [];
  }
  return [{ type: "text", text: { content: text, link: null } }];
}

/** Defensively extracts plain text from a stored rich title; never throws. */
export function titlePlainText(title: unknown): string {
  if (!Array.isArray(title)) {
    return "";
  }
  let result = "";
  for (const item of title) {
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
    if (typeof content === "string") {
      result += content;
    }
  }
  return result;
}

interface ValidatedPageUpdate {
  title?: PageTitle;
  icon?: PageJsonValue;
  cover?: PageJsonValue;
  properties?: Record<string, PageJsonValue>;
}

const RECOGNIZED_UPDATE_FIELDS: ReadonlySet<string> = new Set([
  "title",
  "icon",
  "cover",
  "properties",
]);

function validatePagePatch(patch: unknown): ValidatedPageUpdate {
  const record = requireRecord(patch, "Page update");
  for (const key of Object.keys(record)) {
    if (!RECOGNIZED_UPDATE_FIELDS.has(key)) {
      throw new PageValidationError("Page update contains an unknown field.");
    }
  }
  const result: ValidatedPageUpdate = {};
  let provided = 0;

  const rawTitle = record.title;
  if (rawTitle !== undefined) {
    if (typeof rawTitle !== "string") {
      throw new PageValidationError("Title must be text.");
    }
    result.title = titleFromPlainText(rawTitle);
    provided += 1;
  }

  const rawIcon = record.icon;
  if (rawIcon !== undefined) {
    validateJsonField(rawIcon, "Icon");
    result.icon = rawIcon as PageJsonValue;
    provided += 1;
  }

  const rawCover = record.cover;
  if (rawCover !== undefined) {
    validateJsonField(rawCover, "Cover");
    result.cover = rawCover as PageJsonValue;
    provided += 1;
  }

  const rawProperties = record.properties;
  if (rawProperties !== undefined) {
    if (!isPlainObject(rawProperties)) {
      throw new PageValidationError("Properties must be a JSON object.");
    }
    validateJsonField(rawProperties, "Properties");
    result.properties = rawProperties as Record<string, PageJsonValue>;
    provided += 1;
  }

  if (provided === 0) {
    throw new PageValidationError("Page update must include at least one field.");
  }
  return result;
}

interface ValidatedMoveTarget {
  parentType: PhaseOneParentType;
  parentId: string | null;
  afterId: string | null;
  beforeId: string | null;
}

function validateMoveTarget(target: unknown): ValidatedMoveTarget {
  const record = requireRecord(target, "Move target");
  const rawParentType = record.parentType;
  if (rawParentType !== "workspace" && rawParentType !== "page") {
    throw new PageValidationError("Parent type must be workspace or page.");
  }
  let parentId: string | null = null;
  const rawParentId = record.parentId;
  if (rawParentType === "workspace") {
    if (rawParentId !== undefined && rawParentId !== null) {
      throw new PageValidationError("A workspace root page cannot have a parent id.");
    }
  } else {
    if (typeof rawParentId !== "string") {
      throw new PageValidationError("A nested page needs a valid parent page id.");
    }
    parentId = parseId(rawParentId);
    if (parentId === null) {
      throw new PageValidationError("Parent id must be a valid page id.");
    }
  }
  const afterId = optionalPageBound(record.afterId, "After id");
  const beforeId = optionalPageBound(record.beforeId, "Before id");
  if (afterId !== null && beforeId !== null && afterId === beforeId) {
    throw new PageValidationError("After and before ids must be different pages.");
  }
  return { parentType: rawParentType, parentId, afterId, beforeId };
}

type PositionedSibling = { id: string; position: string };

/**
 * Computes the fractional position for a page inserted into an ordered sibling
 * list, honoring `afterId`/`beforeId`. Equal-position bounds fail with a typed
 * validation error; append/prepend still work.
 */
function resolveNewPosition(
  siblings: readonly PositionedSibling[],
  afterId: string | null,
  beforeId: string | null,
): string {
  if (afterId !== null && beforeId !== null) {
    if (afterId === beforeId) {
      throw new PageValidationError("After and before ids must be different pages.");
    }
    const afterIndex = siblings.findIndex((sibling) => sibling.id === afterId);
    const beforeIndex = siblings.findIndex((sibling) => sibling.id === beforeId);
    if (afterIndex === -1 || beforeIndex === -1) {
      throw new PageValidationError("Position bounds must be pages in the same parent.");
    }
    const after = siblings[afterIndex] as PositionedSibling;
    const before = siblings[beforeIndex] as PositionedSibling;
    if (!(after.position < before.position)) {
      throw new PageValidationError("Position bounds must be strictly ordered.");
    }
    return fractionalIndexBetween(after.position, before.position);
  }
  if (afterId !== null) {
    const index = siblings.findIndex((sibling) => sibling.id === afterId);
    if (index === -1) {
      throw new PageValidationError("After id must be a page in the same parent.");
    }
    const after = siblings[index] as PositionedSibling;
    const next = siblings[index + 1];
    return fractionalIndexBetween(after.position, next?.position ?? null);
  }
  if (beforeId !== null) {
    const index = siblings.findIndex((sibling) => sibling.id === beforeId);
    if (index === -1) {
      throw new PageValidationError("Before id must be a page in the same parent.");
    }
    const before = siblings[index] as PositionedSibling;
    const previous = siblings[index - 1];
    return fractionalIndexBetween(previous?.position ?? null, before.position);
  }
  const last = siblings[siblings.length - 1];
  return fractionalIndexBetween(last?.position ?? null, null);
}

async function selectActiveSiblings(
  tx: Transaction,
  workspaceId: string,
  parentType: PhaseOneParentType,
  parentId: string | null,
  excludePageId?: string,
): Promise<PositionedSibling[]> {
  const conditions = [
    eq(pages.workspaceId, workspaceId),
    eq(pages.parentType, parentType),
    parentId === null ? isNull(pages.parentId) : eq(pages.parentId, parentId),
    eq(pages.inTrash, false),
  ];
  if (excludePageId !== undefined) {
    conditions.push(ne(pages.id, excludePageId));
  }
  const rows = await tx
    .select()
    .from(pages)
    .where(and(...conditions))
    .orderBy(POSITION_ORDER, asc(pages.id));
  return [...rows].sort(comparePagePosition);
}

/**
 * Recursively strips every block id (including nested `children`) so a copied
 * document gets fresh generated ids from `blocksToYDoc`.
 */
function stripBlockIds(sourceBlocks: readonly EditorBlock[]): EditorPartialBlock[] {
  return sourceBlocks.map((block) => {
    const partial: EditorPartialBlock = { ...block };
    delete partial.id;
    const children = block.children as readonly EditorBlock[] | undefined;
    if (Array.isArray(children)) {
      partial.children = stripBlockIds(children);
    }
    return partial;
  });
}

/**
 * Copies a page's Yjs document with fresh block ids, or falls back to fresh
 * initial content when the document row is missing, empty or corrupt. Only
 * document decode/convert errors trigger the fallback; DB errors propagate.
 */
async function copyPageDocument(
  tx: Transaction,
  sourcePageId: string,
): Promise<InitialPageContent> {
  const [sourceDocument] = await tx
    .select()
    .from(documents)
    .where(eq(documents.pageId, sourcePageId));
  if (sourceDocument === undefined || sourceDocument.state.byteLength === 0) {
    return createInitialPageContent();
  }
  let sourceDoc: Y.Doc | null = null;
  let copiedDoc: Y.Doc | null = null;
  try {
    sourceDoc = new Y.Doc();
    Y.applyUpdate(sourceDoc, sourceDocument.state);
    const stripped = stripBlockIds(yDocToBlocks(sourceDoc));
    copiedDoc = blocksToYDoc(stripped);
    const state = Y.encodeStateAsUpdate(copiedDoc);
    const projected = projectBlocks(copiedDoc);
    return { state, blocks: projected };
  } catch {
    return createInitialPageContent();
  } finally {
    copiedDoc?.destroy();
    sourceDoc?.destroy();
  }
}

/**
 * Creates a page with fractional ordering, an initial Yjs document state and
 * the matching initial `blocks` projection in one transaction.
 */
export async function createPage(
  db: Database,
  actor: AuthUser | null,
  input: CreatePageInput = {},
): Promise<PageSummary> {
  const user = authorize(actor, "page.create", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  const record = requireRecord(input, "Page input");

  const rawParentType = record.parentType;
  if (rawParentType !== undefined && rawParentType !== "workspace" && rawParentType !== "page") {
    throw new PageValidationError("Parent type must be workspace or page.");
  }
  const rawParentId = record.parentId;
  const parentType: PhaseOneParentType =
    rawParentType ?? (rawParentId === undefined || rawParentId === null ? "workspace" : "page");

  let normalizedParentId: string | null = null;
  if (parentType === "workspace") {
    if (rawParentId !== undefined && rawParentId !== null) {
      throw new PageValidationError("A workspace root page cannot have a parent id.");
    }
  } else {
    if (typeof rawParentId !== "string") {
      throw new PageValidationError("A nested page needs a valid parent page id.");
    }
    normalizedParentId = parseId(rawParentId);
    if (normalizedParentId === null) {
      throw new PageValidationError("Parent id must be a valid page id.");
    }
  }

  const rawTitle = record.title;
  if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== "string") {
    throw new PageValidationError("Title must be text.");
  }
  const title = titleFromPlainText(rawTitle ?? "");

  const afterId = optionalPageBound(record.afterId, "After id");
  const beforeId = optionalPageBound(record.beforeId, "Before id");
  if (afterId !== null && beforeId !== null && afterId === beforeId) {
    throw new PageValidationError("After and before ids must be different pages.");
  }

  return db.transaction(async (tx) => {
    const workspaceId = user.workspaceId;
    if (parentType === "page") {
      const parentPageId = normalizedParentId;
      if (parentPageId === null) {
        throw new PageValidationError("A nested page needs a valid parent page id.");
      }
      const [parent] = await tx.select().from(pages).where(eq(pages.id, parentPageId));
      if (parent === undefined || parent.workspaceId !== workspaceId) {
        throw new PageValidationError("Parent page is not available.");
      }
      if (parent.inTrash) {
        throw new PageValidationError("Parent page is not available.");
      }
      if (parent.parentType !== "workspace" && parent.parentType !== "page") {
        throw new PageValidationError("Parent page type is not supported.");
      }
      if (
        !can(user, "page.create", {
          type: "page",
          workspaceId,
          inTrash: parent.inTrash,
        })
      ) {
        throw new PageForbiddenError();
      }
    }

    const siblings = await selectActiveSiblings(tx, workspaceId, parentType, normalizedParentId);
    const position = resolveNewPosition(siblings, afterId, beforeId);
    const now = new Date();
    const pageId = newId();

    const [inserted] = await tx
      .insert(pages)
      .values({
        id: pageId,
        workspaceId,
        parentType,
        parentId: normalizedParentId,
        position,
        title,
        icon: null,
        cover: null,
        properties: {},
        inTrash: false,
        trashedAt: null,
        createdBy: user.userId,
        lastEditedBy: user.userId,
        createdAt: now,
        lastEditedAt: now,
      })
      .returning();
    if (inserted === undefined) {
      throw new PageValidationError("Page could not be created.");
    }

    const content = createInitialPageContent();
    await tx.insert(documents).values({ pageId, state: content.state, updatedAt: now });
    if (content.blocks.length > 0) {
      await tx.insert(blocks).values(
        content.blocks.map((block) => ({
          id: block.id,
          pageId,
          parentBlockId: block.parentBlockId,
          position: block.position,
          type: block.type,
          data: block.data,
          plainText: block.plainText,
          hasChildren: block.hasChildren,
          createdBy: user.userId,
          lastEditedBy: user.userId,
          createdAt: now,
          lastEditedAt: now,
        })),
      );
    }

    return toPageSummary(inserted);
  });
}

/**
 * Duplicates an active same-workspace page with copied validated metadata and
 * fresh-id content; the source page, document and block rows stay untouched.
 *
 * Destination: a nested source keeps its parent only when that parent still
 * exists, is active, is in the same workspace and is a Phase-1 page; otherwise
 * (and for workspace-root sources) the copy goes to the workspace root. The
 * copy is placed immediately after the source when the source is among the
 * destination siblings; a workspace-root fallback appends after the last root
 * sibling instead of reusing the source's old-parent position.
 *
 * Content: the source Yjs state is decoded, every block id (including nested
 * children) is stripped and a new document is built so all copied block ids are
 * fresh and unique. A missing, empty or corrupt source document falls back to
 * `createInitialPageContent()`.
 */
export async function duplicatePage(
  db: Database,
  actor: AuthUser | null,
  pageIdInput: string,
): Promise<PageSummary> {
  const user = authorize(actor, "page.create", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  const pageId = typeof pageIdInput === "string" ? parseId(pageIdInput) : null;
  if (pageId === null) {
    throw new PageNotFoundError();
  }

  return db.transaction(async (tx) => {
    const [source] = await tx.select().from(pages).where(eq(pages.id, pageId));
    if (source === undefined || source.workspaceId !== user.workspaceId) {
      throw new PageNotFoundError();
    }
    if (
      !can(user, "page.read", {
        type: "page",
        workspaceId: source.workspaceId,
        inTrash: source.inTrash,
      }) ||
      !can(user, "page.create", {
        type: "page",
        workspaceId: source.workspaceId,
        inTrash: source.inTrash,
      })
    ) {
      throw new PageForbiddenError();
    }
    if (source.inTrash) {
      throw new PageValidationError("Trashed pages cannot be duplicated.");
    }
    if (source.parentType !== "workspace" && source.parentType !== "page") {
      throw new PageValidationError("Page type is not supported.");
    }

    let destParentType: PhaseOneParentType = "workspace";
    let destParentId: string | null = null;
    if (source.parentType === "page" && source.parentId !== null) {
      const [parent] = await tx.select().from(pages).where(eq(pages.id, source.parentId));
      if (
        parent !== undefined &&
        parent.workspaceId === user.workspaceId &&
        !parent.inTrash &&
        (parent.parentType === "workspace" || parent.parentType === "page")
      ) {
        destParentType = "page";
        destParentId = parent.id;
      }
    }

    const siblings = await selectActiveSiblings(tx, user.workspaceId, destParentType, destParentId);
    const sourceIndex = siblings.findIndex((sibling) => sibling.id === source.id);
    let position: string;
    if (sourceIndex !== -1) {
      const sourceSibling = siblings[sourceIndex] as PositionedSibling;
      const nextSibling = siblings[sourceIndex + 1];
      position = fractionalIndexBetween(sourceSibling.position, nextSibling?.position ?? null);
    } else {
      const lastSibling = siblings[siblings.length - 1];
      position = fractionalIndexBetween(lastSibling?.position ?? null, null);
    }

    const title = toPageTitle(source.title);
    const icon = toPageJsonValue(source.icon);
    validateJsonField(icon, "Icon");
    const cover = toPageJsonValue(source.cover);
    validateJsonField(cover, "Cover");
    const properties = toPageProperties(source.properties);
    validateJsonField(properties, "Properties");

    const content = await copyPageDocument(tx, source.id);
    const now = new Date();
    const newPageId = newId();

    const [inserted] = await tx
      .insert(pages)
      .values({
        id: newPageId,
        workspaceId: source.workspaceId,
        parentType: destParentType,
        parentId: destParentId,
        position,
        title,
        icon,
        cover,
        properties,
        inTrash: false,
        trashedAt: null,
        createdBy: user.userId,
        lastEditedBy: user.userId,
        createdAt: now,
        lastEditedAt: now,
      })
      .returning();
    if (inserted === undefined) {
      throw new PageValidationError("Page could not be created.");
    }

    await tx.insert(documents).values({ pageId: newPageId, state: content.state, updatedAt: now });
    if (content.blocks.length > 0) {
      await tx.insert(blocks).values(
        content.blocks.map((block) => ({
          id: block.id,
          pageId: newPageId,
          parentBlockId: block.parentBlockId,
          position: block.position,
          type: block.type,
          data: block.data,
          plainText: block.plainText,
          hasChildren: block.hasChildren,
          createdBy: user.userId,
          lastEditedBy: user.userId,
          createdAt: now,
          lastEditedAt: now,
        })),
      );
    }

    return toPageSummary(inserted);
  });
}

/**
 * Returns the active page tree for the actor's workspace, nested and ordered
 * by `(position, id)` with orphans and cyclic components omitted.
 */
export async function getPageTree(db: Database, actor: AuthUser | null): Promise<PageTreeNode[]> {
  const user = authorize(actor, "workspace.read", {
    type: "workspace",
    workspaceId: actor?.workspaceId ?? "",
  });

  const rows = await db
    .select()
    .from(pages)
    .where(and(eq(pages.workspaceId, user.workspaceId), eq(pages.inTrash, false)))
    .orderBy(POSITION_ORDER, asc(pages.id));

  const eligible = [...rows].sort(comparePagePosition).filter(
    (row) =>
      row.workspaceId === user.workspaceId &&
      (row.parentType === "workspace" || row.parentType === "page") &&
      can(user, "page.read", {
        type: "page",
        workspaceId: row.workspaceId,
        inTrash: row.inTrash,
      }),
  );

  const childrenByParent = new Map<string, PageRow[]>();
  for (const row of eligible) {
    if (row.parentType !== "page" || row.parentId === null) {
      continue;
    }
    const list = childrenByParent.get(row.parentId);
    if (list === undefined) {
      childrenByParent.set(row.parentId, [row]);
    } else {
      list.push(row);
    }
  }
  for (const list of childrenByParent.values()) {
    list.sort(comparePagePosition);
  }

  const roots = eligible
    .filter((row) => row.parentType === "workspace" && row.parentId === null)
    .sort(comparePagePosition);

  const visited = new Set<string>();
  const buildNode = (row: PageRow): PageTreeNode => {
    visited.add(row.id);
    const children: PageTreeNode[] = [];
    for (const child of childrenByParent.get(row.id) ?? []) {
      if (visited.has(child.id)) {
        continue;
      }
      children.push(buildNode(child));
    }
    return { ...toPageSummary(row), children };
  };

  const tree: PageTreeNode[] = [];
  for (const root of roots) {
    if (visited.has(root.id)) {
      continue;
    }
    tree.push(buildNode(root));
  }
  return tree;
}

/** Reads one active or trashed page summary in the actor's workspace. */
export async function readPage(
  db: Database,
  actor: AuthUser | null,
  pageIdInput: string,
): Promise<PageSummary> {
  const user = authorize(actor, "page.read", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  const pageId = typeof pageIdInput === "string" ? parseId(pageIdInput) : null;
  if (pageId === null) {
    throw new PageNotFoundError();
  }
  const [row] = await db.select().from(pages).where(eq(pages.id, pageId));
  if (row === undefined || row.workspaceId !== user.workspaceId) {
    throw new PageNotFoundError();
  }
  if (
    !can(user, "page.read", {
      type: "page",
      workspaceId: row.workspaceId,
      inTrash: row.inTrash,
    })
  ) {
    throw new PageForbiddenError();
  }
  return toPageSummary(row);
}

/** Last-write-wins metadata update for a page (title, icon, cover, properties). */
export async function updatePage(
  db: Database,
  actor: AuthUser | null,
  pageIdInput: string,
  patch: PageUpdateInput,
): Promise<PageSummary> {
  const user = authorize(actor, "page.update", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  const pageId = typeof pageIdInput === "string" ? parseId(pageIdInput) : null;
  if (pageId === null) {
    throw new PageNotFoundError();
  }

  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(pages).where(eq(pages.id, pageId));
    if (row === undefined || row.workspaceId !== user.workspaceId) {
      throw new PageNotFoundError();
    }
    if (
      !can(user, "page.update", {
        type: "page",
        workspaceId: row.workspaceId,
        inTrash: row.inTrash,
      })
    ) {
      throw new PageForbiddenError();
    }

    const validated = validatePagePatch(patch);
    const now = new Date();
    const values: {
      lastEditedBy: string;
      lastEditedAt: Date;
      title?: PageTitle;
      icon?: PageJsonValue;
      cover?: PageJsonValue;
      properties?: Record<string, PageJsonValue>;
    } = {
      lastEditedBy: user.userId,
      lastEditedAt: now,
    };
    if (validated.title !== undefined) {
      values.title = validated.title;
    }
    if (validated.icon !== undefined) {
      values.icon = validated.icon;
    }
    if (validated.cover !== undefined) {
      values.cover = validated.cover;
    }
    if (validated.properties !== undefined) {
      values.properties = validated.properties;
    }

    const [updated] = await tx
      .update(pages)
      .set(values)
      .where(and(eq(pages.id, pageId), eq(pages.workspaceId, user.workspaceId)))
      .returning();
    if (updated === undefined) {
      throw new PageNotFoundError();
    }
    return toPageSummary(updated);
  });
}

/**
 * Moves or reorders a page within the workspace. Rejects targets that are
 * missing, trashed, in another workspace, non-Phase-1, the moving page, or any
 * descendant (cycle prevention).
 */
export async function movePage(
  db: Database,
  actor: AuthUser | null,
  pageIdInput: string,
  target: MovePageTarget,
): Promise<PageSummary> {
  const user = authorize(actor, "page.move", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  const movingId = typeof pageIdInput === "string" ? parseId(pageIdInput) : null;
  if (movingId === null) {
    throw new PageNotFoundError();
  }

  return db.transaction(async (tx) => {
    const [moving] = await tx.select().from(pages).where(eq(pages.id, movingId));
    if (moving === undefined || moving.workspaceId !== user.workspaceId) {
      throw new PageNotFoundError();
    }
    if (
      !can(user, "page.move", {
        type: "page",
        workspaceId: moving.workspaceId,
        inTrash: moving.inTrash,
      })
    ) {
      throw new PageForbiddenError();
    }

    const validated = validateMoveTarget(target);
    let resolvedParentId: string | null = null;

    if (validated.parentType === "page") {
      const parentId = validated.parentId;
      if (parentId === null) {
        throw new PageValidationError("A nested page needs a valid parent page id.");
      }
      if (parentId === moving.id) {
        throw new PageValidationError("A page cannot move under itself.");
      }
      const [parent] = await tx.select().from(pages).where(eq(pages.id, parentId));
      if (
        parent === undefined ||
        parent.workspaceId !== user.workspaceId ||
        parent.inTrash ||
        (parent.parentType !== "workspace" && parent.parentType !== "page")
      ) {
        throw new PageValidationError("Target parent page is not available.");
      }

      // Walk the target parent's ancestors: encountering the moving page means
      // the target is a descendant (cycle).
      const visited = new Set<string>();
      let cursor: PageRow | undefined = parent;
      while (cursor !== undefined) {
        if (cursor.id === moving.id) {
          throw new PageValidationError("A page cannot move under one of its descendants.");
        }
        if (cursor.workspaceId !== user.workspaceId) {
          break;
        }
        if (visited.has(cursor.id)) {
          break;
        }
        visited.add(cursor.id);
        if (cursor.parentType !== "page" || cursor.parentId === null) {
          break;
        }
        const [nextRow] = await tx.select().from(pages).where(eq(pages.id, cursor.parentId));
        cursor = nextRow;
      }
      resolvedParentId = parent.id;
    }

    const siblings = await selectActiveSiblings(
      tx,
      user.workspaceId,
      validated.parentType,
      resolvedParentId,
      moving.id,
    );
    const position = resolveNewPosition(siblings, validated.afterId, validated.beforeId);
    const now = new Date();
    const [updated] = await tx
      .update(pages)
      .set({
        parentType: validated.parentType,
        parentId: resolvedParentId,
        position,
        lastEditedBy: user.userId,
        lastEditedAt: now,
      })
      .where(and(eq(pages.id, moving.id), eq(pages.workspaceId, user.workspaceId)))
      .returning();
    if (updated === undefined) {
      throw new PageNotFoundError();
    }
    return toPageSummary(updated);
  });
}

/**
 * Breadth-first walk returning the target page followed by every same-workspace
 * descendant page in deterministic discovery order. Iterative and bounded by a
 * visited set so cycles and self-references terminate.
 */
async function collectSubtree(
  tx: Transaction,
  workspaceId: string,
  rootPage: PageRow,
): Promise<PageRow[]> {
  const visited = new Set<string>([rootPage.id]);
  const result: PageRow[] = [rootPage];
  let frontier: string[] = [rootPage.id];
  while (frontier.length > 0) {
    const rows = await tx
      .select()
      .from(pages)
      .where(
        and(
          eq(pages.workspaceId, workspaceId),
          eq(pages.parentType, "page"),
          inArray(pages.parentId, frontier),
        ),
      )
      .orderBy(POSITION_ORDER, asc(pages.id));
    const next: string[] = [];
    for (const row of rows) {
      if (row.workspaceId !== workspaceId || visited.has(row.id)) {
        continue;
      }
      visited.add(row.id);
      result.push(row);
      next.push(row.id);
    }
    frontier = next;
  }
  return result;
}

/**
 * Walks a page's parent chain upward, returning only trashed same-workspace
 * ancestors. Stops at the workspace root, a missing/foreign/non-Phase-1 parent,
 * a repeated id (cycle) or an already-active ancestor.
 */
async function collectAncestors(
  tx: Transaction,
  workspaceId: string,
  page: PageRow,
): Promise<PageRow[]> {
  const ancestors: PageRow[] = [];
  const visited = new Set<string>([page.id]);
  let cursor: PageRow = page;
  while (cursor.parentType === "page" && cursor.parentId !== null) {
    const parentId = cursor.parentId;
    if (visited.has(parentId)) {
      break;
    }
    visited.add(parentId);
    const [parent] = await tx.select().from(pages).where(eq(pages.id, parentId));
    if (
      parent === undefined ||
      parent.workspaceId !== workspaceId ||
      (parent.parentType !== "workspace" && parent.parentType !== "page")
    ) {
      break;
    }
    if (!parent.inTrash) {
      break;
    }
    ancestors.push(parent);
    cursor = parent;
  }
  return ancestors;
}

/**
 * Moves an active page and its active descendants to trash with one shared
 * `trashedAt` batch timestamp. Content, documents and blocks are preserved;
 * already-trashed descendants keep their earlier `trashedAt`.
 */
export async function trashPage(
  db: Database,
  actor: AuthUser | null,
  pageIdInput: string,
): Promise<PageSummary> {
  const user = authorize(actor, "page.delete", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  const pageId = typeof pageIdInput === "string" ? parseId(pageIdInput) : null;
  if (pageId === null) {
    throw new PageNotFoundError();
  }

  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(pages).where(eq(pages.id, pageId));
    if (row === undefined || row.workspaceId !== user.workspaceId) {
      throw new PageNotFoundError();
    }
    if (
      !can(user, "page.delete", {
        type: "page",
        workspaceId: row.workspaceId,
        inTrash: row.inTrash,
      })
    ) {
      throw new PageForbiddenError();
    }
    if (row.inTrash !== false) {
      throw new PageValidationError("Page is already in trash.");
    }

    const subtree = await collectSubtree(tx, user.workspaceId, row);
    const activeIds = subtree
      .filter((descendant) => descendant.inTrash === false)
      .map((descendant) => descendant.id);
    const now = new Date();
    const updatedRows = await tx
      .update(pages)
      .set({
        inTrash: true,
        trashedAt: now,
        lastEditedBy: user.userId,
        lastEditedAt: now,
      })
      .where(and(eq(pages.workspaceId, user.workspaceId), inArray(pages.id, activeIds)))
      .returning();
    const updatedTarget = updatedRows.find((updated) => updated.id === row.id);
    if (updatedTarget === undefined) {
      throw new PageNotFoundError();
    }
    return toPageSummary(updatedTarget);
  });
}

/**
 * Restores a trashed page, its same-batch descendants (matching `trashedAt`
 * time value) and its trashed ancestor chain. Separately trashed descendants
 * and other children of restored ancestors stay in trash.
 */
export async function restorePage(
  db: Database,
  actor: AuthUser | null,
  pageIdInput: string,
): Promise<PageSummary> {
  const user = authorize(actor, "page.restore", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: true,
  });
  const pageId = typeof pageIdInput === "string" ? parseId(pageIdInput) : null;
  if (pageId === null) {
    throw new PageNotFoundError();
  }

  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(pages).where(eq(pages.id, pageId));
    if (row === undefined || row.workspaceId !== user.workspaceId) {
      throw new PageNotFoundError();
    }
    if (
      !can(user, "page.restore", {
        type: "page",
        workspaceId: row.workspaceId,
        inTrash: row.inTrash,
      })
    ) {
      throw new PageForbiddenError();
    }
    if (row.inTrash !== true) {
      throw new PageValidationError("Page is not in trash.");
    }

    const subtree = await collectSubtree(tx, user.workspaceId, row);
    const restoreIds = new Set<string>([row.id]);
    const targetTrashedAt = row.trashedAt === null ? null : row.trashedAt.getTime();
    if (targetTrashedAt !== null) {
      for (const descendant of subtree) {
        if (descendant.id === row.id) {
          continue;
        }
        if (
          descendant.inTrash &&
          descendant.trashedAt !== null &&
          descendant.trashedAt.getTime() === targetTrashedAt
        ) {
          restoreIds.add(descendant.id);
        }
      }
    }
    const ancestors = await collectAncestors(tx, user.workspaceId, row);
    for (const ancestor of ancestors) {
      if (ancestor.inTrash) {
        restoreIds.add(ancestor.id);
      }
    }

    const now = new Date();
    const updatedRows = await tx
      .update(pages)
      .set({
        inTrash: false,
        trashedAt: null,
        lastEditedBy: user.userId,
        lastEditedAt: now,
      })
      .where(and(eq(pages.workspaceId, user.workspaceId), inArray(pages.id, [...restoreIds])))
      .returning();
    const restoredTarget = updatedRows.find((updated) => updated.id === row.id);
    if (restoredTarget === undefined) {
      throw new PageNotFoundError();
    }
    return toPageSummary(restoredTarget);
  });
}

/**
 * Permanently deletes a trashed page and every same-workspace descendant row,
 * cascading documents/blocks/files and best-effort deleting stored blobs after
 * the transaction commits. Workspace-level files (`pageId = null`) are kept.
 */
export async function deletePagePermanently(
  db: Database,
  storage: FileStorage | undefined,
  actor: AuthUser | null,
  pageIdInput: string,
): Promise<PermanentDeleteResult> {
  const user = authorize(actor, "page.delete_permanent", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: true,
  });
  const pageId = typeof pageIdInput === "string" ? parseId(pageIdInput) : null;
  if (pageId === null) {
    throw new PageNotFoundError();
  }

  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(pages).where(eq(pages.id, pageId));
    if (row === undefined || row.workspaceId !== user.workspaceId) {
      throw new PageNotFoundError();
    }
    if (
      !can(user, "page.delete_permanent", {
        type: "page",
        workspaceId: row.workspaceId,
        inTrash: row.inTrash,
      })
    ) {
      throw new PageForbiddenError();
    }
    if (row.inTrash !== true) {
      throw new PageValidationError("Only trashed pages can be permanently deleted.");
    }

    const subtree = await collectSubtree(tx, user.workspaceId, row);
    const pageIds = subtree.map((descendant) => descendant.id);
    const fileRows = await tx
      .select({ id: files.id, storageKey: files.storageKey })
      .from(files)
      .where(and(eq(files.workspaceId, user.workspaceId), inArray(files.pageId, pageIds)))
      .orderBy(asc(files.id));
    const deletedFileIds = fileRows.map((file) => file.id);
    const storageKeys = fileRows.map((file) => file.storageKey);
    const page = toPageSummary(row);

    await tx
      .delete(pages)
      .where(and(eq(pages.workspaceId, user.workspaceId), inArray(pages.id, pageIds)));

    return { page, deletedPageIds: pageIds, deletedFileIds, storageKeys };
  });

  if (storage !== undefined) {
    for (const key of outcome.storageKeys) {
      try {
        await storage.delete(key);
      } catch {
        // Best-effort blob cleanup must not fail an already-committed delete.
      }
    }
  }
  return {
    page: outcome.page,
    deletedPageIds: outcome.deletedPageIds,
    deletedFileIds: outcome.deletedFileIds,
  };
}

/**
 * Lists trashed workspace/page rows in the actor's workspace filtered through
 * `can("page.read")`, ordered by `trashedAt DESC NULLS LAST`, then position and id.
 */
export async function listTrash(db: Database, actor: AuthUser | null): Promise<PageSummary[]> {
  const user = authorize(actor, "workspace.read", {
    type: "workspace",
    workspaceId: actor?.workspaceId ?? "",
  });

  const rows = await db
    .select()
    .from(pages)
    .where(
      and(
        eq(pages.workspaceId, user.workspaceId),
        eq(pages.inTrash, true),
        inArray(pages.parentType, ["workspace", "page"]),
      ),
    )
    .orderBy(sql`${pages.trashedAt} desc nulls last`, POSITION_ORDER, asc(pages.id));

  return rows
    .filter(
      (row) =>
        row.workspaceId === user.workspaceId &&
        (row.parentType === "workspace" || row.parentType === "page") &&
        can(user, "page.read", {
          type: "page",
          workspaceId: row.workspaceId,
          inTrash: row.inTrash,
        }),
    )
    .map(toPageSummary);
}

/**
 * Adds or removes the actor's favorite for an active or trashed page they can
 * favorite, idempotently and without touching page metadata.
 */
export async function setFavorite(
  db: Database,
  actor: AuthUser | null,
  pageIdInput: string,
  favorite: boolean,
): Promise<PageFavoriteState> {
  const user = authorize(actor, "page.favorite", {
    type: "page",
    workspaceId: actor?.workspaceId ?? "",
    inTrash: false,
  });
  if (typeof favorite !== "boolean") {
    throw new PageValidationError("Favorite must be true or false.");
  }
  const pageId = typeof pageIdInput === "string" ? parseId(pageIdInput) : null;
  if (pageId === null) {
    throw new PageNotFoundError();
  }

  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(pages).where(eq(pages.id, pageId));
    if (row === undefined || row.workspaceId !== user.workspaceId) {
      throw new PageNotFoundError();
    }
    if (
      !can(user, "page.favorite", {
        type: "page",
        workspaceId: row.workspaceId,
        inTrash: row.inTrash,
      })
    ) {
      throw new PageForbiddenError();
    }

    if (favorite === true) {
      await tx
        .insert(pageFavorites)
        .values({ userId: user.userId, pageId, createdAt: new Date() })
        .onConflictDoNothing()
        .returning();
    } else {
      await tx
        .delete(pageFavorites)
        .where(and(eq(pageFavorites.userId, user.userId), eq(pageFavorites.pageId, pageId)));
    }
    return { pageId, favorite };
  });
}

/**
 * Lists the actor's active, readable same-workspace favorite pages newest
 * favorite first, with an `id` tie-break, re-filtered through `can("page.read")`.
 */
export async function listFavorites(db: Database, actor: AuthUser | null): Promise<PageSummary[]> {
  const user = authorize(actor, "workspace.read", {
    type: "workspace",
    workspaceId: actor?.workspaceId ?? "",
  });

  const rows = await db
    .select({ page: pages })
    .from(pages)
    .innerJoin(pageFavorites, eq(pageFavorites.pageId, pages.id))
    .where(
      and(
        eq(pageFavorites.userId, user.userId),
        eq(pages.workspaceId, user.workspaceId),
        eq(pages.inTrash, false),
      ),
    )
    .orderBy(desc(pageFavorites.createdAt), asc(pages.id));

  return rows
    .filter((row) =>
      can(user, "page.read", {
        type: "page",
        workspaceId: row.page.workspaceId,
        inTrash: row.page.inTrash,
      }),
    )
    .map((row) => toPageSummary(row.page));
}
