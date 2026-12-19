import { randomUUID } from "node:crypto";
import { newId } from "@ooorganize/core";
import { blocks, createDatabase, documents, pages, users, workspaces } from "@ooorganize/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestDatabase } from "./helpers.js";
import { createTestDatabase } from "./helpers.js";

/** Runs a promise and returns the rejection reason, or undefined on success. */
async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

function causeOf(error: unknown): Error | undefined {
  return error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
}

/**
 * Drizzle wraps driver errors, so constraint assertions must look at the
 * `cause`, not at the top-level message.
 */
function sqlStateOf(error: unknown): string | undefined {
  const cause = causeOf(error);
  const code = (cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

function constraintOf(error: unknown): string | undefined {
  const cause = causeOf(error);
  const constraint = (cause as { constraint?: unknown } | undefined)?.constraint;
  return typeof constraint === "string" ? constraint : undefined;
}

describe("database", () => {
  let test: TestDatabase;

  beforeAll(async () => {
    test = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await test.cleanup();
  });

  it("migrates twice without error", async () => {
    await test.handle.migrate();
    await test.handle.migrate();
  });

  it("inserts and reads back every table with defaults filled in", async () => {
    const db = test.handle.db;

    const email = `user-${randomUUID()}@example.com`;
    await db.insert(users).values({ email });
    const [user] = await db.select().from(users).where(eq(users.email, email));
    expect(user).toBeDefined();
    expect(user?.email).toBe(email);
    expect(user?.name).toBeNull();
    expect(user?.avatarUrl).toBeNull();
    expect(user?.createdAt).toBeInstanceOf(Date);
    expect(user?.updatedAt).toBeInstanceOf(Date);

    const workspaceId = randomUUID();
    await db.insert(workspaces).values({ id: workspaceId, name: "Workspace" });
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    expect(workspace).toBeDefined();
    expect(workspace?.name).toBe("Workspace");
    expect(workspace?.icon).toBeNull();
    expect(workspace?.createdAt).toBeInstanceOf(Date);
    expect(workspace?.updatedAt).toBeInstanceOf(Date);

    const pageId = randomUUID();
    await db.insert(pages).values({
      id: pageId,
      workspaceId,
      parentType: "workspace",
      position: "a0",
    });
    const [page] = await db.select().from(pages).where(eq(pages.id, pageId));
    expect(page).toBeDefined();
    expect(page?.title).toEqual([]);
    expect(page?.properties).toEqual({});
    expect(page?.inTrash).toBe(false);
    expect(page?.icon).toBeNull();
    expect(page?.cover).toBeNull();
    expect(page?.trashedAt).toBeNull();
    expect(page?.createdBy).toBeNull();
    expect(page?.lastEditedBy).toBeNull();
    expect(page?.createdAt).toBeInstanceOf(Date);
    expect(page?.lastEditedAt).toBeInstanceOf(Date);

    const state = new Uint8Array([1, 2, 3]);
    await db.insert(documents).values({ pageId, state });
    const [document] = await db.select().from(documents).where(eq(documents.pageId, pageId));
    expect(document).toBeDefined();
    expect(document?.updatedAt).toBeInstanceOf(Date);

    await db.insert(blocks).values({
      id: newId(),
      pageId,
      position: 0,
      type: "paragraph",
    });
    const [block] = await db.select().from(blocks).where(eq(blocks.pageId, pageId));
    expect(block).toBeDefined();
    expect(block?.parentBlockId).toBeNull();
    expect(block?.data).toEqual({});
    expect(block?.plainText).toBe("");
    expect(block?.hasChildren).toBe(false);
    expect(block?.createdBy).toBeNull();
    expect(block?.lastEditedBy).toBeNull();
    expect(block?.createdAt).toBeInstanceOf(Date);
    expect(block?.lastEditedAt).toBeInstanceOf(Date);
  });

  it("round-trips all 256 byte values as a plain Uint8Array", async () => {
    const db = test.handle.db;

    const workspaceId = randomUUID();
    await db.insert(workspaces).values({ id: workspaceId, name: "Bytes" });
    const pageId = randomUUID();
    await db.insert(pages).values({
      id: pageId,
      workspaceId,
      parentType: "workspace",
      position: "a0",
    });

    const expected = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) {
      expected[i] = i;
    }
    await db.insert(documents).values({ pageId, state: expected });

    const [document] = await db.select().from(documents).where(eq(documents.pageId, pageId));
    const state = document?.state;
    expect(state).toBeInstanceOf(Uint8Array);
    // node-postgres hands back a Buffer; the custom type must normalize it.
    expect(Buffer.isBuffer(state)).toBe(false);
    expect(state?.constructor).toBe(Uint8Array);
    expect(state?.length).toBe(256);
    expect(state).toEqual(expected);
  });

  it("rejects two emails that differ only in case", async () => {
    const db = test.handle.db;

    const suffix = randomUUID();
    await db.insert(users).values({ email: `Mixed${suffix}@Example.COM` });
    const error = await captureError(
      db.insert(users).values({ email: `mixed${suffix}@example.com` }),
    );
    expect(error).toBeInstanceOf(Error);
    expect(sqlStateOf(error)).toBe("23505");
    expect(constraintOf(error)).toBe("users_email_lower_key");
  });

  it("rejects bad rows with both pages checks", async () => {
    const db = test.handle.db;

    const workspaceId = randomUUID();
    await db.insert(workspaces).values({ id: workspaceId, name: "Checks" });

    // Only the type check can fire here: parent_id is set, so the
    // (parent_type = 'workspace') = (parent_id is null) check passes.
    const unknownType = await captureError(
      db.insert(pages).values({
        workspaceId,
        parentType: "database",
        parentId: randomUUID(),
        position: "a0",
      }),
    );
    expect(unknownType).toBeInstanceOf(Error);
    expect(sqlStateOf(unknownType)).toBe("23514");
    expect(constraintOf(unknownType)).toBe("pages_parent_type_check");

    const workspaceWithParent = await captureError(
      db.insert(pages).values({
        workspaceId,
        parentType: "workspace",
        parentId: randomUUID(),
        position: "a1",
      }),
    );
    expect(workspaceWithParent).toBeInstanceOf(Error);
    expect(sqlStateOf(workspaceWithParent)).toBe("23514");
    expect(constraintOf(workspaceWithParent)).toBe("pages_parent_id_check");

    const pageWithoutParent = await captureError(
      db.insert(pages).values({
        workspaceId,
        parentType: "page",
        position: "a2",
      }),
    );
    expect(pageWithoutParent).toBeInstanceOf(Error);
    expect(sqlStateOf(pageWithoutParent)).toBe("23514");
    expect(constraintOf(pageWithoutParent)).toBe("pages_parent_id_check");
  });

  it("cascades page deletes and nulls created_by when a user goes", async () => {
    const db = test.handle.db;

    const workspaceId = randomUUID();
    await db.insert(workspaces).values({ id: workspaceId, name: "Cascade" });

    const pageId = randomUUID();
    await db.insert(pages).values({
      id: pageId,
      workspaceId,
      parentType: "workspace",
      position: "a0",
    });
    await db.insert(documents).values({ pageId, state: new Uint8Array([9]) });
    await db.insert(blocks).values({ id: newId(), pageId, position: 0, type: "paragraph" });

    await db.delete(pages).where(eq(pages.id, pageId));
    const remainingDocuments = await db
      .select()
      .from(documents)
      .where(eq(documents.pageId, pageId));
    expect(remainingDocuments).toHaveLength(0);
    const remainingBlocks = await db.select().from(blocks).where(eq(blocks.pageId, pageId));
    expect(remainingBlocks).toHaveLength(0);

    const userId = randomUUID();
    await db.insert(users).values({ id: userId, email: `gone-${userId}@example.com` });
    const authoredPageId = randomUUID();
    await db.insert(pages).values({
      id: authoredPageId,
      workspaceId,
      parentType: "workspace",
      position: "a1",
      createdBy: userId,
    });
    await db.insert(blocks).values({
      id: newId(),
      pageId: authoredPageId,
      position: 0,
      type: "paragraph",
      createdBy: userId,
    });

    await db.delete(users).where(eq(users.id, userId));
    const [authoredPage] = await db.select().from(pages).where(eq(pages.id, authoredPageId));
    expect(authoredPage).toBeDefined();
    expect(authoredPage?.createdBy).toBeNull();
    const [authoredBlock] = await db.select().from(blocks).where(eq(blocks.pageId, authoredPageId));
    expect(authoredBlock).toBeDefined();
    expect(authoredBlock?.createdBy).toBeNull();
  });

  it("sorts positions by byte value", async () => {
    const db = test.handle.db;

    const workspaceId = randomUUID();
    await db.insert(workspaces).values({ id: workspaceId, name: "Sort" });
    // Inserted out of order; COLLATE "C" must sort them by byte value.
    for (const position of ["a0", "a1", "a0V", "Zz"]) {
      await db.insert(pages).values({
        workspaceId,
        parentType: "workspace",
        position,
      });
    }

    const rows = await db
      .select({ position: pages.position })
      .from(pages)
      .where(eq(pages.workspaceId, workspaceId))
      .orderBy(pages.position);
    expect(rows.map((row) => row.position)).toEqual(["Zz", "a0", "a0V", "a1"]);
  });

  it("rolls back a transaction when the callback throws", async () => {
    const db = test.handle.db;

    const email = `rollback-${randomUUID()}@example.com`;
    // PGlite has a single connection: use only `tx` inside the transaction.
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(users).values({ email });
        throw new Error("rollback test");
      }),
    ).rejects.toThrow("rollback test");

    const rows = await db.select().from(users).where(eq(users.email, email));
    expect(rows).toHaveLength(0);
  });

  it("throws for an unsupported URL without leaking it", async () => {
    const url = "mysql://admin:secret@db.example.com:3306/app";
    const error = await captureError(createDatabase(url));
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).not.toContain(url);
    expect(message).not.toContain("secret");
  });

  it("pings while open, rejects after close, and tolerates a second close", async () => {
    const own = await createTestDatabase();
    await expect(own.handle.ping()).resolves.toBeUndefined();
    await own.handle.close();
    await expect(own.handle.close()).resolves.toBeUndefined();
    await expect(own.handle.ping()).rejects.toThrow();
    await own.cleanup();
  }, 60_000);
});
