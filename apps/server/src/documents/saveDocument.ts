import { blocks, type Database, type DatabaseHandle, documents, pages } from "@ooorganize/db";
import {
  blockIds,
  canonicalUuid,
  type ProjectedBlock,
  projectBlocks,
  repairBlockIds,
} from "@ooorganize/editor";
import { and, eq, inArray } from "drizzle-orm";
import * as Y from "yjs";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export type DatabaseInput = Database | DatabaseHandle;

function isDatabaseHandle(input: DatabaseInput): input is DatabaseHandle {
  return (
    typeof input === "object" &&
    input !== null &&
    "db" in input &&
    "kind" in input &&
    typeof (input as { kind?: unknown }).kind === "string"
  );
}

function resolveDatabase(input: DatabaseInput): Database {
  return isDatabaseHandle(input) ? input.db : (input as Database);
}

/** Hocuspocus skips its own store hooks for this origin. */
const REPAIR_ORIGIN = { source: "local", skipStoreHooks: true } as const;

const MAX_RETRIES = 3;

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === "object") {
      const code = (current as { code?: unknown }).code;
      if (code === "23505") {
        return true;
      }
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameValue(value, b[index]));
  }
  if (typeof a === "object") {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined);
    const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => sameValue(aRecord[key], bRecord[key]));
  }
  return false;
}

function sameUuid(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === null || right === null) return left === right;
  return (
    (canonicalUuid(left) ?? left.toLowerCase()) === (canonicalUuid(right) ?? right.toLowerCase())
  );
}

function rowKey(id: string): string {
  return canonicalUuid(id) ?? id.toLowerCase();
}

/**
 * Writes one document's projection rows into `blocks`. Only `saveDocument`
 * (and createPage through this helper) writes to `blocks`.
 */
export async function writeProjectionRows(
  tx: Transaction,
  pageId: string,
  projection: ProjectedBlock[],
  now: Date,
): Promise<void> {
  const existing = await tx.select().from(blocks).where(eq(blocks.pageId, pageId));
  const existingByKey = new Map(existing.map((row) => [rowKey(row.id), row] as const));
  const projectedKeys = new Set<string>();
  const toInsert: Array<typeof blocks.$inferInsert> = [];
  const toUpdate: Array<{ id: string; values: Partial<typeof blocks.$inferInsert> }> = [];

  for (const row of projection) {
    const key = rowKey(row.id);
    projectedKeys.add(key);
    const current = existingByKey.get(key);
    if (!current) {
      toInsert.push({
        id: row.id,
        pageId,
        parentBlockId: row.parentBlockId,
        position: row.position,
        type: row.type,
        data: row.data,
        plainText: row.plainText,
        hasChildren: row.hasChildren,
        createdAt: now,
        lastEditedAt: now,
      });
      continue;
    }

    const changed =
      !sameUuid(current.parentBlockId, row.parentBlockId) ||
      current.position !== row.position ||
      current.type !== row.type ||
      !sameValue(current.data, row.data) ||
      current.plainText !== row.plainText ||
      current.hasChildren !== row.hasChildren;
    if (changed) {
      toUpdate.push({
        id: current.id,
        values: {
          parentBlockId: row.parentBlockId,
          position: row.position,
          type: row.type,
          data: row.data,
          plainText: row.plainText,
          hasChildren: row.hasChildren,
          lastEditedAt: now,
        },
      });
    }
  }

  if (toInsert.length > 0) {
    await tx.insert(blocks).values(toInsert);
  }
  for (const update of toUpdate) {
    await tx.update(blocks).set(update.values).where(eq(blocks.id, update.id));
  }

  const deleteIds = existing
    .filter((row) => !projectedKeys.has(rowKey(row.id)))
    .map((row) => row.id);
  if (deleteIds.length > 0) {
    await tx.delete(blocks).where(and(eq(blocks.pageId, pageId), inArray(blocks.id, deleteIds)));
  }
}

async function takenIdsOnOtherPages(
  db: Database,
  pageId: string,
  doc: Y.Doc,
): Promise<Set<string>> {
  const ids = [
    ...new Set(
      blockIds(doc)
        .map((id) => canonicalUuid(id))
        .filter((id): id is string => id !== null),
    ),
  ];
  if (ids.length === 0) {
    return new Set();
  }
  const rows = await db
    .select({ id: blocks.id, pageId: blocks.pageId })
    .from(blocks)
    .where(inArray(blocks.id, ids));
  const taken = new Set<string>();
  for (const row of rows) {
    if (row.pageId !== pageId) {
      taken.add(rowKey(row.id));
    }
  }
  return taken;
}

/**
 * Saves the document's state and projection in one transaction. Retries on a
 * unique id violation because another page may have stored the same block id
 * between our check and the write.
 *
 * `capture` is called synchronously at the exact moment the state and
 * projection are read (after id repair) so callers can record a revision.
 */
export async function saveDocumentWithSnapshot(
  databaseInput: DatabaseInput,
  pageId: string,
  doc: Y.Doc,
  capture?: () => number,
): Promise<number | undefined> {
  const db = resolveDatabase(databaseInput);
  for (let attempt = 0; ; attempt += 1) {
    const taken = await takenIdsOnOtherPages(db, pageId, doc);
    repairBlockIds(
      doc,
      (id) => {
        const canonical = canonicalUuid(id);
        return canonical !== null && taken.has(canonical);
      },
      REPAIR_ORIGIN,
    );

    // No await between here and reading the state, projection and revision.
    const state = Y.encodeStateAsUpdate(doc);
    const projection = projectBlocks(doc);
    const captured = capture?.();

    try {
      await db.transaction(async (tx) => {
        const now = new Date();
        await tx
          .insert(documents)
          .values({ pageId, state, updatedAt: now })
          .onConflictDoUpdate({
            target: documents.pageId,
            set: { state, updatedAt: now },
          });
        await writeProjectionRows(tx, pageId, projection, now);
        await tx.update(pages).set({ lastEditedAt: now }).where(eq(pages.id, pageId));
      });
      return captured;
    } catch (error) {
      if (isUniqueViolation(error) && attempt < MAX_RETRIES) {
        continue;
      }
      throw error;
    }
  }
}

/** Saves one page document's Yjs state and block projection. */
export async function saveDocument(db: Database, pageId: string, doc: Y.Doc): Promise<void> {
  await saveDocumentWithSnapshot(db, pageId, doc);
}
