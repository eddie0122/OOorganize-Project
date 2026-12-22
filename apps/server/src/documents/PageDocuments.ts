import { Hocuspocus, type Document as HocuspocusDocument } from "@hocuspocus/server";
import {
  type AuthUser,
  can,
  isWorkspaceRole,
  newId,
  parseId,
  resolveSession,
} from "@ooorganize/core";
import {
  blocks,
  type Database,
  type DatabaseHandle,
  documents,
  pages,
  workspaces,
} from "@ooorganize/db";
import {
  applyUpdateWithRecovery,
  createInitialDocument,
  installMergeRepair,
  type ProjectedBlock,
  projectBlocks,
} from "@ooorganize/editor";
import { and, eq } from "drizzle-orm";
import * as Y from "yjs";
import { readSessionToken } from "../auth.js";
import { saveDocumentWithSnapshot, writeProjectionRows } from "./saveDocument.js";

export class PageNotFoundError extends Error {
  constructor(pageId: string) {
    super(`Page not found: ${pageId}`);
    this.name = "PageNotFoundError";
  }
}

export class DocumentSaveError extends Error {
  constructor(cause: unknown) {
    super("Failed to save the page document.");
    this.name = "DocumentSaveError";
    this.cause = cause;
  }
}

export interface BlockTreeNode extends ProjectedBlock {
  children: BlockTreeNode[];
}

/** The logging shape `PageDocuments` needs, compatible with pino. */
export interface PageDocumentsLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
}

/** Construction options; `allowAnonymous` defaults to false (auth required). */
export interface PageDocumentsOptions extends PageDocumentsLogger {
  readonly allowAnonymous?: boolean;
}

/** Hocuspocus connection context set by `onAuthenticate`. */
type CollabContext =
  | { readonly kind: "authenticated"; readonly actor: AuthUser; readonly pageId: string }
  | { readonly kind: "prototype"; readonly pageId: string };

type ParsedCollabContext =
  { readonly kind: "empty" } | { readonly kind: "invalid" } | CollabContext;

interface PageAccessRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly inTrash: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseActor(value: unknown): AuthUser | null {
  if (!isRecord(value)) {
    return null;
  }
  const { userId, workspaceId, role } = value;
  if (typeof userId !== "string" || userId.length === 0) {
    return null;
  }
  if (typeof workspaceId !== "string" || workspaceId.length === 0) {
    return null;
  }
  if (!isWorkspaceRole(role)) {
    return null;
  }
  return { userId, workspaceId, role };
}

/** Defensive parser for untrusted Hocuspocus context values. */
function parseCollabContext(context: unknown): ParsedCollabContext {
  if (context === undefined || context === null) {
    return { kind: "empty" };
  }
  if (!isRecord(context)) {
    return { kind: "invalid" };
  }
  if (Object.keys(context).length === 0) {
    return { kind: "empty" };
  }
  const kind = context.kind;
  if (kind === "authenticated") {
    const actor = parseActor(context.actor);
    const pageId = context.pageId;
    if (actor === null || typeof pageId !== "string" || pageId.length === 0) {
      return { kind: "invalid" };
    }
    return { kind: "authenticated", actor, pageId };
  }
  if (kind === "prototype") {
    const pageId = context.pageId;
    if (typeof pageId !== "string" || pageId.length === 0) {
      return { kind: "invalid" };
    }
    return { kind: "prototype", pageId };
  }
  return { kind: "invalid" };
}

