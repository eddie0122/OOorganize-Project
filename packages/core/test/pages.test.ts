// biome-ignore-all lint/style/noNonNullAssertion: tests assert rows exist before indexing
import {
  type AuthUser,
  type CreatePageInput,
  createMemberAccount,
  createPage,
  deletePagePermanently,
  duplicatePage,
  type FileStorage,
  fractionalIndexBetween,
  getPageTree,
  listFavorites,
  listTrash,
  type MovePageTarget,
  movePage,
  newId,
  PageError,
  PageForbiddenError,
  PageNotFoundError,
  type PageTreeNode,
  type PageUpdateInput,
  PageValidationError,
  readPage,
  restorePage,
  setFavorite,
  setupOwner,
  titleFromPlainText,
  titlePlainText,
  trashPage as trashPageService,
  updatePage,
} from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import { blocks, documents, files, pageFavorites, pages, workspaces } from "@ooorganize/db/schema";
import {
  blocksToYDoc,
  type EditorBlock,
  type EditorPartialBlock,
  type ProjectedBlock,
  projectBlocks,
  yDocToBlocks,
} from "@ooorganize/editor";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createTestDatabase, type TestDatabase } from "../../db/test/helpers.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function delay(ms = 8): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function captureError(factory: () => Promise<unknown>): Promise<unknown> {
  try {
    await factory();
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to reject");
}

async function expectValidation(factory: () => Promise<unknown>): Promise<void> {
  const error = await captureError(factory);
  expect(error).toBeInstanceOf(PageValidationError);
  expect((error as PageError).code).toBe("page_validation_error");
  expect((error as PageError).message.length).toBeGreaterThan(0);
}

async function expectForbidden(factory: () => Promise<unknown>): Promise<void> {
  const error = await captureError(factory);
  expect(error).toBeInstanceOf(PageForbiddenError);
  expect((error as PageError).code).toBe("page_forbidden");
}

async function expectNotFound(factory: () => Promise<unknown>): Promise<void> {
  const error = await captureError(factory);
  expect(error).toBeInstanceOf(PageNotFoundError);
  expect((error as PageError).code).toBe("page_not_found");
}

function treeIds(nodes: readonly PageTreeNode[]): string[] {
  return nodes.flatMap((node) => [node.id, ...treeIds(node.children)]);
}

