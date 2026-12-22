import { randomUUID } from "node:crypto";
import { pageFavorites as pageFavoritesFromIndex } from "@ooorganize/db";
import * as schema from "@ooorganize/db/schema";
import { pageFavorites, pages, users, workspaces } from "@ooorganize/db/schema";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestDatabase } from "./helpers.js";
import { createTestDatabase } from "./helpers.js";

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

describe("page favorites schema", () => {
  let test: TestDatabase;

  beforeAll(async () => {
    test = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await test.cleanup();
  });

  beforeEach(async () => {
    const db = test.handle.db;
    await db.delete(pageFavorites);
    await db.delete(pages);
    await db.delete(workspaces);
    await db.delete(users);
  });

  async function insertUser() {
    const [user] = await test.handle.db
      .insert(users)
      .values({ email: `favorites-schema-${randomUUID()}@example.com` })
      .returning();
    if (user === undefined) {
      throw new Error("user insert failed");
    }
    return user;
  }

  async function insertWorkspace() {
    const [workspace] = await test.handle.db
      .insert(workspaces)
      .values({ name: `Favorites workspace ${randomUUID()}` })
      .returning();
    if (workspace === undefined) {
      throw new Error("workspace insert failed");
    }
    return workspace;
  }

  async function insertPage(workspaceId: string, userId?: string) {
    const now = new Date();
    const [page] = await test.handle.db
      .insert(pages)
      .values({
        workspaceId,
        parentType: "workspace",
        parentId: null,
        position: "a0",
        title: [],
        properties: {},
        inTrash: false,
        createdBy: userId ?? null,
        lastEditedBy: userId ?? null,
        createdAt: now,
        lastEditedAt: now,
      })
      .returning();
    if (page === undefined) {
      throw new Error("page insert failed");
    }
    return page;
  }

  it("resolves @ooorganize/db/schema pageFavorites and equals the index export", () => {
    expect(schema.pageFavorites).toBe(pageFavorites);
    expect(pageFavoritesFromIndex).toBe(pageFavorites);
  });

  it("inserts a favorite with default createdAt timestamp", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, user.id);

    const [row] = await db
      .insert(pageFavorites)
      .values({ userId: user.id, pageId: page.id })
      .returning();

    expect(row?.userId).toBe(user.id);
    expect(row?.pageId).toBe(page.id);
    expect(row?.createdAt).toBeInstanceOf(Date);
  });

  it("allows one page favorited by two users and rejects duplicate pairs", async () => {
    const db = test.handle.db;
    const firstUser = await insertUser();
    const secondUser = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, firstUser.id);

    await db.insert(pageFavorites).values({ userId: firstUser.id, pageId: page.id });
    await db.insert(pageFavorites).values({ userId: secondUser.id, pageId: page.id });
    const all = await db.select().from(pageFavorites).where(eq(pageFavorites.pageId, page.id));
    expect(all).toHaveLength(2);

    const duplicate = await captureError(
      db.insert(pageFavorites).values({ userId: firstUser.id, pageId: page.id }),
    );
    expect(sqlStateOf(duplicate)).toBe("23505");
    expect(constraintOf(duplicate)).toBe("page_favorites_user_id_page_id_pk");
  });

  it("rejects missing user and missing page foreign keys", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, user.id);

    const badUser = await captureError(
      db.insert(pageFavorites).values({ userId: randomUUID(), pageId: page.id }),
    );
    expect(sqlStateOf(badUser)).toBe("23503");

    const badPage = await captureError(
      db.insert(pageFavorites).values({ userId: user.id, pageId: randomUUID() }),
    );
    expect(sqlStateOf(badPage)).toBe("23503");
  });

  it("cascades favorite deletion when the user or page is deleted", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const otherUser = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, user.id);
    await db.insert(pageFavorites).values({ userId: user.id, pageId: page.id });
    await db.insert(pageFavorites).values({ userId: otherUser.id, pageId: page.id });

    await db.delete(users).where(eq(users.id, user.id));
    const afterUser = await db
      .select()
      .from(pageFavorites)
      .where(eq(pageFavorites.userId, user.id));
    expect(afterUser).toHaveLength(0);
    expect(
      await db.select().from(pageFavorites).where(eq(pageFavorites.userId, otherUser.id)),
    ).toHaveLength(1);

    await db.delete(pages).where(eq(pages.id, page.id));
    expect(await db.select().from(pageFavorites)).toHaveLength(0);
  });

  it("cascades favorite deletion via workspace delete", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, user.id);
    await db.insert(pageFavorites).values({ userId: user.id, pageId: page.id });

    await db.delete(workspaces).where(eq(workspaces.id, workspace.id));
    expect(await db.select().from(pages)).toHaveLength(0);
    expect(await db.select().from(pageFavorites)).toHaveLength(0);
  });

  it("queries by pageId and by user ordered by createdAt", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const otherUser = await insertUser();
    const workspace = await insertWorkspace();
    const firstPage = await insertPage(workspace.id, user.id);
    const secondPage = await insertPage(workspace.id, user.id);
    const earlier = new Date("2026-12-20T00:00:00.000Z");
    const later = new Date("2026-12-21T00:00:00.000Z");
    await db.insert(pageFavorites).values([
      { userId: user.id, pageId: firstPage.id, createdAt: earlier },
      { userId: user.id, pageId: secondPage.id, createdAt: later },
      { userId: otherUser.id, pageId: secondPage.id, createdAt: earlier },
    ]);

    const byPage = await db
      .select()
      .from(pageFavorites)
      .where(eq(pageFavorites.pageId, secondPage.id));
    expect(byPage).toHaveLength(2);

    const byUser = await db
      .select()
      .from(pageFavorites)
      .where(and(eq(pageFavorites.userId, user.id)))
      .orderBy(asc(pageFavorites.createdAt));
    expect(byUser.map((row) => row.pageId)).toEqual([firstPage.id, secondPage.id]);
  });
});