/** Reads the Cookie header from Hocuspocus request headers without logging it. */
function readCookieHeader(requestHeaders: unknown): string | undefined {
  if (!isRecord(requestHeaders)) {
    return undefined;
  }
  const get = requestHeaders.get;
  if (typeof get !== "function") {
    return undefined;
  }
  try {
    const value = (get as (name: string) => unknown).call(requestHeaders, "cookie");
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Core `can()` check that also refuses trashed pages for every action. */
function canUsePage(
  actor: AuthUser,
  row: PageAccessRow,
  action: "page.read" | "page.update",
): boolean {
  if (row.inTrash !== false) {
    return false;
  }
  return can(actor, action, {
    type: "page",
    workspaceId: row.workspaceId,
    inTrash: row.inTrash,
  });
}

/** Fixed-message hook error without stack details in server logs. */
function safeHookError(message: string): Error {
  const error = new Error(message);
  error.stack = `${error.name}: ${message}`;
  return error;
}

interface DocumentState {
  document: HocuspocusDocument;
  pageId: string;
  /** Incremented synchronously for every Yjs document update. */
  counter: number;
  /** Counter value at the last successful save snapshot. */
  savedCounter: number;
  /** Pending debounced or retry save timer. */
  saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Start of the current debounce window, for the 5 s maximum. */
  dirtySince: number | undefined;
  /** Delay for the next retry after a failed save; grows after each failure. */
  retryDelay: number | undefined;
  /** Stops structural merge repair listening on this document. */
  stopMergeRepair: () => void;
}

const DEBOUNCE_MS = 1000;
const MAX_DEBOUNCE_MS = 5000;
const RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 5000;
const CANONICAL_PAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const defaultLogger: PageDocumentsLogger = {
  warn(obj, msg) {
    console.warn(msg ?? "PageDocuments warning", obj);
  },
};

/** Normalizes API page ids, accepting uppercase or undashed UUIDs. */
function pageIdOrNull(value: string): string | null {
  return parseId(value);
}

/** Hocuspocus document names must already be canonical so one page has one document. */
function canonicalPageIdOrNull(value: string): string | null {
  return CANONICAL_PAGE_ID_PATTERN.test(value) ? value : null;
}

function resolveDatabase(database: DatabaseHandle | Database): Database {
  if (
    typeof database === "object" &&
    database !== null &&
    "db" in database &&
    "kind" in database &&
    typeof (database as { kind?: unknown }).kind === "string"
  ) {
    return (database as DatabaseHandle).db;
  }
  return database as Database;
}

function summarizeSaveError(error: unknown): { message: string; code?: string } {
  let current: unknown = error;
  for (let depth = 0; depth < 16; depth += 1) {
    if (typeof current !== "object" || current === null) {
      break;
    }
    const cause = (current as { cause?: unknown }).cause;
    if (cause === undefined || cause === null || cause === current) {
      break;
    }
    current = cause;
  }
  let message = "Unknown error";
  let code: string | undefined;
  if (current instanceof Error) {
    message = current.message || current.name || message;
  } else if (typeof current === "string" && current.length > 0) {
    message = current;
  } else if (typeof current === "object" && current !== null) {
    const rawMessage = (current as { message?: unknown }).message;
    if (typeof rawMessage === "string" && rawMessage.length > 0) {
      message = rawMessage;
    }
  }
  if (typeof current === "object" && current !== null) {
    const rawCode = (current as { code?: unknown }).code;
    if (typeof rawCode === "string" || typeof rawCode === "number") {
      code = String(rawCode);
    }
  }
  return code === undefined ? { message } : { message, code };
}

export class PageDocuments {
  readonly database: DatabaseHandle | Database;
  private readonly db: Database;
  private readonly logger: PageDocumentsLogger;
  private readonly allowAnonymous: boolean;
  readonly hocuspocus: Hocuspocus;

  private readonly states = new Map<string, DocumentState>();
  private readonly locks = new Map<string, Promise<void>>();
  private closing = false;
  private allowUnload = false;
  private closePromise: Promise<void> | undefined;

  constructor(database: DatabaseHandle | Database, options?: PageDocumentsOptions) {
    this.database = database;
    this.db = resolveDatabase(database);
    this.logger = options ?? defaultLogger;
    this.allowAnonymous = options?.allowAnonymous === true;
    this.hocuspocus = new Hocuspocus({
      name: "OOorganize prototype",
      // Hocuspocus only debounces its own store hook, which is a no-op here;
      // PageDocuments runs the real debounced save with the same 1 s / 5 s bounds.
      debounce: DEBOUNCE_MS,
      maxDebounce: MAX_DEBOUNCE_MS,
      // Recovery reads deleted items and the edits that were made inside them,
      // so the server must keep deleted content instead of garbage-collecting it.
      yDocOptions: { gc: false, gcFilter: () => true },
      beforeSync: async ({ type, payload, document, connection, context }) => {
        // SyncStep1 (a state vector) is not an update. Updates (SyncStep2 and
        // Update) are applied here with recovery before Hocuspocus applies
        // them; applying the same update twice changes nothing in Yjs.
        if (!(type === 1 || type === 2) || connection.readOnly) {
          return;
        }
        const parsed = parseCollabContext(context);
        if (parsed.kind === "invalid") {
          throw safeHookError("Forbidden");
        }
        if (parsed.kind === "authenticated") {
          if (parsed.pageId !== document.name) {
            throw safeHookError("Forbidden");
          }
          const row = await this.loadPageRowForHook(parsed.pageId);
          if (
            row === undefined ||
            !canUsePage(parsed.actor, row, "page.update") ||
            row.inTrash !== false
          ) {
            throw safeHookError("Forbidden");
          }
        } else if (parsed.kind === "prototype" && parsed.pageId !== document.name) {
          throw safeHookError("Forbidden");
        }
        try {
          applyUpdateWithRecovery(document as unknown as Y.Doc, payload, {
            source: "connection",
            connection,
          });
        } catch (error) {
          const summary = summarizeSaveError(error);
          this.logger.warn(
            { pageId: document.name, message: summary.message },
            "Failed to recover concurrent edits",
          );
        }
      },
      onAuthenticate: async ({ documentName, requestHeaders, token }) => {
        if (this.closing) {
          throw safeHookError("Server is closing.");
        }
        const pageId = canonicalPageIdOrNull(documentName);
        if (pageId === null) {
          throw safeHookError("Page not found.");
        }

        const cookieToken = readSessionToken(readCookieHeader(requestHeaders));
        const credential =
          cookieToken !== null
            ? cookieToken
            : typeof token === "string" && token.length > 0
              ? token
              : null;

        if (credential !== null) {
          let resolved: Awaited<ReturnType<typeof resolveSession>>;
          try {
            resolved = await resolveSession(this.db, credential);
          } catch {
            throw safeHookError("Authentication required.");
          }
          if (resolved === null || resolved === undefined) {
            throw safeHookError("Authentication required.");
          }
          const { user, membership } = resolved;
          if (
            !isWorkspaceRole(membership.role) ||
            typeof user?.id !== "string" ||
            user.id.length === 0 ||
            typeof membership.workspaceId !== "string" ||
            membership.workspaceId.length === 0
          ) {
            throw safeHookError("Authentication required.");
          }
          const actor: AuthUser = {
            userId: user.id,
            workspaceId: membership.workspaceId,
            role: membership.role,
          };
          const row = await this.loadPageRowForHook(pageId);
          if (
            row === undefined ||
            row.inTrash !== false ||
            !canUsePage(actor, row, "page.read") ||
            !canUsePage(actor, row, "page.update")
          ) {
            throw safeHookError("Page not found.");
          }
          const result: CollabContext = { kind: "authenticated", actor, pageId };
          return result;
        }

        if (this.allowAnonymous) {
          const row = await this.loadPageRowForHook(pageId);
          if (row === undefined || row.inTrash !== false) {
            throw safeHookError("Page not found.");
          }
          const result: CollabContext = { kind: "prototype", pageId };
          return result;
        }

        throw safeHookError("Authentication required.");
      },
      onLoadDocument: async ({ documentName }) => {
        const pageId = canonicalPageIdOrNull(documentName);
        if (pageId === null) {
          throw new Error("Page document not found.");
        }
        const rows = await this.db
          .select({ state: documents.state })
          .from(documents)
          .where(eq(documents.pageId, pageId))
          .limit(1);
        const row = rows[0];
        if (!row) {
          throw new Error("Page document not found.");
        }
        return new Uint8Array(row.state);
      },
      afterLoadDocument: async ({ document }) => {
        const pageId = canonicalPageIdOrNull(document.name);
        if (pageId === null) {
          throw new Error("Invalid page document name.");
        }
        const entry: DocumentState = {
          document,
          pageId,
          counter: 0,
          savedCounter: 0,
          saveTimer: undefined,
          dirtySince: undefined,
          retryDelay: undefined,
          stopMergeRepair: () => {},
        };
        this.states.set(document.name, entry);
        // This listener runs synchronously inside the Yjs transaction, before
        // any await can yield to other work.
        document.on("update", () => {
          entry.counter += 1;
          this.scheduleSave(entry);
        });
        // Repair merged structure before any observer (including saving reads)
        // sees it; any immediate repair is counted by the listener above.
        entry.stopMergeRepair = installMergeRepair(document as unknown as Y.Doc);
      },
      afterUnloadDocument: async ({ documentName }) => {
        const entry = this.states.get(documentName);
        if (entry) {
          entry.stopMergeRepair();
          this.clearSaveTimer(entry);
          this.states.delete(documentName);
        }
      },
      beforeUnloadDocument: async ({ document }) => {
        const entry = this.states.get(document.name);
        if (
          !this.allowUnload &&
          entry !== undefined &&
          entry.document === document &&
          entry.counter > entry.savedCounter
        ) {
          // An empty message keeps Hocuspocus from logging the expected refusal
          // to unload a document with unsaved changes.
          throw new Error("");
        }
      },
    });
  }

  /** Creates a blank page, its initial document and its blocks projection. */
  async createPage(): Promise<string> {
    this.assertOpen();
    const pageId = newId();
    const state = createInitialDocument();
    const doc = new Y.Doc();
    let projection: ProjectedBlock[];
    try {
      Y.applyUpdate(doc, state);
      projection = projectBlocks(doc);
    } finally {
      doc.destroy();
    }

    await this.db.transaction(async (tx) => {
      const existingWorkspaces = await tx.select({ id: workspaces.id }).from(workspaces).limit(1);
      let workspaceId = existingWorkspaces[0]?.id;
      if (workspaceId === undefined) {
        workspaceId = newId();
        await tx.insert(workspaces).values({ id: workspaceId, name: "Prototype" });
      }
      const now = new Date();
      await tx.insert(pages).values({
        id: pageId,
        workspaceId,
        parentType: "workspace",
        parentId: null,
        position: "a0",
        title: [],
        properties: {},
        inTrash: false,
        createdAt: now,
        lastEditedAt: now,
      });
      await tx.insert(documents).values({ pageId, state, updatedAt: now });
      await writeProjectionRows(tx, pageId, projection, now);
    });

    return pageId;
  }

  /** Reads the block tree from the table, first saving an open dirty document. */
  async read(pageIdInput: string): Promise<BlockTreeNode[]> {
    this.assertOpen();
    const pageId = pageIdOrNull(pageIdInput);
    if (pageId === null) {
      throw new PageNotFoundError(pageIdInput);
    }
    await this.assertPageExists(pageId);

    return this.withPageLock(pageId, async () => {
      const entry = this.findEntryForPage(pageId);
      if (entry && entry.counter > entry.savedCounter) {
        await this.saveEntryNowLocked(entry);
      }
      if (entry) {
        try {
          await this.hocuspocus.unloadDocument(entry.document);
        } catch {
          // Unloading is optional; the table read below still answers.
        }
      }
      return this.readBlocksFromTable(pageId);
    });
  }

  /**
   * Runs `fn` against the page's live Yjs document, saves, and resolves only
   * after the save succeeded. The change remains in memory when saving fails.
   */
  async mutate<T>(pageIdInput: string, fn: (doc: Y.Doc) => T): Promise<T> {
    this.assertOpen();
    const pageId = pageIdOrNull(pageIdInput);
    if (pageId === null) {
      throw new PageNotFoundError(pageIdInput);
    }

    let connection: Awaited<ReturnType<Hocuspocus["openDirectConnection"]>> | undefined;
    let result: T | undefined;
    let failed = false;
    let failure: unknown;

    try {
      result = await this.withPageLock(pageId, async () => {
        await this.assertPageExists(pageId);
        connection = await this.hocuspocus.openDirectConnection(pageId);
        const document = connection.document;
        if (document === null) {
          throw new Error("Direct connection has no document.");
        }
        const entry = this.states.get(document.name);
        if (!entry) {
          throw new Error("Document state missing after loading.");
        }

        let value: T;
        try {
          const maybeResult = fn(document as unknown as Y.Doc);
          if (
            maybeResult !== null &&
            typeof maybeResult === "object" &&
            "then" in maybeResult &&
            typeof (maybeResult as { then?: unknown }).then === "function"
          ) {
            value = await (maybeResult as unknown as Promise<T>);
          } else {
            value = maybeResult;
          }
        } catch (error) {
          this.ensureScheduled(entry);
          throw error;
        }

        await this.saveEntryNowLocked(entry);
        return value;
      });
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      if (connection) {
        try {
          await connection.disconnect();
        } catch {
          // A disconnect error must not mask the mutation or save error.
        }
      }
    }

    if (failed) {
      throw failure;
    }
    return result as T;
  }

  /**
   * Refuses new connections, closes open ones and saves every open document
   * with unsaved changes. Runs before the database closes.
   */
  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closing = true;
    this.closePromise = this.runClose();
    return this.closePromise;
  }

  private async runClose(): Promise<void> {
    for (const entry of [...this.states.values()]) {
      this.clearSaveTimer(entry);
      entry.dirtySince = undefined;
    }

    // Stop web clients sending more changes, then store what is in memory.
    try {
      this.hocuspocus.closeConnections();
    } catch {
      // Continue saving and destroying.
    }

    let firstError: unknown;
    for (const entry of [...this.states.values()]) {
      try {
        await this.withPageLock(entry.pageId, async () => {
          if (this.states.get(entry.document.name) !== entry) {
            return;
          }
          if (entry.counter > entry.savedCounter) {
            await this.saveEntryNowLocked(entry);
          }
        });
      } catch (error) {
        firstError ??= error;
      }
    }

    this.allowUnload = true;
    for (const document of [...this.hocuspocus.documents.values()]) {
      this.hocuspocus.debouncer.cancel(`onStoreDocument-${document.name}`);
      try {
        await this.hocuspocus.unloadDocument(document);
      } catch (error) {
        firstError ??= error;
      }
    }
    try {
      await this.hocuspocus.destroy();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  }

  isClosed(): boolean {
    return this.closing;
  }

  private clearSaveTimer(entry: DocumentState): void {
    if (entry.saveTimer !== undefined) {
      clearTimeout(entry.saveTimer);
      entry.saveTimer = undefined;
    }
  }

  private scheduleSave(
    entry: DocumentState,
    options: { resetWindow?: boolean; delay?: number } = {},
  ): void {
    if (this.closing || this.states.get(entry.document.name) !== entry) {
      return;
    }
    this.clearSaveTimer(entry);
    const now = Date.now();
    if (options.resetWindow === true || entry.dirtySince === undefined) {
      entry.dirtySince = now;
    }
    const delay = options.delay ?? DEBOUNCE_MS;
    const remaining = entry.dirtySince + MAX_DEBOUNCE_MS - now;
    const wait = Math.max(0, Math.min(delay, remaining));
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = undefined;
      void this.flushEntry(entry);
    }, wait);
  }

  private ensureScheduled(entry: DocumentState): void {
    if (
      this.closing ||
      entry.counter <= entry.savedCounter ||
      entry.saveTimer !== undefined ||
      this.states.get(entry.document.name) !== entry
    ) {
      return;
    }
    this.scheduleSave(entry, { resetWindow: true, delay: DEBOUNCE_MS });
  }

  private async flushEntry(entry: DocumentState): Promise<void> {
    if (this.closing || this.states.get(entry.document.name) !== entry) {
      return;
    }
    entry.dirtySince = undefined;
    try {
      await this.withPageLock(entry.pageId, async () => {
        if (this.closing || this.states.get(entry.document.name) !== entry) {
          return;
        }
        await this.saveEntryNowLocked(entry);
      });
    } catch {
      // saveEntryNowLocked logs the failure and schedules a retry.
    }
  }

  private async saveEntryNowLocked(entry: DocumentState): Promise<void> {
    this.clearSaveTimer(entry);
    entry.dirtySince = undefined;
    if (entry.counter === entry.savedCounter) {
      await this.unloadIfIdle(entry);
      return;
    }
    try {
      await this.saveEntryLocked(entry);
    } catch (error) {
      this.logSaveFailure(entry, error);
      if (
        !this.closing &&
        this.states.get(entry.document.name) === entry &&
        entry.counter > entry.savedCounter
      ) {
        const retryDelay = entry.retryDelay ?? RETRY_DELAY_MS;
        entry.retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
        this.scheduleSave(entry, { resetWindow: true, delay: retryDelay });
      }
      throw error;
    }
    entry.retryDelay = undefined;
    if (entry.counter <= entry.savedCounter) {
      // A save can change the document itself (id repair), which schedules a
      // timer synchronously before the snapshot counter is recorded. The
      // snapshot already covers that change, so drop the timer.
      this.clearSaveTimer(entry);
      entry.dirtySince = undefined;
      await this.unloadIfIdle(entry);
      return;
    }
    if (!this.closing && entry.saveTimer === undefined) {
      this.scheduleSave(entry);
    }
  }

  private async unloadIfIdle(entry: DocumentState): Promise<void> {
    if (this.closing || this.states.get(entry.document.name) !== entry) {
      return;
    }
    if (entry.document.getConnectionsCount() !== 0) {
      return;
    }
    try {
      await this.hocuspocus.unloadDocument(entry.document);
    } catch {
      // The document is saved; unloading is best effort.
    }
  }

  private logSaveFailure(entry: DocumentState, error: unknown): void {
    const summary = summarizeSaveError(error);
    const fields: Record<string, unknown> = {
      pageId: entry.pageId,
      message: summary.message,
    };
    if (summary.code !== undefined) {
      fields.code = summary.code;
    }
    this.logger.warn(fields, "Failed to save page document");
  }

  private async saveEntryLocked(entry: DocumentState): Promise<void> {
    try {
      const captured = await saveDocumentWithSnapshot(
        this.db,
        entry.pageId,
        entry.document as unknown as Y.Doc,
        () => entry.counter,
      );
      if (captured !== undefined) {
        entry.savedCounter = captured;
      }
    } catch (error) {
      throw new DocumentSaveError(error);
    }
  }

  private assertOpen(): void {
    if (this.closing) {
      throw new Error("PageDocuments is closed.");
    }
  }

  private findEntryForPage(pageId: string): DocumentState | undefined {
    for (const entry of this.states.values()) {
      if (entry.pageId === pageId) {
        return entry;
      }
    }
    return undefined;
  }

  /** Reads the current page row without a transaction or lock for hook checks. */
  private async loadPageRowForHook(pageId: string): Promise<PageAccessRow | undefined> {
    try {
      const rows = await this.db
        .select({ id: pages.id, workspaceId: pages.workspaceId, inTrash: pages.inTrash })
        .from(pages)
        .where(eq(pages.id, pageId))
        .limit(1);
      const row = rows[0];
      if (row === undefined) {
        return undefined;
      }
      return row;
    } catch {
      return undefined;
    }
  }

  private async assertPageExists(pageId: string): Promise<void> {
    const rows = await this.db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.id, pageId), eq(pages.inTrash, false)))
      .limit(1);
    if (rows.length === 0) {
      throw new PageNotFoundError(pageId);
    }
  }

  private async readBlocksFromTable(pageId: string): Promise<BlockTreeNode[]> {
    const rows = await this.db.select().from(blocks).where(eq(blocks.pageId, pageId));
    const nodes = new Map<string, BlockTreeNode>();
    const sorted = [...rows].sort((a, b) => a.position - b.position);
    for (const row of sorted) {
      nodes.set(row.id, {
        id: row.id,
        parentBlockId: row.parentBlockId,
        position: row.position,
        type: row.type,
        data: row.data as ProjectedBlock["data"],
        plainText: row.plainText,
        hasChildren: row.hasChildren,
        children: [],
      });
    }
    const roots: BlockTreeNode[] = [];
    for (const node of nodes.values()) {
      if (node.parentBlockId === null) {
        roots.push(node);
      } else {
        const parent = nodes.get(node.parentBlockId);
        if (parent) {
          parent.children.push(node);
        } else {
          roots.push(node);
        }
      }
    }
    const sortChildren = (list: BlockTreeNode[]): void => {
      list.sort((a, b) => a.position - b.position);
      for (const node of list) {
        sortChildren(node.children);
      }
    };
    sortChildren(roots);
    return roots;
  }

  private async withPageLock<T>(pageId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(pageId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(pageId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(pageId) === tail) {
        this.locks.delete(pageId);
      }
    }
  }
}
