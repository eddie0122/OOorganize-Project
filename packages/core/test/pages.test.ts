// biome-ignore-all lint/style/noNonNullAssertion: tests assert rows exist before indexing
import {
  type AuthUser,
  type CreatePageInput,
  createMemberAccount,
  createPage,
  fractionalIndexBetween,
  getPageTree,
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
  setupOwner,
  titleFromPlainText,
  titlePlainText,
  updatePage,
} from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import { blocks, documents, pages, workspaces } from "@ooorganize/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