describe("page services", () => {
  let test: TestDatabase;
  let db: Database;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let ownerUser: { id: string; email: string };
  let memberUser: { id: string; email: string };
  let owner: AuthUser;
  let member: AuthUser;
  let otherOwner: AuthUser;

  beforeAll(async () => {
    test = await createTestDatabase();
    db = test.handle.db;
    const setup = await setupOwner(db, {
      email: "owner@example.com",
      password: "owner-password-123",
      workspaceName: "Main workspace",
    });
    workspaceId = setup.workspace.id;
    ownerUser = setup.user;
    owner = { userId: setup.user.id, workspaceId, role: "owner" };

    const memberAccount = await createMemberAccount(db, {
      workspaceId,
      email: "member@example.com",
      password: "member-password-123",
    });
    memberUser = memberAccount.user;
    member = { userId: memberAccount.user.id, workspaceId, role: "member" };

    const [otherWorkspace] = await db
      .insert(workspaces)
      .values({ name: "Other workspace" })
      .returning();
    otherWorkspaceId = otherWorkspace!.id;
    otherOwner = { userId: setup.user.id, workspaceId: otherWorkspaceId, role: "owner" };
  }, 60_000);

  afterAll(async () => {
    await test.cleanup();
  });

  beforeEach(async () => {
    await db.delete(pageFavorites);
    await db.delete(files);
    await db.delete(blocks);
    await db.delete(documents);
    await db.delete(pages);
  });

  async function insertRawPage(
    overrides: Partial<typeof pages.$inferInsert> = {},
  ): Promise<typeof pages.$inferSelect> {
    const now = new Date();
    const parentType = overrides.parentType ?? "workspace";
    const parentId =
      overrides.parentId !== undefined
        ? overrides.parentId
        : parentType === "workspace"
          ? null
          : newId();
    const [row] = await db
      .insert(pages)
      .values({
        id: newId(),
        workspaceId,
        parentType,
        parentId,
        position: fractionalIndexBetween(null, null),
        title: [],
        icon: null,
        cover: null,
        properties: {},
        inTrash: false,
        trashedAt: null,
        createdBy: ownerUser.id,
        lastEditedBy: ownerUser.id,
        createdAt: now,
        lastEditedAt: now,
        ...overrides,
      })
      .returning();
    if (row === undefined) {
      throw new Error("raw page insert failed");
    }
    return row;
  }

  async function trashPage(pageId: string): Promise<Date> {
    const trashedAt = new Date();
    await db.update(pages).set({ inTrash: true, trashedAt }).where(eq(pages.id, pageId));
    return trashedAt;
  }

  async function pageRows(): Promise<Array<typeof pages.$inferSelect>> {
    return db.select().from(pages).where(eq(pages.workspaceId, workspaceId));
  }

  async function pageRow(pageId: string): Promise<typeof pages.$inferSelect> {
    const [row] = await db.select().from(pages).where(eq(pages.id, pageId));
    if (row === undefined) {
      throw new Error("expected page row to exist");
    }
    return row;
  }

  async function insertFileRow(
    pageId: string | null,
    overrides: Partial<typeof files.$inferInsert> = {},
  ): Promise<typeof files.$inferSelect> {
    const now = new Date();
    const [row] = await db
      .insert(files)
      .values({
        id: newId(),
        workspaceId,
        pageId,
        createdBy: ownerUser.id,
        name: "file.txt",
        storageKey: newId(),
        mimeType: "text/plain",
        sizeBytes: 3,
        checksum: "abc",
        createdAt: now,
        updatedAt: now,
        ...overrides,
      })
      .returning();
    if (row === undefined) {
      throw new Error("raw file insert failed");
    }
    return row;
  }

  function fakeStorage(options: { failingKeys?: ReadonlySet<string> } = {}): {
    storage: FileStorage;
    deletedKeys: string[];
  } {
    const deletedKeys: string[] = [];
    return {
      deletedKeys,
      storage: {
        put: () => Promise.resolve(),
        get: () => Promise.reject(new Error("get is not used")),
        delete: (key: string) => {
          if (options.failingKeys?.has(key) === true) {
            return Promise.reject(new Error("storage delete failed"));
          }
          deletedKeys.push(key);
          return Promise.resolve();
        },
      },
    };
  }

  async function seedSourceDocument(
    pageId: string,
    sourceBlocks: EditorPartialBlock[],
  ): Promise<ProjectedBlock[]> {
    const doc = blocksToYDoc(sourceBlocks);
    try {
      const state = Y.encodeStateAsUpdate(doc);
      const projected = projectBlocks(doc);
      const now = new Date();
      await db.update(documents).set({ state, updatedAt: now }).where(eq(documents.pageId, pageId));
      await db.delete(blocks).where(eq(blocks.pageId, pageId));
      if (projected.length > 0) {
        await db.insert(blocks).values(
          projected.map((block) => ({
            id: block.id,
            pageId,
            parentBlockId: block.parentBlockId,
            position: block.position,
            type: block.type,
            data: block.data,
            plainText: block.plainText,
            hasChildren: block.hasChildren,
            createdBy: ownerUser.id,
            lastEditedBy: ownerUser.id,
            createdAt: now,
            lastEditedAt: now,
          })),
        );
      }
      return projected;
    } finally {
      doc.destroy();
    }
  }

  function decodeDocumentState(state: Uint8Array): EditorBlock[] {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state);
      return yDocToBlocks(doc);
    } finally {
      doc.destroy();
    }
  }

  function projectDocumentState(state: Uint8Array): ProjectedBlock[] {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state);
      return projectBlocks(doc);
    } finally {
      doc.destroy();
    }
  }

  function withoutBlockIds(blocks: readonly EditorBlock[]): unknown[] {
    return blocks.map((block) => ({
      type: block.type,
      props: block.props,
      content: block.content,
      children: withoutBlockIds((block.children ?? []) as EditorBlock[]),
    }));
  }

  function collectBlockIds(blocks: readonly EditorBlock[]): string[] {
    const ids: string[] = [];
    for (const block of blocks) {
      ids.push(block.id);
      ids.push(...collectBlockIds((block.children ?? []) as EditorBlock[]));
    }
    return ids;
  }

  describe("createPage", () => {
    it("creates a root page, initial document state and paragraph projection", async () => {
      const page = await createPage(db, owner);

      expect(page.id).toMatch(UUID_V4_PATTERN);
      expect(page.workspaceId).toBe(workspaceId);
      expect(page.parentType).toBe("workspace");
      expect(page.parentId).toBeNull();
      expect(page.position).toBe(fractionalIndexBetween(null, null));
      expect(page.title).toEqual([]);
      expect(page.icon).toBeNull();
      expect(page.cover).toBeNull();
      expect(page.properties).toEqual({});
      expect(page.inTrash).toBe(false);
      expect(page.trashedAt).toBeNull();
      expect(page.createdBy).toBe(ownerUser.id);
      expect(page.lastEditedBy).toBe(ownerUser.id);
      expect(page.createdAt).toBeInstanceOf(Date);
      expect(page.lastEditedAt.getTime()).toBe(page.createdAt.getTime());

      const [document] = await db.select().from(documents).where(eq(documents.pageId, page.id));
      expect(document).toBeDefined();
      expect(document!.state).toBeInstanceOf(Uint8Array);
      expect(document!.state.length).toBeGreaterThan(0);
      expect(document!.updatedAt.getTime()).toBe(page.createdAt.getTime());

      const blockRows = await db.select().from(blocks).where(eq(blocks.pageId, page.id));
      expect(blockRows).toHaveLength(1);
      const block = blockRows[0]!;
      expect(block.id).toMatch(UUID_V4_PATTERN);
      expect(block.parentBlockId).toBeNull();
      expect(block.position).toBe(0);
      expect(block.type).toBe("paragraph");
      expect(block.plainText).toBe("");
      expect(block.hasChildren).toBe(false);
      expect(block.data).toEqual({
        props: {
          backgroundColor: "default",
          textColor: "default",
          textAlignment: "left",
        },
        content: [],
      });
      expect(block.createdBy).toBe(ownerUser.id);
      expect(block.lastEditedBy).toBe(ownerUser.id);
      expect(block.createdAt.getTime()).toBe(page.createdAt.getTime());
      expect(block.lastEditedAt.getTime()).toBe(page.createdAt.getTime());
    });

    it("stores rich titles and keeps the actor workspace", async () => {
      const page = await createPage(db, member, { title: "Hello 세계 🌍" });

      expect(page.workspaceId).toBe(workspaceId);
      expect(page.createdBy).toBe(memberUser.id);
      expect(page.lastEditedBy).toBe(memberUser.id);
      expect(page.title).toEqual([
        { type: "text", text: { content: "Hello 세계 🌍", link: null } },
      ]);
      expect(titlePlainText(page.title)).toBe("Hello 세계 🌍");

      const empty = await createPage(db, owner, { title: "" });
      expect(empty.title).toEqual([]);
    });

    it("creates nested pages and defaults parentType from parentId", async () => {
      const parent = await createPage(db, owner, { title: "Parent" });
      const explicit = await createPage(db, owner, {
        parentType: "page",
        parentId: parent.id,
        title: "Child",
      });
      expect(explicit.parentType).toBe("page");
      expect(explicit.parentId).toBe(parent.id);
      expect(explicit.position).toBe(fractionalIndexBetween(null, null));

      const implicit = await createPage(db, owner, { parentId: parent.id, title: "Child 2" });
      expect(implicit.parentType).toBe("page");
      expect(implicit.parentId).toBe(parent.id);
      expect(explicit.position < implicit.position).toBe(true);
    });

    it("appends sibling pages in strictly increasing byte order", async () => {
      const first = await createPage(db, owner, { title: "A" });
      const second = await createPage(db, owner, { title: "B" });
      const third = await createPage(db, owner, { title: "C" });

      expect(first.position < second.position).toBe(true);
      expect(second.position < third.position).toBe(true);
      expect(
        Buffer.compare(Buffer.from(first.position), Buffer.from(second.position)),
      ).toBeLessThan(0);
    });

    it("places pages with afterId, beforeId and both bounds", async () => {
      const a = await createPage(db, owner, { title: "A" });
      const b = await createPage(db, owner, { title: "B" });

      const after = await createPage(db, owner, { title: "after A", afterId: a.id });
      expect(a.position < after.position).toBe(true);
      expect(after.position < b.position).toBe(true);

      const before = await createPage(db, owner, { title: "before A", beforeId: a.id });
      expect(before.position < a.position).toBe(true);

      const between = await createPage(db, owner, {
        title: "between",
        afterId: a.id,
        beforeId: after.id,
      });
      expect(a.position < between.position).toBe(true);
      expect(between.position < after.position).toBe(true);
    });

    it("rejects invalid parents and titles", async () => {
      const parent = await createPage(db, owner, { title: "Parent" });
      const trashedParent = await createPage(db, owner, { title: "Trashed" });
      await trashPage(trashedParent.id);
      const blockParent = await insertRawPage({ parentType: "block", parentId: newId() });
      const otherWorkspaceParent = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
      });

      await expectValidation(() => createPage(db, owner, { parentType: "block" as never }));
      await expectValidation(() => createPage(db, owner, { parentType: "data_source" as never }));
      await expectValidation(() => createPage(db, owner, { parentType: "unknown" as never }));
      await expectValidation(() =>
        createPage(db, owner, { parentType: "workspace", parentId: parent.id }),
      );
      await expectValidation(() => createPage(db, owner, { parentType: "page", parentId: null }));
      await expectValidation(() =>
        createPage(db, owner, { parentType: "page", parentId: "not-a-uuid" }),
      );
      await expectValidation(() =>
        createPage(db, owner, { parentType: "page", parentId: newId() }),
      );
      await expectValidation(() =>
        createPage(db, owner, { parentType: "page", parentId: trashedParent.id }),
      );
      await expectValidation(() =>
        createPage(db, owner, { parentType: "page", parentId: blockParent.id }),
      );
      await expectValidation(() =>
        createPage(db, owner, { parentType: "page", parentId: otherWorkspaceParent.id }),
      );
      await expectValidation(() => createPage(db, owner, { title: "x".repeat(2001) }));
      await expectValidation(() => createPage(db, owner, { title: "bad\u0000title" }));
      await expectValidation(() => createPage(db, owner, { title: 42 as unknown as string }));
      await expectValidation(() => createPage(db, owner, null as unknown as CreatePageInput));
    });

    it("rejects invalid sibling bounds", async () => {
      const a = await createPage(db, owner, { title: "A" });
      const b = await createPage(db, owner, { title: "B" });
      const otherParent = await createPage(db, owner, { title: "Other parent" });
      const otherChild = await createPage(db, owner, {
        parentId: otherParent.id,
        title: "Other child",
      });
      const trashed = await createPage(db, owner, { title: "Trashed" });
      await trashPage(trashed.id);
      const otherWorkspace = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
      });

      await expectValidation(() => createPage(db, owner, { afterId: a.id, beforeId: a.id }));
      await expectValidation(() => createPage(db, owner, { afterId: b.id, beforeId: a.id }));
      await expectValidation(() => createPage(db, owner, { afterId: "not-a-uuid" }));
      await expectValidation(() => createPage(db, owner, { beforeId: newId() }));
      await expectValidation(() => createPage(db, owner, { afterId: otherChild.id }));
      await expectValidation(() => createPage(db, owner, { afterId: trashed.id }));
      await expectValidation(() => createPage(db, owner, { beforeId: otherWorkspace.id }));
    });
  });

  describe("duplicatePage", () => {
    const blockId = (value: number): string =>
      `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
    const sourceBlocks: EditorPartialBlock[] = [
      {
        id: blockId(1),
        type: "callout",
        props: { icon: "⚠️" },
        content: "Remember this",
        children: [
          { id: blockId(2), type: "paragraph", props: {}, content: "child text", children: [] },
        ],
      },
      { id: blockId(3), type: "paragraph", props: {}, content: "after", children: [] },
    ];

    it("copies validated metadata and fresh-id nested content without touching the source", async () => {
      const source = await createPage(db, owner, { title: "Original" });
      await updatePage(db, owner, source.id, {
        title: "Source title",
        icon: { type: "emoji", emoji: "📄", nested: { deep: [1, "x"] } },
        cover: { type: "file", fileId: "file-1", url: "/api/files/file-1" },
        properties: { custom: "keep", nested: { list: [1, null, "x"] } },
      });
      const sourceSummary = await readPage(db, owner, source.id);
      const seededBlocks = await seedSourceDocument(source.id, sourceBlocks);
      expect(seededBlocks.map((block) => block.id)).toEqual([blockId(1), blockId(2), blockId(3)]);
      const sourceRowBefore = await pageRow(source.id);
      const sourceDocsBefore = await db
        .select()
        .from(documents)
        .where(eq(documents.pageId, source.id));
      const sourceBlocksBefore = await db.select().from(blocks).where(eq(blocks.pageId, source.id));

      await delay();
      const duplicated = await duplicatePage(db, member, source.id);

      expect(duplicated.id).toMatch(UUID_V4_PATTERN);
      expect(duplicated.id).not.toBe(source.id);
      expect(duplicated.workspaceId).toBe(workspaceId);
      expect(duplicated.parentType).toBe("workspace");
      expect(duplicated.parentId).toBeNull();
      expect(duplicated.position > sourceSummary.position).toBe(true);
      expect(duplicated.title).toEqual(sourceSummary.title);
      expect(duplicated.icon).toEqual(sourceSummary.icon);
      expect(duplicated.cover).toEqual(sourceSummary.cover);
      expect(duplicated.properties).toEqual(sourceSummary.properties);
      expect(duplicated.inTrash).toBe(false);
      expect(duplicated.trashedAt).toBeNull();
      expect(duplicated.createdBy).toBe(memberUser.id);
      expect(duplicated.lastEditedBy).toBe(memberUser.id);
      expect(duplicated.createdAt.getTime()).toBe(duplicated.lastEditedAt.getTime());
      expect(duplicated.lastEditedAt.getTime()).toBeGreaterThan(
        sourceSummary.lastEditedAt.getTime(),
      );

      const mutableProperties = duplicated.properties as {
        nested?: { list?: unknown[] };
      };
      mutableProperties.nested?.list?.push("mutated");
      duplicated.icon = { mutated: true };
      expect(await readPage(db, owner, source.id)).toEqual(sourceSummary);

      expect(await pageRow(source.id)).toEqual(sourceRowBefore);
      expect(await db.select().from(documents).where(eq(documents.pageId, source.id))).toEqual(
        sourceDocsBefore,
      );
      expect(await db.select().from(blocks).where(eq(blocks.pageId, source.id))).toEqual(
        sourceBlocksBefore,
      );

      const newDocs = await db.select().from(documents).where(eq(documents.pageId, duplicated.id));
      expect(newDocs).toHaveLength(1);
      const newDocRow = newDocs[0]!;
      const sourceState = sourceDocsBefore[0]!.state;
      expect(Buffer.from(newDocRow.state).equals(Buffer.from(sourceState))).toBe(false);
      const sourceDecoded = decodeDocumentState(sourceState);
      const copiedDecoded = decodeDocumentState(newDocRow.state);
      expect(withoutBlockIds(copiedDecoded)).toEqual(withoutBlockIds(sourceDecoded));

      const sourceIds = collectBlockIds(sourceDecoded);
      expect(sourceIds).toEqual([blockId(1), blockId(2), blockId(3)]);
      const copiedIds = collectBlockIds(copiedDecoded);
      expect(copiedIds).toHaveLength(sourceIds.length);
      expect(new Set(copiedIds).size).toBe(copiedIds.length);
      for (const block of copiedIds) {
        expect(block).toMatch(UUID_V4_PATTERN);
        expect(sourceIds).not.toContain(block);
      }

      const newBlockRows = await db.select().from(blocks).where(eq(blocks.pageId, duplicated.id));
      expect(newBlockRows).toHaveLength(3);
      const storedProjection = newBlockRows
        .map((row) => ({
          id: row.id,
          parentBlockId: row.parentBlockId,
          position: row.position,
          type: row.type,
          data: row.data,
          plainText: row.plainText,
          hasChildren: row.hasChildren,
        }))
        .sort((left, right) => left.id.localeCompare(right.id));
      const projectedDocument = projectDocumentState(newDocRow.state)
        .map((row) => ({
          id: row.id,
          parentBlockId: row.parentBlockId,
          position: row.position,
          type: row.type,
          data: row.data,
          plainText: row.plainText,
          hasChildren: row.hasChildren,
        }))
        .sort((left, right) => left.id.localeCompare(right.id));
      expect(storedProjection).toEqual(projectedDocument);
      expect(newBlockRows.map((row) => row.id).sort()).toEqual([...copiedIds].sort());
      for (const row of newBlockRows) {
        expect(row.createdBy).toBe(memberUser.id);
        expect(row.lastEditedBy).toBe(memberUser.id);
        expect(row.createdAt.getTime()).toBe(duplicated.createdAt.getTime());
        expect(row.lastEditedAt.getTime()).toBe(duplicated.createdAt.getTime());
      }
    });

    it("keeps nested parents and inserts copies immediately after the source", async () => {
      const root = await createPage(db, owner, { title: "Root" });
      const first = await createPage(db, owner, { parentId: root.id, title: "First" });
      const second = await createPage(db, owner, { parentId: root.id, title: "Second" });

      const firstCopy = await duplicatePage(db, owner, first.id);
      expect(firstCopy.parentType).toBe("page");
      expect(firstCopy.parentId).toBe(root.id);
      expect(first.position < firstCopy.position).toBe(true);
      expect(firstCopy.position < second.position).toBe(true);

      let tree = await getPageTree(db, owner);
      let rootNode = tree.find((node) => node.id === root.id)!;
      expect(rootNode.children.map((node) => node.id)).toEqual([first.id, firstCopy.id, second.id]);

      const secondCopy = await duplicatePage(db, owner, second.id);
      expect(secondCopy.parentType).toBe("page");
      expect(secondCopy.parentId).toBe(root.id);
      expect(second.position < secondCopy.position).toBe(true);

      tree = await getPageTree(db, owner);
      rootNode = tree.find((node) => node.id === root.id)!;
      expect(rootNode.children.map((node) => node.id)).toEqual([
        first.id,
        firstCopy.id,
        second.id,
        secondCopy.id,
      ]);
    });

    it("orders duplicated root pages immediately after the source", async () => {
      const first = await createPage(db, owner, { title: "Root first" });
      const second = await createPage(db, owner, { title: "Root second" });

      const firstCopy = await duplicatePage(db, owner, first.id);
      expect(firstCopy.parentType).toBe("workspace");
      expect(firstCopy.parentId).toBeNull();
      expect(first.position < firstCopy.position).toBe(true);
      expect(firstCopy.position < second.position).toBe(true);

      const secondCopy = await duplicatePage(db, owner, second.id);
      expect(secondCopy.parentType).toBe("workspace");
      expect(secondCopy.parentId).toBeNull();
      expect(second.position < secondCopy.position).toBe(true);

      const tree = await getPageTree(db, owner);
      expect(tree.map((node) => node.id)).toEqual([
        first.id,
        firstCopy.id,
        second.id,
        secondCopy.id,
      ]);
    });

    it("falls back to the workspace root when the nested parent is unavailable", async () => {
      const rootA = await createPage(db, owner, { title: "Root A" });
      const rootB = await createPage(db, owner, { title: "Root B" });
      const trashedParent = await createPage(db, owner, { title: "Trashed parent" });
      const underTrashed = await createPage(db, owner, {
        parentId: trashedParent.id,
        title: "Under trashed",
      });
      await trashPage(trashedParent.id);

      const missingParentSource = await insertRawPage({
        parentType: "page",
        parentId: newId(),
        title: titleFromPlainText("Missing parent"),
        position: "a5",
      });
      const blockParent = await insertRawPage({
        parentType: "block",
        parentId: newId(),
        title: titleFromPlainText("Block parent"),
      });
      const underBlock = await insertRawPage({
        parentType: "page",
        parentId: blockParent.id,
        title: titleFromPlainText("Under block"),
        position: "a6",
      });
      const otherParent = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
        title: titleFromPlainText("Other parent"),
      });
      const underOther = await insertRawPage({
        parentType: "page",
        parentId: otherParent.id,
        title: titleFromPlainText("Under other"),
        position: "a7",
      });

      const copyIds: string[] = [];
      let lastRootPosition = rootB.position;
      for (const sourcePage of [underTrashed, missingParentSource, underBlock, underOther]) {
        const copy = await duplicatePage(db, owner, sourcePage.id);
        expect(copy.parentType).toBe("workspace");
        expect(copy.parentId).toBeNull();
        expect(copy.position > lastRootPosition).toBe(true);
        lastRootPosition = copy.position;
        copyIds.push(copy.id);
      }

      const tree = await getPageTree(db, owner);
      expect(tree.map((node) => node.id)).toEqual([rootA.id, rootB.id, ...copyIds]);
      expect(tree.find((node) => node.id === rootA.id)!.children).toEqual([]);
    });

    it("falls back to initial content when the source document is missing, empty or corrupt", async () => {
      const kinds = ["missing", "empty", "corrupt"] as const;
      for (const kind of kinds) {
        const source = await createPage(db, owner, { title: `Fallback ${kind}` });
        const sourceBlockIds = (
          await db.select().from(blocks).where(eq(blocks.pageId, source.id))
        ).map((row) => row.id);
        expect(sourceBlockIds).toHaveLength(1);
        if (kind === "missing") {
          await db.delete(documents).where(eq(documents.pageId, source.id));
          await db.delete(blocks).where(eq(blocks.pageId, source.id));
        } else if (kind === "empty") {
          await db
            .update(documents)
            .set({ state: new Uint8Array(), updatedAt: new Date() })
            .where(eq(documents.pageId, source.id));
        } else {
          await db
            .update(documents)
            .set({
              state: new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255, 255, 255]),
              updatedAt: new Date(),
            })
            .where(eq(documents.pageId, source.id));
        }

        const copy = await duplicatePage(db, owner, source.id);
        const [copyDoc] = await db.select().from(documents).where(eq(documents.pageId, copy.id));
        expect(copyDoc).toBeDefined();
        expect(copyDoc!.state.byteLength).toBeGreaterThan(0);
        const decoded = decodeDocumentState(copyDoc!.state);
        expect(decoded).toHaveLength(1);
        const projected = projectDocumentState(copyDoc!.state);
        expect(projected).toHaveLength(1);
        expect(projected[0]!.type).toBe("paragraph");
        expect(projected[0]!.plainText).toBe("");
        expect(projected[0]!.hasChildren).toBe(false);
        expect(projected[0]!.id).toMatch(UUID_V4_PATTERN);
        expect(sourceBlockIds).not.toContain(projected[0]!.id);
        const rows = await db.select().from(blocks).where(eq(blocks.pageId, copy.id));
        expect(rows).toHaveLength(1);
        expect(rows[0]!.id).toBe(projected[0]!.id);
        expect(rows[0]!.type).toBe("paragraph");
      }
    });

    it("normalizes legacy metadata and rejects invalid stored metadata without inserting", async () => {
      const legacy = await insertRawPage({
        title: [
          { type: "text", text: { content: "Legacy" } },
          { type: "other", text: { content: "ignored" } },
          null,
        ] as unknown as (typeof pages.$inferSelect)["title"],
        icon: ["icon", 1, { ok: true }],
        properties: { legacy: true },
      });
      const copy = await duplicatePage(db, owner, legacy.id);
      expect(copy.title).toEqual(titleFromPlainText("Legacy"));
      expect(copy.icon).toEqual(["icon", 1, { ok: true }]);
      expect(copy.properties).toEqual({ legacy: true });

      const beforeCount = (await pageRows()).length;
      const oversized = await insertRawPage({ icon: "x".repeat(65 * 1024) });
      expect((await pageRows()).length).toBe(beforeCount + 1);
      await expectValidation(() => duplicatePage(db, owner, oversized.id));
      expect((await pageRows()).length).toBe(beforeCount + 1);
    });

    it("rejects trashed and non-Phase-1 source pages without inserting", async () => {
      const trashed = await createPage(db, owner, { title: "Trashed source" });
      await trashPage(trashed.id);
      const beforeCount = (await pageRows()).length;
      await expectValidation(() => duplicatePage(db, owner, trashed.id));
      expect((await pageRows()).length).toBe(beforeCount);

      for (const parentType of ["block", "data_source"] as const) {
        const unsupported = await insertRawPage({ parentType, parentId: newId() });
        const countBefore = (await pageRows()).length;
        await expectValidation(() => duplicatePage(db, owner, unsupported.id));
        expect((await pageRows()).length).toBe(countBefore);
      }
    });

    it("allows owners and members and denies anonymous and inaccessible pages", async () => {
      const page = await createPage(db, owner, { title: "Shared" });
      const ownerCopy = await duplicatePage(db, owner, page.id);
      expect(ownerCopy.createdBy).toBe(ownerUser.id);
      expect(ownerCopy.lastEditedBy).toBe(ownerUser.id);
      const memberCopy = await duplicatePage(db, member, page.id);
      expect(memberCopy.createdBy).toBe(memberUser.id);
      expect(memberCopy.lastEditedBy).toBe(memberUser.id);
      expect(memberCopy.id).not.toBe(ownerCopy.id);

      await expectForbidden(() => duplicatePage(db, null, page.id));
      const otherPage = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
        title: titleFromPlainText("Other workspace page"),
      });
      await expectNotFound(() => duplicatePage(db, owner, otherPage.id));
      await expectNotFound(() => duplicatePage(db, otherOwner, page.id));
      await expectNotFound(() => duplicatePage(db, owner, newId()));
      await expectNotFound(() => duplicatePage(db, owner, "not-a-uuid"));
    });
  });

  describe("getPageTree", () => {
    it("returns a nested tree ordered by position then id", async () => {
      const root1 = await createPage(db, owner, { title: "root1" });
      const root2 = await createPage(db, owner, { title: "root2" });
      const child1 = await createPage(db, owner, { parentId: root1.id, title: "child1" });
      const child2 = await createPage(db, owner, { parentId: root1.id, title: "child2" });
      const grandchild = await createPage(db, owner, {
        parentId: child1.id,
        title: "grandchild",
      });
      const root2Child = await createPage(db, owner, { parentId: root2.id, title: "root2 child" });

      const tree = await getPageTree(db, owner);
      expect(tree.map((node) => node.id)).toEqual([root1.id, root2.id]);
      expect(tree[0]!.children.map((node) => node.id)).toEqual([child1.id, child2.id]);
      expect(tree[0]!.children[0]!.children.map((node) => node.id)).toEqual([grandchild.id]);
      expect(tree[1]!.children.map((node) => node.id)).toEqual([root2Child.id]);
      expect(tree[0]!.children[0]!.children[0]!.children).toEqual([]);
      expect(tree[0]!.title).toEqual(titleFromPlainText("root1"));
    });

    it("returns the same tree for members and rejects anonymous access", async () => {
      const root = await createPage(db, owner, { title: "root" });
      await createPage(db, owner, { parentId: root.id, title: "child" });

      const ownerTree = await getPageTree(db, owner);
      const memberTree = await getPageTree(db, member);
      expect(memberTree).toEqual(ownerTree);
      await expectForbidden(() => getPageTree(db, null));
    });

    it("drops trashed, orphaned, cyclic, cross-workspace and non-Phase-1 rows", async () => {
      const root = await createPage(db, owner, { title: "root" });
      const activeChild = await createPage(db, owner, { parentId: root.id, title: "active child" });
      const trashedRoot = await createPage(db, owner, { title: "trashed root" });
      const childOfTrashed = await createPage(db, owner, {
        parentId: trashedRoot.id,
        title: "child of trashed",
      });
      await trashPage(trashedRoot.id);

      const orphan = await insertRawPage({ parentType: "page", parentId: newId() });
      const cycleA = await insertRawPage({ parentType: "page", parentId: newId() });
      const cycleB = await insertRawPage({ parentType: "page", parentId: cycleA.id });
      await db.update(pages).set({ parentId: cycleB.id }).where(eq(pages.id, cycleA.id));
      const selfCycle = await insertRawPage({ parentType: "page", parentId: newId() });
      await db.update(pages).set({ parentId: selfCycle.id }).where(eq(pages.id, selfCycle.id));
      const nonPhaseOne = await insertRawPage({ parentType: "block", parentId: newId() });
      const otherWorkspacePage = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
      });
      const crossWorkspaceParent = await insertRawPage({
        parentType: "page",
        parentId: otherWorkspacePage.id,
      });

      const tree = await getPageTree(db, owner);
      const ids = treeIds(tree);
      expect(tree.map((node) => node.id)).toEqual([root.id]);
      expect(tree[0]!.children.map((node) => node.id)).toEqual([activeChild.id]);
      for (const excluded of [
        trashedRoot.id,
        childOfTrashed.id,
        orphan.id,
        cycleA.id,
        cycleB.id,
        selfCycle.id,
        nonPhaseOne.id,
        otherWorkspacePage.id,
        crossWorkspaceParent.id,
      ]) {
        expect(ids).not.toContain(excluded);
      }
      expect(new Set(ids).size).toBe(ids.length);
    });

    it("orders equal-position siblings deterministically and handles tie bounds", async () => {
      const lowId = "00000000-0000-4000-8000-000000000001";
      const highId = "00000000-0000-4000-8000-000000000002";
      await insertRawPage({ id: highId, position: "M", parentType: "workspace" });
      await insertRawPage({ id: lowId, position: "M", parentType: "workspace" });

      const tree = await getPageTree(db, owner);
      expect(tree.map((node) => node.id)).toEqual([lowId, highId]);

      const appended = await createPage(db, owner, { title: "appended" });
      expect(appended.position > "M").toBe(true);
      const prepended = await createPage(db, owner, { title: "prepended", beforeId: lowId });
      expect(prepended.position < "M").toBe(true);

      await expectValidation(() => createPage(db, owner, { afterId: lowId }));
      await expectValidation(() => createPage(db, owner, { beforeId: highId }));
    });
  });

  describe("readPage", () => {
    it("returns the summary for an active page and normalizes the id", async () => {
      const page = await createPage(db, owner, { title: "Read me" });
      const read = await readPage(db, owner, page.id);
      expect(read).toEqual(page);
      const uppercase = await readPage(db, member, page.id.toUpperCase());
      expect(uppercase.id).toBe(page.id);
      expect(titlePlainText(uppercase.title)).toBe("Read me");
    });

    it("returns not found for missing, invalid and cross-workspace pages", async () => {
      const page = await createPage(db, owner, { title: "Mine" });
      await expectNotFound(() => readPage(db, owner, newId()));
      await expectNotFound(() => readPage(db, owner, "not-a-uuid"));
      await expectNotFound(() => readPage(db, owner, 123 as unknown as string));
      await expectNotFound(() => readPage(db, otherOwner, page.id));
    });

    it("allows member reads of trashed pages", async () => {
      const page = await createPage(db, owner, { title: "Trash me" });
      const trashedAt = await trashPage(page.id);
      const read = await readPage(db, member, page.id);
      expect(read.inTrash).toBe(true);
      expect(read.trashedAt?.getTime()).toBe(trashedAt.getTime());
    });

    it("normalizes malformed stored title, icon and properties defensively", async () => {
      const raw = await insertRawPage({
        title: [
          { type: "text", text: { content: "ok", link: null } },
          { type: "nope" },
          { type: "text", text: { content: 5 } },
          "string",
          null,
        ],
        icon: "icon",
        properties: [],
      });
      const read = await readPage(db, owner, raw.id);
      expect(read.title).toEqual([{ type: "text", text: { content: "ok", link: null } }]);
      expect(read.icon).toBe("icon");
      expect(read.properties).toEqual({});

      const nonArray = await insertRawPage({ title: { wrong: true } });
      expect((await readPage(db, owner, nonArray.id)).title).toEqual([]);
    });
  });

  describe("updatePage", () => {
    it("updates title, icon, cover and properties and tracks lastEditedBy/LWW", async () => {
      const page = await createPage(db, owner, { title: "Original" });
      const beforeDoc = await db.select().from(documents).where(eq(documents.pageId, page.id));
      const beforeBlocks = await db.select().from(blocks).where(eq(blocks.pageId, page.id));

      await delay();
      const first = await updatePage(db, owner, page.id, {
        title: "First",
        icon: { type: "emoji", value: "📄" },
        cover: ["cover", 1],
        properties: { done: false, count: 2, nested: { list: [1, null, "x"] } },
      });
      expect(first.title).toEqual(titleFromPlainText("First"));
      expect(first.icon).toEqual({ type: "emoji", value: "📄" });
      expect(first.cover).toEqual(["cover", 1]);
      expect(first.properties).toEqual({ done: false, count: 2, nested: { list: [1, null, "x"] } });
      expect(first.lastEditedBy).toBe(ownerUser.id);
      expect(first.lastEditedAt.getTime()).toBeGreaterThan(page.lastEditedAt.getTime());
      expect(first.createdBy).toBe(page.createdBy);
      expect(first.createdAt.getTime()).toBe(page.createdAt.getTime());

      const afterDoc = await db.select().from(documents).where(eq(documents.pageId, page.id));
      const afterBlocks = await db.select().from(blocks).where(eq(blocks.pageId, page.id));
      expect(afterDoc).toEqual(beforeDoc);
      expect(afterBlocks).toEqual(beforeBlocks);

      await delay();
      const second = await updatePage(db, member, page.id, {
        title: "Second",
        icon: null,
        cover: null,
        properties: {},
      });
      expect(titlePlainText(second.title)).toBe("Second");
      expect(second.icon).toBeNull();
      expect(second.cover).toBeNull();
      expect(second.properties).toEqual({});
      expect(second.lastEditedBy).toBe(memberUser.id);
      expect(second.lastEditedAt.getTime()).toBeGreaterThan(first.lastEditedAt.getTime());

      const [row] = await db.select().from(pages).where(eq(pages.id, page.id));
      expect(titlePlainText(row!.title)).toBe("Second");
      expect(row!.lastEditedBy).toBe(memberUser.id);
    });

    it("only updates provided metadata fields", async () => {
      const page = await createPage(db, owner, { title: "Keep" });
      await updatePage(db, owner, page.id, {
        icon: "icon-url",
        cover: "cover-url",
        properties: { a: 1 },
      });
      await delay();
      const updated = await updatePage(db, owner, page.id, { cover: null });
      expect(titlePlainText(updated.title)).toBe("Keep");
      expect(updated.icon).toBe("icon-url");
      expect(updated.cover).toBeNull();
      expect(updated.properties).toEqual({ a: 1 });
    });

    it("rejects malformed patches without changing the page", async () => {
      const page = await createPage(db, owner, { title: "Before" });
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      let deep: unknown = "leaf";
      for (let depth = 0; depth < 100; depth += 1) {
        deep = [deep];
      }

      const invalidPatches: unknown[] = [
        null,
        [],
        "patch",
        {},
        { title: undefined },
        { unknownField: true },
        { title: "ok", extra: true },
        { title: null },
        { title: 42 },
        { title: "x".repeat(2001) },
        { title: "bad\u0000title" },
        { title: "bad\ud800title" },
        { icon: () => undefined },
        { icon: Symbol("icon") },
        { icon: 1n },
        { icon: Number.NaN },
        { icon: Number.POSITIVE_INFINITY },
        { icon: cyclic },
        { icon: deep },
        { icon: "x".repeat(65 * 1024) },
        { icon: "bad\u0000icon" },
        { icon: "\ud800" },
        { cover: { "bad\u0000key": 1 } },
        { properties: null },
        { properties: [] },
        { properties: "text" },
        { properties: { value: undefined } },
        { properties: { value: () => undefined } },
        { properties: { value: Number.NaN } },
        { properties: { value: cyclic } },
        { properties: { "bad\ud800key": 1 } },
        { properties: { big: "x".repeat(65 * 1024) } },
      ];

      for (const patch of invalidPatches) {
        await expectValidation(() =>
          updatePage(db, owner, page.id, patch as unknown as PageUpdateInput),
        );
      }

      const current = await readPage(db, owner, page.id);
      expect(titlePlainText(current.title)).toBe("Before");
      expect(current.icon).toBeNull();
      expect(current.cover).toBeNull();
      expect(current.properties).toEqual({});
    });

    it("returns not found for missing, invalid and cross-workspace pages", async () => {
      const page = await createPage(db, owner, { title: "Mine" });
      await expectNotFound(() => updatePage(db, owner, newId(), { title: "x" }));
      await expectNotFound(() => updatePage(db, owner, "bad-id", { title: "x" }));
      await expectNotFound(() => updatePage(db, otherOwner, page.id, { title: "hacked" }));
      await expectNotFound(() =>
        updatePage(db, owner, newId(), { badField: true } as unknown as PageUpdateInput),
      );
    });
  });

  describe("movePage", () => {
    it("reorders within the same parent and preserves other fields", async () => {
      const a = await createPage(db, owner, { title: "A" });
      const b = await createPage(db, owner, { title: "B" });
      const c = await createPage(db, owner, { title: "C" });
      await updatePage(db, owner, c.id, { icon: "c-icon", properties: { p: 1 } });
      const beforeC = await readPage(db, owner, c.id);
      const beforeBlocks = await db.select().from(blocks);
      const beforeDocs = await db.select().from(documents);

      await delay();
      const moved = await movePage(db, member, c.id, {
        parentType: "workspace",
        afterId: a.id,
      });
      expect(a.position < moved.position).toBe(true);
      expect(moved.position < b.position).toBe(true);
      expect(moved.parentType).toBe("workspace");
      expect(moved.parentId).toBeNull();
      expect(moved.lastEditedBy).toBe(memberUser.id);
      expect(moved.lastEditedAt.getTime()).toBeGreaterThan(beforeC.lastEditedAt.getTime());
      expect(titlePlainText(moved.title)).toBe("C");
      expect(moved.icon).toBe("c-icon");
      expect(moved.properties).toEqual({ p: 1 });
      expect(moved.createdBy).toBe(beforeC.createdBy);
      expect(moved.createdAt.getTime()).toBe(beforeC.createdAt.getTime());
      expect(moved.trashedAt).toBeNull();
      expect(await db.select().from(blocks)).toEqual(beforeBlocks);
      expect(await db.select().from(documents)).toEqual(beforeDocs);
    });

    it("moves across parents and to the workspace root with children following", async () => {
      const r1 = await createPage(db, owner, { title: "R1" });
      const r2 = await createPage(db, owner, { title: "R2" });
      const child = await createPage(db, owner, { parentId: r1.id, title: "Child" });
      const grandchild = await createPage(db, owner, {
        parentId: child.id,
        title: "Grandchild",
      });
      const existing = await createPage(db, owner, { parentId: r2.id, title: "Existing" });

      const moved = await movePage(db, owner, child.id, {
        parentType: "page",
        parentId: r2.id,
      });
      expect(moved.parentType).toBe("page");
      expect(moved.parentId).toBe(r2.id);
      expect(existing.position < moved.position).toBe(true);

      let tree = await getPageTree(db, owner);
      const r2Node = tree.find((node) => node.id === r2.id)!;
      expect(r2Node.children.map((node) => node.id)).toEqual([existing.id, child.id]);
      expect(r2Node.children[1]!.children.map((node) => node.id)).toEqual([grandchild.id]);

      await delay();
      const toRoot = await movePage(db, owner, child.id, { parentType: "workspace" });
      expect(toRoot.parentType).toBe("workspace");
      expect(toRoot.parentId).toBeNull();
      tree = await getPageTree(db, owner);
      expect(tree.map((node) => node.id)).toEqual([r1.id, r2.id, child.id]);
      expect(tree[2]!.children.map((node) => node.id)).toEqual([grandchild.id]);
      expect(tree[1]!.children.map((node) => node.id)).toEqual([existing.id]);
    });

    it("supports beforeId, both bounds and append in move targets", async () => {
      const a = await createPage(db, owner, { title: "A" });
      const b = await createPage(db, owner, { title: "B" });
      const c = await createPage(db, owner, { title: "C" });
      const moving = await createPage(db, owner, { title: "Moving" });

      const before = await movePage(db, owner, moving.id, {
        parentType: "workspace",
        beforeId: b.id,
      });
      expect(a.position < before.position).toBe(true);
      expect(before.position < b.position).toBe(true);

      const between = await movePage(db, owner, moving.id, {
        parentType: "workspace",
        afterId: a.id,
        beforeId: b.id,
      });
      expect(a.position < between.position).toBe(true);
      expect(between.position < b.position).toBe(true);

      await delay();
      const appended = await movePage(db, owner, moving.id, { parentType: "workspace" });
      expect(c.position < appended.position).toBe(true);
    });

    it("rejects self, descendant, invalid, missing, trashed, cross-workspace and non-Phase-1 parents", async () => {
      const a = await createPage(db, owner, { title: "A" });
      const child = await createPage(db, owner, { parentId: a.id, title: "Child" });
      const grandchild = await createPage(db, owner, { parentId: child.id, title: "Grandchild" });
      const trashedParent = await createPage(db, owner, { title: "Trashed" });
      await trashPage(trashedParent.id);
      const otherWorkspaceParent = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
      });
      const blockParent = await insertRawPage({
        workspaceId,
        parentType: "block",
        parentId: newId(),
      });

      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "page", parentId: a.id }),
      );
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "page", parentId: grandchild.id }),
      );
      await expectValidation(() => movePage(db, owner, a.id, { parentType: "block" as never }));
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "data_source" as never }),
      );
      await expectValidation(() => movePage(db, owner, a.id, {} as MovePageTarget));
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "workspace", parentId: child.id }),
      );
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "page", parentId: null }),
      );
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "page", parentId: "bad-id" }),
      );
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "page", parentId: newId() }),
      );
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "page", parentId: trashedParent.id }),
      );
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "page", parentId: otherWorkspaceParent.id }),
      );
      await expectValidation(() =>
        movePage(db, owner, a.id, { parentType: "page", parentId: blockParent.id }),
      );
    });

    it("rejects invalid sibling bounds in move targets", async () => {
      const rootA = await createPage(db, owner, { title: "Root A" });
      const rootB = await createPage(db, owner, { title: "Root B" });
      const rootC = await createPage(db, owner, { title: "Root C" });
      const moving = await createPage(db, owner, { title: "Moving" });
      const nested = await createPage(db, owner, { parentId: rootA.id, title: "Nested" });
      const trashed = await createPage(db, owner, { title: "Trashed" });
      await trashPage(trashed.id);
      const otherWorkspace = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
      });

      await expectValidation(() =>
        movePage(db, owner, moving.id, { parentType: "workspace", afterId: nested.id }),
      );
      await expectValidation(() =>
        movePage(db, owner, moving.id, { parentType: "workspace", afterId: trashed.id }),
      );
      await expectValidation(() =>
        movePage(db, owner, moving.id, { parentType: "workspace", afterId: moving.id }),
      );
      await expectValidation(() =>
        movePage(db, owner, moving.id, {
          parentType: "workspace",
          afterId: rootB.id,
          beforeId: rootB.id,
        }),
      );
      await expectValidation(() =>
        movePage(db, owner, moving.id, {
          parentType: "workspace",
          afterId: rootC.id,
          beforeId: rootA.id,
        }),
      );
      await expectValidation(() =>
        movePage(db, owner, moving.id, { parentType: "workspace", afterId: "not-a-uuid" }),
      );
      await expectValidation(() =>
        movePage(db, owner, moving.id, { parentType: "workspace", afterId: otherWorkspace.id }),
      );
    });

    it("returns not found for missing, invalid and cross-workspace pages", async () => {
      const page = await createPage(db, owner, { title: "Mine" });
      await expectNotFound(() => movePage(db, owner, newId(), { parentType: "workspace" }));
      await expectNotFound(() => movePage(db, owner, "bad-id", { parentType: "workspace" }));
      await expectNotFound(() => movePage(db, otherOwner, page.id, { parentType: "workspace" }));
    });

    it("fails typed validation on equal-position bounds while append still works", async () => {
      const lowId = "00000000-0000-4000-8000-000000000011";
      const highId = "00000000-0000-4000-8000-000000000012";
      await insertRawPage({ id: lowId, position: "M", parentType: "workspace" });
      await insertRawPage({ id: highId, position: "M", parentType: "workspace" });
      const moving = await createPage(db, owner, { title: "Moving" });

      await expectValidation(() =>
        movePage(db, owner, moving.id, { parentType: "workspace", afterId: lowId }),
      );
      const appended = await movePage(db, owner, moving.id, { parentType: "workspace" });
      expect(appended.position > "M").toBe(true);
    });
  });

  describe("trashPage", () => {
    it("trashes the page and active descendants with one batch timestamp while preserving content", async () => {
      const root = await createPage(db, owner, { title: "Root" });
      const child = await createPage(db, owner, { parentId: root.id, title: "Child" });
      const grandchild = await createPage(db, owner, {
        parentId: child.id,
        title: "Grandchild",
      });
      const preTrashedDescendant = await createPage(db, owner, {
        parentId: root.id,
        title: "Pre-trashed",
      });
      await updatePage(db, owner, root.id, { icon: "icon", properties: { keep: true } });
      const beforeRoot = await readPage(db, owner, root.id);
      const beforeDocs = await db.select().from(documents);
      const beforeBlocks = await db.select().from(blocks);

      await delay();
      const earlier = await trashPageService(db, owner, preTrashedDescendant.id);
      const earlierTime = earlier.trashedAt!.getTime();
      await delay();
      const trashed = await trashPageService(db, member, root.id);
      expect(trashed.id).toBe(root.id);
      expect(trashed.inTrash).toBe(true);
      expect(trashed.trashedAt).toBeInstanceOf(Date);
      const batchTime = trashed.trashedAt!.getTime();
      expect(batchTime).toBeGreaterThan(earlierTime);
      expect(trashed.lastEditedBy).toBe(memberUser.id);
      expect(trashed.lastEditedAt.getTime()).toBe(batchTime);
      expect(trashed.title).toEqual(beforeRoot.title);
      expect(trashed.icon).toBe("icon");
      expect(trashed.properties).toEqual({ keep: true });

      for (const id of [root.id, child.id, grandchild.id]) {
        const row = await pageRow(id);
        expect(row.inTrash).toBe(true);
        expect(row.trashedAt?.getTime()).toBe(batchTime);
        expect(row.lastEditedBy).toBe(memberUser.id);
        expect(row.lastEditedAt.getTime()).toBe(batchTime);
      }
      const preRow = await pageRow(preTrashedDescendant.id);
      expect(preRow.inTrash).toBe(true);
      expect(preRow.trashedAt?.getTime()).toBe(earlierTime);
      expect(await db.select().from(documents)).toEqual(beforeDocs);
      expect(await db.select().from(blocks)).toEqual(beforeBlocks);
    });

    it("rejects invalid, missing, cross-workspace and already-trashed pages", async () => {
      const page = await createPage(db, owner, { title: "Page" });
      const otherPage = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
      });

      await expectForbidden(() => trashPageService(db, null, page.id));
      await expectForbidden(() => trashPageService(db, null, "not-a-uuid"));
      await expectNotFound(() => trashPageService(db, owner, newId()));
      await expectNotFound(() => trashPageService(db, owner, "not-a-uuid"));
      await expectNotFound(() => trashPageService(db, owner, 123 as unknown as string));
      await expectNotFound(() => trashPageService(db, otherOwner, page.id));
      expect((await pageRow(page.id)).inTrash).toBe(false);

      const trashed = await trashPageService(db, member, page.id);
      expect(trashed.inTrash).toBe(true);
      await expectForbidden(() => trashPageService(db, member, page.id));
      const ownerError = await captureError(() => trashPageService(db, owner, page.id));
      expect(ownerError).toBeInstanceOf(PageValidationError);
      expect((ownerError as Error).message).toBe("Page is already in trash.");
      expect((await pageRow(page.id)).inTrash).toBe(true);
      expect((await pageRow(otherPage.id)).inTrash).toBe(false);
    });

    it("walks cyclic and orphaned rows safely and ignores cross-workspace children", async () => {
      const root = await insertRawPage({ parentType: "page", parentId: newId() });
      const childA = await insertRawPage({ parentType: "page", parentId: root.id });
      const cycleB = await insertRawPage({ parentType: "page", parentId: root.id });
      await db.update(pages).set({ parentId: cycleB.id }).where(eq(pages.id, root.id));
      const orphan = await insertRawPage({ parentType: "page", parentId: newId() });
      const foreignChild = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "page",
        parentId: root.id,
      });
      const selfCycle = await insertRawPage({ parentType: "page", parentId: newId() });
      await db.update(pages).set({ parentId: selfCycle.id }).where(eq(pages.id, selfCycle.id));

      const trashed = await trashPageService(db, owner, root.id);
      expect(trashed.inTrash).toBe(true);
      const batchTime = trashed.trashedAt!.getTime();
      for (const id of [root.id, childA.id, cycleB.id]) {
        const row = await pageRow(id);
        expect(row.inTrash).toBe(true);
        expect(row.trashedAt?.getTime()).toBe(batchTime);
      }
      expect((await pageRow(orphan.id)).inTrash).toBe(false);
      expect((await pageRow(foreignChild.id)).inTrash).toBe(false);
      expect((await pageRow(selfCycle.id)).inTrash).toBe(false);
    });
  });

  describe("restorePage", () => {
    it("restores the page, same-batch descendants and trashed ancestors without other children", async () => {
      const parent = await createPage(db, owner, { title: "Parent" });
      const child = await createPage(db, owner, { parentId: parent.id, title: "Child" });
      const grandchild = await createPage(db, owner, {
        parentId: child.id,
        title: "Grandchild",
      });
      const separateDescendant = await createPage(db, owner, {
        parentId: child.id,
        title: "Separate descendant",
      });
      const sibling = await createPage(db, owner, { parentId: parent.id, title: "Sibling" });
      const beforeDocs = await db.select().from(documents);
      const beforeBlocks = await db.select().from(blocks);

      await trashPageService(db, owner, separateDescendant.id);
      await delay();
      await trashPageService(db, owner, child.id);
      await delay();
      await trashPageService(db, owner, parent.id);

      const separateBefore = await pageRow(separateDescendant.id);
      const siblingBefore = await pageRow(sibling.id);
      await delay();
      const restored = await restorePage(db, member, child.id);
      expect(restored.id).toBe(child.id);
      expect(restored.inTrash).toBe(false);
      expect(restored.trashedAt).toBeNull();
      expect(restored.lastEditedBy).toBe(memberUser.id);
      expect(restored.lastEditedAt.getTime()).toBeGreaterThan(separateBefore.trashedAt!.getTime());

      for (const id of [child.id, grandchild.id, parent.id]) {
        const row = await pageRow(id);
        expect(row.inTrash).toBe(false);
        expect(row.trashedAt).toBeNull();
        expect(row.lastEditedBy).toBe(memberUser.id);
      }
      const separateAfter = await pageRow(separateDescendant.id);
      expect(separateAfter.inTrash).toBe(true);
      expect(separateAfter.trashedAt?.getTime()).toBe(separateBefore.trashedAt!.getTime());
      const siblingAfter = await pageRow(sibling.id);
      expect(siblingAfter.inTrash).toBe(true);
      expect(siblingAfter.trashedAt?.getTime()).toBe(siblingBefore.trashedAt!.getTime());
      expect(await db.select().from(documents)).toEqual(beforeDocs);
      expect(await db.select().from(blocks)).toEqual(beforeBlocks);
    });

    it("restores a null-trashedAt target only and handles missing, cyclic and foreign parents", async () => {
      const nullRoot = await insertRawPage({ inTrash: true, trashedAt: null });
      const nullChild = await insertRawPage({
        parentType: "page",
        parentId: nullRoot.id,
        inTrash: true,
        trashedAt: null,
      });
      const restoredNull = await restorePage(db, owner, nullRoot.id);
      expect(restoredNull.inTrash).toBe(false);
      expect(restoredNull.trashedAt).toBeNull();
      expect((await pageRow(nullChild.id)).inTrash).toBe(true);

      const missingParentChild = await insertRawPage({
        parentType: "page",
        parentId: newId(),
        inTrash: true,
        trashedAt: new Date(),
      });
      const restoredOrphan = await restorePage(db, owner, missingParentChild.id);
      expect(restoredOrphan.inTrash).toBe(false);

      const cycleA = await insertRawPage({
        parentType: "page",
        parentId: newId(),
        inTrash: true,
        trashedAt: new Date(),
      });
      const cycleB = await insertRawPage({
        parentType: "page",
        parentId: cycleA.id,
        inTrash: true,
        trashedAt: new Date(),
      });
      await db.update(pages).set({ parentId: cycleB.id }).where(eq(pages.id, cycleA.id));
      const restoredCycle = await restorePage(db, owner, cycleA.id);
      expect(restoredCycle.inTrash).toBe(false);
      expect((await pageRow(cycleB.id)).inTrash).toBe(false);

      const foreignParent = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
        inTrash: true,
        trashedAt: new Date(),
      });
      const foreignParentChild = await insertRawPage({
        parentType: "page",
        parentId: foreignParent.id,
        inTrash: true,
        trashedAt: new Date(),
      });
      const restoredForeign = await restorePage(db, owner, foreignParentChild.id);
      expect(restoredForeign.inTrash).toBe(false);
      expect((await pageRow(foreignParent.id)).inTrash).toBe(true);
    });

    it("enforces permissions and not-found errors for restore", async () => {
      const active = await createPage(db, owner, { title: "Active" });
      const otherPage = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
        inTrash: true,
        trashedAt: new Date(),
      });

      await expectForbidden(() => restorePage(db, null, active.id));
      await expectForbidden(() => restorePage(db, null, "not-a-uuid"));
      await expectNotFound(() => restorePage(db, owner, newId()));
      await expectNotFound(() => restorePage(db, owner, "not-a-uuid"));
      await expectNotFound(() => restorePage(db, owner, 123 as unknown as string));
      await expectNotFound(() => restorePage(db, otherOwner, active.id));
      await expectForbidden(() => restorePage(db, member, active.id));
      const ownerError = await captureError(() => restorePage(db, owner, active.id));
      expect(ownerError).toBeInstanceOf(PageValidationError);
      expect((ownerError as Error).message).toBe("Page is not in trash.");
      expect((await pageRow(active.id)).inTrash).toBe(false);

      await trashPageService(db, owner, active.id);
      const restored = await restorePage(db, member, active.id);
      expect(restored.inTrash).toBe(false);
      expect(restored.lastEditedBy).toBe(memberUser.id);
      expect((await pageRow(otherPage.id)).inTrash).toBe(true);
    });
  });

  describe("deletePagePermanently", () => {
    it("deletes a trashed page with descendants, files and blobs deterministically", async () => {
      const root = await createPage(db, owner, { title: "Root" });
      const childA = await createPage(db, owner, { parentId: root.id, title: "Child A" });
      const childB = await createPage(db, owner, { parentId: root.id, title: "Child B" });
      const grandchild = await createPage(db, owner, {
        parentId: childA.id,
        title: "Grandchild",
      });
      const rootFile = await insertFileRow(root.id);
      const childFile = await insertFileRow(grandchild.id);
      const secondChildFile = await insertFileRow(childB.id);
      const workspaceFile = await insertFileRow(null);
      await trashPageService(db, owner, root.id);
      await db
        .update(pages)
        .set({ inTrash: false, trashedAt: null })
        .where(eq(pages.id, childB.id));

      const { storage, deletedKeys } = fakeStorage();
      const result = await deletePagePermanently(db, storage, owner, root.id);
      expect(result.page.id).toBe(root.id);
      expect(result.page.inTrash).toBe(true);
      expect(result.deletedPageIds).toEqual([root.id, childA.id, childB.id, grandchild.id]);
      const expectedFileIds = [rootFile.id, childFile.id, secondChildFile.id].sort();
      expect(result.deletedFileIds).toEqual(expectedFileIds);
      expect(deletedKeys.sort()).toEqual(
        [rootFile.storageKey, childFile.storageKey, secondChildFile.storageKey].sort(),
      );

      for (const id of [root.id, childA.id, childB.id, grandchild.id]) {
        expect(await db.select().from(pages).where(eq(pages.id, id))).toEqual([]);
      }
      expect(await db.select().from(documents).where(eq(documents.pageId, root.id))).toEqual([]);
      expect(await db.select().from(blocks).where(eq(blocks.pageId, grandchild.id))).toEqual([]);
      expect(await db.select().from(files).where(eq(files.id, rootFile.id))).toEqual([]);
      expect(await db.select().from(files).where(eq(files.id, childFile.id))).toEqual([]);
      expect(await db.select().from(files).where(eq(files.id, secondChildFile.id))).toEqual([]);
      expect(await db.select().from(files).where(eq(files.id, workspaceFile.id))).toHaveLength(1);
      expect(deletedKeys).not.toContain(workspaceFile.storageKey);
    });

    it("ignores storage failures and skips blob deletion when storage is undefined", async () => {
      const first = await createPage(db, owner, { title: "First" });
      const firstFile = await insertFileRow(first.id);
      await trashPageService(db, owner, first.id);
      const { storage, deletedKeys } = fakeStorage({
        failingKeys: new Set([firstFile.storageKey]),
      });
      const result = await deletePagePermanently(db, storage, owner, first.id);
      expect(result.deletedFileIds).toEqual([firstFile.id]);
      expect(deletedKeys).toEqual([]);
      expect(await db.select().from(pages).where(eq(pages.id, first.id))).toEqual([]);

      const second = await createPage(db, owner, { title: "Second" });
      const secondFile = await insertFileRow(second.id);
      await trashPageService(db, owner, second.id);
      const resultWithoutStorage = await deletePagePermanently(db, undefined, owner, second.id);
      expect(resultWithoutStorage.deletedFileIds).toEqual([secondFile.id]);
      expect(await db.select().from(files).where(eq(files.id, secondFile.id))).toEqual([]);
    });

    it("rejects active pages, non-owners, anonymous and missing or cross-workspace targets", async () => {
      const active = await createPage(db, owner, { title: "Active" });
      const trashed = await createPage(db, owner, { title: "Trashed" });
      const trashedChild = await createPage(db, owner, {
        parentId: trashed.id,
        title: "Child",
      });
      const otherTrashed = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
        inTrash: true,
        trashedAt: new Date(),
      });
      await trashPageService(db, owner, trashed.id);
      const { storage, deletedKeys } = fakeStorage();

      await expectForbidden(() => deletePagePermanently(db, storage, null, active.id));
      await expectForbidden(() => deletePagePermanently(db, storage, null, "not-a-uuid"));
      await expectForbidden(() => deletePagePermanently(db, storage, member, trashed.id));
      await expectForbidden(() => deletePagePermanently(db, storage, member, active.id));
      const activeError = await captureError(() =>
        deletePagePermanently(db, storage, owner, active.id),
      );
      expect(activeError).toBeInstanceOf(PageValidationError);
      expect((activeError as Error).message).toBe("Only trashed pages can be permanently deleted.");
      await expectNotFound(() => deletePagePermanently(db, storage, owner, newId()));
      await expectNotFound(() => deletePagePermanently(db, storage, owner, "not-a-uuid"));
      await expectNotFound(() =>
        deletePagePermanently(db, storage, owner, 123 as unknown as string),
      );
      await expectNotFound(() => deletePagePermanently(db, storage, otherOwner, trashed.id));

      expect((await pageRow(active.id)).id).toBe(active.id);
      expect((await pageRow(trashed.id)).id).toBe(trashed.id);
      expect((await pageRow(trashedChild.id)).id).toBe(trashedChild.id);
      expect((await pageRow(otherTrashed.id)).inTrash).toBe(true);
      expect(deletedKeys).toEqual([]);
    });
  });

  describe("listTrash", () => {
    it("lists only readable trashed workspace and page rows in deterministic order", async () => {
      const older = new Date("2026-01-01T00:00:00.000Z");
      const newer = new Date("2026-02-01T00:00:00.000Z");
      const active = await insertRawPage();
      const trashedRoot = await insertRawPage({
        inTrash: true,
        trashedAt: older,
        position: "M",
      });
      const trashedNewer = await insertRawPage({
        inTrash: true,
        trashedAt: newer,
        position: "M",
      });
      const trashedNoTime = await insertRawPage({
        parentType: "page",
        parentId: trashedRoot.id,
        inTrash: true,
        trashedAt: null,
      });
      const tieA = "00000000-0000-4000-8000-000000000021";
      const tieB = "00000000-0000-4000-8000-000000000022";
      await insertRawPage({ id: tieB, inTrash: true, trashedAt: older, position: "B" });
      await insertRawPage({ id: tieA, inTrash: true, trashedAt: older, position: "A" });
      await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
        inTrash: true,
        trashedAt: newer,
      });
      await insertRawPage({
        parentType: "block",
        parentId: newId(),
        inTrash: true,
        trashedAt: newer,
      });

      const ownerList = await listTrash(db, owner);
      const memberList = await listTrash(db, member);
      expect(memberList).toEqual(ownerList);
      expect(ownerList.map((page) => page.id)).toEqual([
        trashedNewer.id,
        tieA,
        tieB,
        trashedRoot.id,
        trashedNoTime.id,
      ]);
      expect(ownerList.map((page) => page.inTrash)).toEqual([true, true, true, true, true]);
      expect(ownerList[0]!.trashedAt?.getTime()).toBe(newer.getTime());
      expect(ownerList[4]!.trashedAt).toBeNull();
      expect(ownerList.map((page) => page.id)).not.toContain(active.id);
      await expectForbidden(() => listTrash(db, null));
    });
  });

  describe("favorites", () => {
    async function favoriteRows(): Promise<Array<typeof pageFavorites.$inferSelect>> {
      return db.select().from(pageFavorites);
    }

    it("inserts, repeats and deletes favorites idempotently per user", async () => {
      const page = await createPage(db, owner, { title: "Fav" });

      expect(await setFavorite(db, owner, page.id, true)).toEqual({
        pageId: page.id,
        favorite: true,
      });
      expect(await setFavorite(db, owner, page.id, true)).toEqual({
        pageId: page.id,
        favorite: true,
      });
      expect(await favoriteRows()).toHaveLength(1);

      expect(await setFavorite(db, member, page.id, true)).toEqual({
        pageId: page.id,
        favorite: true,
      });
      const rows = await favoriteRows();
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.userId).sort()).toEqual([ownerUser.id, memberUser.id].sort());

      expect(await setFavorite(db, owner, page.id, false)).toEqual({
        pageId: page.id,
        favorite: false,
      });
      expect(await setFavorite(db, owner, page.id, false)).toEqual({
        pageId: page.id,
        favorite: false,
      });
      expect((await favoriteRows()).map((row) => row.userId)).toEqual([memberUser.id]);
    });

    it("does not mutate page metadata when toggling favorites", async () => {
      const page = await createPage(db, owner, { title: "Stable" });
      const before = await pageRow(page.id);
      await delay();
      await setFavorite(db, owner, page.id, true);
      await setFavorite(db, owner, page.id, false);
      const after = await pageRow(page.id);
      expect(after.lastEditedAt.getTime()).toBe(before.lastEditedAt.getTime());
      expect(after.lastEditedBy).toBe(before.lastEditedBy);
      expect(titlePlainText(after.title)).toBe("Stable");
    });

    it("handles concurrent or repeated favorite inserts without throwing", async () => {
      const page = await createPage(db, owner, { title: "Concurrent" });
      await Promise.all([
        setFavorite(db, owner, page.id, true),
        setFavorite(db, owner, page.id, true),
      ]);
      expect(await favoriteRows()).toHaveLength(1);
    });

    it("lists the actor's active readable favorites newest first with id tie-break", async () => {
      const older = new Date("2026-12-20T00:00:00.000Z");
      const newer = new Date("2026-12-21T00:00:00.000Z");
      const first = await createPage(db, owner, { title: "First" });
      const second = await createPage(db, owner, { title: "Second" });
      const trashed = await createPage(db, owner, { title: "Gone" });
      const memberPage = await createPage(db, member, { title: "Member" });
      await trashPage(trashed.id);
      await db.insert(pageFavorites).values([
        { userId: ownerUser.id, pageId: first.id, createdAt: older },
        { userId: ownerUser.id, pageId: second.id, createdAt: newer },
        { userId: ownerUser.id, pageId: trashed.id, createdAt: newer },
        { userId: memberUser.id, pageId: memberPage.id, createdAt: newer },
      ]);
      // Cross-workspace favorite row for the same user must not leak.
      const foreign = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
      });
      await db
        .insert(pageFavorites)
        .values({ userId: ownerUser.id, pageId: foreign.id, createdAt: newer });

      const list = await listFavorites(db, owner);
      expect(list.map((page) => page.id)).toEqual([second.id, first.id]);
      expect(list[0]).toEqual(await readPage(db, owner, second.id));
      expect(Object.keys(list[0]!).sort()).toEqual(
        [
          "id",
          "workspaceId",
          "parentType",
          "parentId",
          "position",
          "title",
          "icon",
          "cover",
          "properties",
          "inTrash",
          "trashedAt",
          "createdBy",
          "lastEditedBy",
          "createdAt",
          "lastEditedAt",
        ].sort(),
      );

      // Deterministic id tie-break for equal createdAt values.
      const tieA = "00000000-0000-4000-8000-000000000031";
      const tieB = "00000000-0000-4000-8000-000000000032";
      const tiePageA = await insertRawPage({ id: tieA });
      const tiePageB = await insertRawPage({ id: tieB });
      await db.insert(pageFavorites).values([
        { userId: ownerUser.id, pageId: tiePageB.id, createdAt: older },
        { userId: ownerUser.id, pageId: tiePageA.id, createdAt: older },
      ]);
      const tied = await listFavorites(db, owner);
      const tiedIds = tied.map((page) => page.id);
      expect(tiedIds.indexOf(tieA)).toBeLessThan(tiedIds.indexOf(tieB));
      expect(tied.map((page) => page.id)).toContain(second.id);
    });

    it("hides trashed favorites and shows them again after restore", async () => {
      const page = await createPage(db, owner, { title: "Restore me" });
      await setFavorite(db, owner, page.id, true);
      expect((await listFavorites(db, owner)).map((item) => item.id)).toContain(page.id);

      await trashPageService(db, owner, page.id);
      expect(await listFavorites(db, owner)).toEqual([]);

      await restorePage(db, owner, page.id);
      expect((await listFavorites(db, owner)).map((item) => item.id)).toEqual([page.id]);
    });

    it("enforces can() permissions and validation for setFavorite and listFavorites", async () => {
      const active = await createPage(db, owner, { title: "Active" });
      const memberPage = await createPage(db, member, { title: "Member active" });

      await expectForbidden(() => setFavorite(db, null, active.id, true));
      await expectForbidden(() => setFavorite(db, null, "not-a-uuid", true));
      await expectForbidden(() => listFavorites(db, null));

      expect(await setFavorite(db, member, memberPage.id, true)).toEqual({
        pageId: memberPage.id,
        favorite: true,
      });
      expect(await setFavorite(db, member, memberPage.id, false)).toEqual({
        pageId: memberPage.id,
        favorite: false,
      });
      await setFavorite(db, member, active.id, true);
      expect((await listFavorites(db, member)).map((page) => page.id)).toEqual([active.id]);

      // Member cannot favorite or unfavorite a trashed page.
      const trashed = await createPage(db, owner, { title: "Trashed" });
      await setFavorite(db, owner, trashed.id, true);
      await trashPageService(db, owner, trashed.id);
      await expectForbidden(() => setFavorite(db, member, trashed.id, true));
      await expectForbidden(() => setFavorite(db, member, trashed.id, false));
      expect(
        (await db.select().from(pageFavorites).where(eq(pageFavorites.pageId, trashed.id))).map(
          (row) => row.userId,
        ),
      ).toEqual([ownerUser.id]);

      // Owner follows can() and may favorite a trashed page, but list hides it.
      expect(await setFavorite(db, owner, trashed.id, true)).toEqual({
        pageId: trashed.id,
        favorite: true,
      });
      expect((await listFavorites(db, owner)).map((page) => page.id)).not.toContain(trashed.id);

      await expectNotFound(() => setFavorite(db, owner, newId(), true));
      await expectNotFound(() => setFavorite(db, owner, "not-a-uuid", true));
      await expectNotFound(() => setFavorite(db, owner, null as unknown as string, true));

      const foreign = await insertRawPage({
        workspaceId: otherWorkspaceId,
        parentType: "workspace",
      });
      const beforeRows = (await favoriteRows()).length;
      await expectNotFound(() => setFavorite(db, owner, foreign.id, true));
      expect((await favoriteRows()).length).toBe(beforeRows);

      await expectValidation(() => setFavorite(db, owner, active.id, "yes" as unknown as boolean));
    });
  });

  describe("permissions", () => {
    it("forbids anonymous access to every operation before validation or database access", async () => {
      const page = await createPage(db, owner, { title: "Existing" });
      const beforeCount = (await pageRows()).length;

      await expectForbidden(() => createPage(db, null));
      await expectForbidden(() =>
        createPage(db, null, { parentType: "page", parentId: "bad" } as CreatePageInput),
      );
      await expectForbidden(() => getPageTree(db, null));
      await expectForbidden(() => readPage(db, null, page.id));
      await expectForbidden(() => readPage(db, null, "not-a-uuid"));
      await expectForbidden(() => updatePage(db, null, page.id, { title: "x" }));
      await expectForbidden(() => updatePage(db, null, "not-a-uuid", {} as PageUpdateInput));
      await expectForbidden(() => movePage(db, null, page.id, { parentType: "workspace" }));
      await expectForbidden(() => movePage(db, null, "not-a-uuid", {} as MovePageTarget));

      expect((await pageRows()).length).toBe(beforeCount);
    });

    it("allows members to create, read, update and move active pages", async () => {
      const created = await createPage(db, member, { title: "Member page" });
      expect(created.createdBy).toBe(memberUser.id);
      expect((await readPage(db, member, created.id)).id).toBe(created.id);

      await delay();
      const updated = await updatePage(db, member, created.id, { title: "Updated" });
      expect(updated.lastEditedBy).toBe(memberUser.id);
      const moved = await movePage(db, member, created.id, { parentType: "workspace" });
      expect(moved.lastEditedBy).toBe(memberUser.id);
      expect(await getPageTree(db, member)).toHaveLength(1);
    });

    it("denies member updates and moves of trashed pages but allows reading them", async () => {
      const page = await createPage(db, owner, { title: "Trashed" });
      await trashPage(page.id);

      const read = await readPage(db, member, page.id);
      expect(read.inTrash).toBe(true);

      await expectForbidden(() => updatePage(db, member, page.id, { title: "Nope" }));
      await expectForbidden(() => movePage(db, member, page.id, { parentType: "workspace" }));
      const current = await readPage(db, owner, page.id);
      expect(titlePlainText(current.title)).toBe("Trashed");
    });

    it("allows owners to update and move trashed pages per can()", async () => {
      const page = await createPage(db, owner, { title: "Trashed owner" });
      const trashedAt = await trashPage(page.id);

      await delay();
      const updated = await updatePage(db, owner, page.id, { title: "Owner edited" });
      expect(titlePlainText(updated.title)).toBe("Owner edited");
      expect(updated.inTrash).toBe(true);
      expect(updated.trashedAt?.getTime()).toBe(trashedAt.getTime());
      expect(updated.lastEditedBy).toBe(ownerUser.id);

      const moved = await movePage(db, owner, page.id, { parentType: "workspace" });
      expect(moved.inTrash).toBe(true);
      expect(moved.trashedAt?.getTime()).toBe(trashedAt.getTime());
      expect(moved.parentType).toBe("workspace");
    });

    it("returns not found across workspaces without leaking existence", async () => {
      const page = await createPage(db, owner, { title: "Private" });
      await expectNotFound(() => readPage(db, otherOwner, page.id));
      await expectNotFound(() => updatePage(db, otherOwner, page.id, { title: "Nope" }));
      await expectNotFound(() => movePage(db, otherOwner, page.id, { parentType: "workspace" }));
      expect(await getPageTree(db, otherOwner)).toEqual([]);

      await expectValidation(() =>
        createPage(db, otherOwner, { parentType: "page", parentId: page.id }),
      );
    });
  });

  describe("title helpers", () => {
    it("converts plain text into rich titles and validates length and characters", () => {
      expect(titleFromPlainText("")).toEqual([]);
      expect(titleFromPlainText("Hello")).toEqual([
        { type: "text", text: { content: "Hello", link: null } },
      ]);
      expect(titleFromPlainText("한국어 日本語 😀")).toEqual([
        { type: "text", text: { content: "한국어 日本語 😀", link: null } },
      ]);
      expect(titleFromPlainText("a".repeat(2000))).toHaveLength(1);

      expect(() => titleFromPlainText("a".repeat(2001))).toThrow(PageValidationError);
      expect(() => titleFromPlainText("bad\u0000title")).toThrow(PageValidationError);
      expect(() => titleFromPlainText("bad\ud800title")).toThrow(PageValidationError);
      expect(() => titleFromPlainText("bad\udc00title")).toThrow(PageValidationError);
      expect(() => titleFromPlainText(123 as unknown as string)).toThrow(PageValidationError);
      try {
        titleFromPlainText("bad\u0000title");
      } catch (error) {
        expect(error).toBeInstanceOf(PageValidationError);
        expect((error as PageError).code).toBe("page_validation_error");
      }
    });

    it("extracts plain text defensively and never throws", () => {
      expect(titlePlainText([])).toBe("");
      expect(titlePlainText(null)).toBe("");
      expect(titlePlainText(undefined)).toBe("");
      expect(titlePlainText("not-an-array")).toBe("");
      expect(titlePlainText({ type: "text" })).toBe("");
      expect(
        titlePlainText([
          { type: "text", text: { content: "A", link: null } },
          { type: "text", text: { content: "B", link: null } },
        ]),
      ).toBe("AB");
      expect(
        titlePlainText([
          { type: "text", text: { content: "ok", link: null } },
          null,
          { type: "other", text: { content: "ignored" } },
          { type: "text", text: { content: 5 } },
          { type: "text", text: null },
          "string",
        ]),
      ).toBe("ok");
    });
  });

  describe("error classes", () => {
    it("expose safe typed codes and messages", async () => {
      const notFound = new PageNotFoundError();
      const forbidden = new PageForbiddenError();
      const validation = new PageValidationError();
      expect(notFound).toBeInstanceOf(PageError);
      expect(notFound.code).toBe("page_not_found");
      expect(notFound.message).toBe("Page not found.");
      expect(notFound.name).toBe("PageNotFoundError");
      expect(forbidden.code).toBe("page_forbidden");
      expect(forbidden.name).toBe("PageForbiddenError");
      expect(validation.code).toBe("page_validation_error");
      expect(validation.name).toBe("PageValidationError");
      expect(forbidden.message.toLowerCase()).toContain("permission");
      expect(validation.message.toLowerCase()).not.toContain("sql");

      const page = await createPage(db, owner, { title: "Check" });
      expect(page.id).toMatch(UUID_PATTERN);
    });
  });
});
