import { randomUUID } from "node:crypto";
import { files as filesFromIndex } from "@ooorganize/db";
import * as schema from "@ooorganize/db/schema";
import { files, pages, users, workspaces } from "@ooorganize/db/schema";
import { and, eq } from "drizzle-orm";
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

describe("file schema", () => {
  let test: TestDatabase;

  beforeAll(async () => {
    test = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await test.cleanup();
  });

  beforeEach(async () => {
    const db = test.handle.db;
    await db.delete(files);
    await db.delete(workspaces);
    await db.delete(users);
  });

  async function insertUser() {
    const [user] = await test.handle.db
      .insert(users)
      .values({ email: `file-schema-${randomUUID()}@example.com` })
      .returning();
    if (user === undefined) {
      throw new Error("user insert failed");
    }
    return user;
  }

  async function insertWorkspace() {
    const [workspace] = await test.handle.db
      .insert(workspaces)
      .values({ name: `File workspace ${randomUUID()}` })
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

  function fileValues(overrides: Partial<typeof files.$inferInsert> = {}) {
    return {
      workspaceId: "",
      pageId: null,
      createdBy: null,
      name: "report.pdf",
      storageKey: randomUUID(),
      mimeType: "application/pdf",
      sizeBytes: 4,
      checksum: "a".repeat(64),
      ...overrides,
    };
  }

  it("resolves @ooorganize/db/schema files and equals the index export", () => {
    expect(schema.files).toBe(files);
    expect(filesFromIndex).toBe(files);
  });

  it("inserts and reads back defaults with nullable pageId and createdBy", async () => {
    const db = test.handle.db;
    const workspace = await insertWorkspace();

    const [row] = await db
      .insert(files)
      .values({
        workspaceId: workspace.id,
        name: "notes.txt",
        storageKey: randomUUID(),
        mimeType: "text/plain",
        sizeBytes: 0,
        checksum: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      })
      .returning();

    expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(row?.workspaceId).toBe(workspace.id);
    expect(row?.pageId).toBeNull();
    expect(row?.createdBy).toBeNull();
    expect(row?.createdAt).toBeInstanceOf(Date);
    expect(row?.updatedAt).toBeInstanceOf(Date);
    expect(row?.sizeBytes).toBe(0);
  });

  it("enforces unique storage keys and non-negative sizes", async () => {
    const db = test.handle.db;
    const workspace = await insertWorkspace();
    const sharedKey = randomUUID();

    await db.insert(files).values(fileValues({ workspaceId: workspace.id, storageKey: sharedKey }));
    const duplicate = await captureError(
      db.insert(files).values(fileValues({ workspaceId: workspace.id, storageKey: sharedKey })),
    );
    expect(sqlStateOf(duplicate)).toBe("23505");
    expect(constraintOf(duplicate)).toBe("files_storage_key_key");

    const negative = await captureError(
      db.insert(files).values(fileValues({ workspaceId: workspace.id, sizeBytes: -1 })),
    );
    expect(sqlStateOf(negative)).toBe("23514");
    expect(constraintOf(negative)).toBe("files_size_bytes_check");
  });

  it("rejects invalid workspace and page foreign keys", async () => {
    const db = test.handle.db;
    const workspace = await insertWorkspace();

    const badWorkspace = await captureError(
      db.insert(files).values(fileValues({ workspaceId: randomUUID() })),
    );
    expect(sqlStateOf(badWorkspace)).toBe("23503");

    const badPage = await captureError(
      db.insert(files).values(fileValues({ workspaceId: workspace.id, pageId: randomUUID() })),
    );
    expect(sqlStateOf(badPage)).toBe("23503");
  });

  it("cascades workspace deletes to pages and files", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, user.id);
    await db.insert(files).values(
      fileValues({
        workspaceId: workspace.id,
        pageId: page.id,
        createdBy: user.id,
      }),
    );

    await db.delete(workspaces).where(eq(workspaces.id, workspace.id));
    expect(await db.select().from(pages).where(eq(pages.workspaceId, workspace.id))).toHaveLength(
      0,
    );
    expect(await db.select().from(files).where(eq(files.workspaceId, workspace.id))).toHaveLength(
      0,
    );
  });

  it("cascades page deletes to files", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, user.id);
    await db.insert(files).values(
      fileValues({
        workspaceId: workspace.id,
        pageId: page.id,
        createdBy: user.id,
      }),
    );

    await db.delete(pages).where(eq(pages.id, page.id));
    expect(await db.select().from(files).where(eq(files.pageId, page.id))).toHaveLength(0);
  });

  it("sets createdBy to null when the user is deleted", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, user.id);
    const [inserted] = await db
      .insert(files)
      .values(
        fileValues({
          workspaceId: workspace.id,
          pageId: page.id,
          createdBy: user.id,
        }),
      )
      .returning();

    await db.delete(users).where(eq(users.id, user.id));
    const [afterDelete] = await db
      .select()
      .from(files)
      .where(eq(files.id, inserted?.id as string));
    expect(afterDelete).toBeDefined();
    expect(afterDelete?.createdBy).toBeNull();
  });

  it("supports querying by workspace/page and createdBy", async () => {
    const db = test.handle.db;
    const user = await insertUser();
    const workspace = await insertWorkspace();
    const page = await insertPage(workspace.id, user.id);
    const [linked] = await db
      .insert(files)
      .values(
        fileValues({
          workspaceId: workspace.id,
          pageId: page.id,
          createdBy: user.id,
        }),
      )
      .returning();
    await db.insert(files).values(
      fileValues({
        workspaceId: workspace.id,
        pageId: null,
        createdBy: null,
      }),
    );

    const byWorkspacePage = await db
      .select()
      .from(files)
      .where(and(eq(files.workspaceId, workspace.id), eq(files.pageId, page.id)));
    expect(byWorkspacePage.map((row) => row.id)).toEqual([linked?.id]);

    const byCreator = await db.select().from(files).where(eq(files.createdBy, user.id));
    expect(byCreator.map((row) => row.id)).toEqual([linked?.id]);
  });
});
