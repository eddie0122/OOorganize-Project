// biome-ignore-all lint/style/noNonNullAssertion: tests assert rows exist before indexing
import {
  type AuthUser,
  createMemberAccount,
  createPage,
  DEFAULT_SEARCH_LIMIT,
  escapeLikePattern,
  MAX_SEARCH_LIMIT,
  MAX_SEARCH_QUERY_LENGTH,
  type PageError,
  PageForbiddenError,
  PageValidationError,
  readPage,
  SEARCH_SNIPPET_MAX_LENGTH,
  type SearchResult,
  searchWorkspace,
  setupOwner,
} from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import { blocks, documents, pages, workspaces } from "@ooorganize/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../db/test/helpers.js";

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
}

async function expectForbidden(factory: () => Promise<unknown>): Promise<void> {
  const error = await captureError(factory);
  expect(error).toBeInstanceOf(PageForbiddenError);
  expect((error as PageError).code).toBe("page_forbidden");
}

function textTitle(
  content: string,
): Array<{ type: "text"; text: { content: string; link: null } }> {
  return [{ type: "text", text: { content, link: null } }];
}

function resultIds(results: readonly SearchResult[]): string[] {
  return results.map((result) => result.page.id);
}

describe("searchWorkspace", () => {
  let test: TestDatabase;
  let db: Database;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let ownerUser: { id: string; email: string };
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
          : "00000000-0000-4000-8000-0000000000ff";
    const [row] = await db
      .insert(pages)
      .values({
        id: "00000000-0000-4000-8000-000000000010",
        workspaceId,
        parentType,
        parentId,
        position: "a0",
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

  /** Test-only fixture for the derived `blocks` projection; production never writes blocks. */
  async function insertBlock(
    pageId: string,
    overrides: Partial<typeof blocks.$inferInsert> = {},
  ): Promise<typeof blocks.$inferSelect> {
    const now = new Date();
    const [row] = await db
      .insert(blocks)
      .values({
        id: "00000000-0000-4000-8000-000000000100",
        pageId,
        parentBlockId: null,
        position: 0,
        type: "paragraph",
        data: {},
        plainText: "",
        hasChildren: false,
        createdBy: ownerUser.id,
        lastEditedBy: ownerUser.id,
        createdAt: now,
        lastEditedAt: now,
        ...overrides,
      })
      .returning();
    if (row === undefined) {
      throw new Error("raw block insert failed");
    }
    return row;
  }

  it("escapes LIKE wildcards and backslashes", () => {
    expect(escapeLikePattern("50%_x\\y")).toBe("50\\%\\_x\\\\y");
    expect(escapeLikePattern("plain")).toBe("plain");
  });

  it("denies anonymous actors before query validation or DB access", async () => {
    await expectForbidden(() => searchWorkspace(db, null, 123 as unknown as string));
    await expectForbidden(() => searchWorkspace(db, null, "hello"));
  });

  it("allows owners and members to search their workspace", async () => {
    const page = await insertRawPage({ title: textTitle("Visible title") });

    const ownerResults = await searchWorkspace(db, owner, "visible");
    const memberResults = await searchWorkspace(db, member, "visible");

    expect(resultIds(ownerResults)).toEqual([page.id]);
    expect(resultIds(memberResults)).toEqual([page.id]);
  });

  it("returns an empty list for empty or whitespace queries", async () => {
    await insertRawPage({ title: textTitle("hello") });
    expect(await searchWorkspace(db, owner, "")).toEqual([]);
    expect(await searchWorkspace(db, owner, "   \t\n")).toEqual([]);
  });

  it("validates query text and options with typed errors", async () => {
    await expectValidation(() => searchWorkspace(db, owner, 42 as unknown as string));
    await expectValidation(() =>
      searchWorkspace(db, owner, "a".repeat(MAX_SEARCH_QUERY_LENGTH + 1)),
    );
    await expectValidation(() => searchWorkspace(db, owner, "bad\0query"));
    await expectValidation(() => searchWorkspace(db, owner, "lone\ud800surrogate"));

    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expectValidation(() => searchWorkspace(db, owner, "hello", { limit }));
    }
    await expectValidation(() =>
      searchWorkspace(db, owner, "hello", "bad" as unknown as { limit?: number }),
    );
    await expectValidation(() =>
      searchWorkspace(db, owner, "hello", null as unknown as { limit?: number }),
    );
    await expectValidation(() =>
      searchWorkspace(db, owner, "hello", [] as unknown as { limit?: number }),
    );
  });

  it("finds titles case-insensitively, including Korean and multi-item raw titles", async () => {
    const korean = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000011",
      title: textTitle("안녕하세요 세계"),
    });
    const multi = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000012",
      title: [
        { type: "text", text: { content: "Hello ", link: null } },
        { type: "text", text: { content: "World", link: null } },
      ],
    });
    const nonText = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000013",
      title: [
        { type: "text", text: { content: "Visible", link: null } },
        { type: "mention", text: { content: "HiddenNeedle", link: null } },
      ],
    });

    expect(resultIds(await searchWorkspace(db, owner, "세계"))).toEqual([korean.id]);
    const english = await searchWorkspace(db, owner, "WORLD");
    expect(resultIds(english)).toEqual([multi.id]);
    expect(english[0]?.match.kind).toBe("title");
    expect(english[0]?.match.snippet).toContain("World");
    expect(await searchWorkspace(db, owner, "HiddenNeedle")).toEqual([]);
    expect(resultIds(await searchWorkspace(db, owner, "visible"))).toEqual([nonText.id]);
  });

  it("finds property keys and values with kind property", async () => {
    const page = await insertRawPage({
      title: textTitle("Plain page"),
      properties: { tags: ["alpha"], owner: "beta" },
    });

    const byValue = await searchWorkspace(db, owner, "alpha");
    expect(resultIds(byValue)).toEqual([page.id]);
    expect(byValue[0]?.match.kind).toBe("property");
    expect(byValue[0]?.match.snippet).toContain("alpha");

    const byKey = await searchWorkspace(db, owner, '"owner"');
    expect(resultIds(byKey)).toEqual([page.id]);
    expect(byKey[0]?.match.kind).toBe("property");
  });

  it("finds derived block plain text with kind block and blockId", async () => {
    const page = await insertRawPage({ title: textTitle("Doc") });
    const created = await createPage(db, owner, { title: "Created doc" });
    expect(await searchWorkspace(db, owner, "paragraph")).toEqual([]);

    const block = await insertBlock(page.id, {
      id: "00000000-0000-4000-8000-000000000101",
      plainText: "A searchable derived block body",
    });
    const blocksBefore = await db.select().from(blocks).where(eq(blocks.pageId, page.id));

    const results = await searchWorkspace(db, owner, "derived BLOCK");
    expect(resultIds(results)).toEqual([page.id]);
    expect(results[0]?.match).toEqual({
      kind: "block",
      snippet: "A searchable derived block body",
      blockId: block.id,
    });
    expect(results[0]?.match.blockId).toBe(block.id);

    const blocksAfter = await db.select().from(blocks).where(eq(blocks.pageId, page.id));
    expect(blocksAfter).toEqual(blocksBefore);
    expect(resultIds(await searchWorkspace(db, owner, "Created"))).toEqual([created.id]);
  });

  it("matches literal percent, underscore and backslash characters", async () => {
    const percent = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000021",
      title: textTitle("100% done"),
    });
    await insertRawPage({
      id: "00000000-0000-4000-8000-000000000022",
      title: textTitle("100 percent"),
    });
    const underscore = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000023",
      title: textTitle("under_score"),
    });
    await insertRawPage({
      id: "00000000-0000-4000-8000-000000000024",
      title: textTitle("underXscore"),
    });
    const backslash = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000025",
      title: textTitle("back\\slash"),
    });
    await insertRawPage({
      id: "00000000-0000-4000-8000-000000000026",
      title: textTitle("backslash"),
    });

    expect(resultIds(await searchWorkspace(db, owner, "%"))).toEqual([percent.id]);
    expect(resultIds(await searchWorkspace(db, owner, "_"))).toEqual([underscore.id]);
    expect(resultIds(await searchWorkspace(db, owner, "\\"))).toEqual([backslash.id]);
  });

  it("dedupes per page preferring title over property over block", async () => {
    const allThree = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000031",
      title: textTitle("needle"),
      properties: { note: "needle" },
    });
    await insertBlock(allThree.id, {
      id: "00000000-0000-4000-8000-000000000131",
      plainText: "needle",
    });

    const propAndBlock = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000032",
      title: textTitle("Other"),
      properties: { note: "needle" },
    });
    await insertBlock(propAndBlock.id, {
      id: "00000000-0000-4000-8000-000000000132",
      plainText: "needle",
    });

    const blockOnly = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000033",
      title: textTitle("Another"),
    });
    await insertBlock(blockOnly.id, {
      id: "00000000-0000-4000-8000-000000000133",
      plainText: "needle",
    });

    const results = await searchWorkspace(db, owner, "needle");
    expect(resultIds(results).sort()).toEqual([allThree.id, propAndBlock.id, blockOnly.id].sort());
    expect(new Set(resultIds(results)).size).toBe(results.length);
    const byId = new Map(results.map((result) => [result.page.id, result.match.kind]));
    expect(byId.get(allThree.id)).toBe("title");
    expect(byId.get(propAndBlock.id)).toBe("property");
    expect(byId.get(blockOnly.id)).toBe("block");
  });

  it("returns one earliest block per page without starving other pages", async () => {
    const manyBlocks = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000041",
      title: textTitle("many"),
    });
    const earliest = await insertBlock(manyBlocks.id, {
      id: "00000000-0000-4000-8000-000000000141",
      position: 1,
      plainText: "crowd term",
    });
    await insertBlock(manyBlocks.id, {
      id: "00000000-0000-4000-8000-000000000142",
      position: 2,
      plainText: "crowd term second",
    });
    await insertBlock(manyBlocks.id, {
      id: "00000000-0000-4000-8000-000000000143",
      position: 3,
      plainText: "crowd term third",
    });

    const otherPage = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000042",
      title: textTitle("other"),
    });
    const otherBlock = await insertBlock(otherPage.id, {
      id: "00000000-0000-4000-8000-000000000144",
      position: 0,
      plainText: "crowd term other",
    });

    const results = await searchWorkspace(db, owner, "crowd");
    expect(resultIds(results).sort()).toEqual([manyBlocks.id, otherPage.id].sort());
    const many = results.find((result) => result.page.id === manyBlocks.id);
    const other = results.find((result) => result.page.id === otherPage.id);
    expect(many?.match.blockId).toBe(earliest.id);
    expect(other?.match.blockId).toBe(otherBlock.id);
  });

  it("orders by kind rank, lastEditedAt desc, then id asc", async () => {
    const olderTitle = new Date("2026-01-01T00:00:00.000Z");
    const newerTitle = new Date("2026-01-02T00:00:00.000Z");
    const propertyDate = new Date("2026-01-05T00:00:00.000Z");
    const blockDate = new Date("2026-01-06T00:00:00.000Z");

    const titleNew = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000051",
      title: textTitle("rank term"),
      lastEditedAt: newerTitle,
    });
    const titleOld = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000052",
      title: textTitle("rank term"),
      lastEditedAt: olderTitle,
    });
    const property = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000053",
      title: textTitle("prop"),
      properties: { note: "rank term" },
      lastEditedAt: propertyDate,
    });
    const blockPage = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000054",
      title: textTitle("block"),
      lastEditedAt: blockDate,
    });
    await insertBlock(blockPage.id, {
      id: "00000000-0000-4000-8000-000000000151",
      plainText: "rank term",
    });

    const results = await searchWorkspace(db, owner, "rank");
    expect(resultIds(results)).toEqual([titleNew.id, titleOld.id, property.id, blockPage.id]);

    const tieDate = new Date("2026-01-03T00:00:00.000Z");
    const first = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000061",
      title: textTitle("tie term"),
      lastEditedAt: tieDate,
    });
    const second = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000062",
      title: textTitle("tie term"),
      lastEditedAt: tieDate,
    });
    expect(first.id < second.id).toBe(true);
    expect(resultIds(await searchWorkspace(db, owner, "tie"))).toEqual([first.id, second.id]);
  });

  it("applies the default limit and clamps explicit limits to the maximum", async () => {
    for (let index = 0; index < MAX_SEARCH_LIMIT + 5; index += 1) {
      await insertRawPage({
        id: `00000000-0000-4000-8000-0000000002${index.toString().padStart(2, "0")}`,
        title: textTitle(`bulk term ${index}`),
        lastEditedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      });
    }

    expect(await searchWorkspace(db, owner, "bulk")).toHaveLength(DEFAULT_SEARCH_LIMIT);
    expect(
      await searchWorkspace(db, owner, "bulk", { limit: MAX_SEARCH_LIMIT + 100 }),
    ).toHaveLength(MAX_SEARCH_LIMIT);
    expect(await searchWorkspace(db, owner, "bulk", { limit: 5 })).toHaveLength(5);
  });

  it("excludes trashed pages and their blocks", async () => {
    const trashed = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000071",
      title: textTitle("ghost term"),
      inTrash: true,
      trashedAt: new Date(),
    });
    await insertBlock(trashed.id, {
      id: "00000000-0000-4000-8000-000000000171",
      plainText: "ghost term",
    });

    expect(await searchWorkspace(db, owner, "ghost")).toEqual([]);
  });

  it("isolates workspaces for owners, members and other-workspace actors", async () => {
    const mine = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000081",
      title: textTitle("shared term"),
    });
    const theirs = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000082",
      workspaceId: otherWorkspaceId,
      title: textTitle("shared term"),
    });

    expect(resultIds(await searchWorkspace(db, owner, "shared"))).toEqual([mine.id]);
    expect(resultIds(await searchWorkspace(db, member, "shared"))).toEqual([mine.id]);
    expect(resultIds(await searchWorkspace(db, otherOwner, "shared"))).toEqual([theirs.id]);
  });

  it("returns pages identical to readPage summaries", async () => {
    const page = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000091",
      title: [
        { type: "text", text: { content: "Equality ", link: null } },
        { type: "text", text: { content: "check", link: null } },
        { type: "mention", text: { content: "ignored", link: null } },
        { type: "text", text: { content: 42 } },
      ],
      properties: { tags: ["x"], nested: { count: 2, ok: true, none: null } },
      icon: { emoji: "📄" },
      cover: null,
    });

    const results = await searchWorkspace(db, owner, "equality");
    expect(results).toHaveLength(1);
    const expected = await readPage(db, owner, page.id);
    expect(results[0]?.page).toEqual(expected);
  });

  it("bounds snippets, centers matches, keeps surrogate pairs and strips unsafe text", async () => {
    const longText = `${"x".repeat(300)} target ${"y".repeat(300)}`;
    const longPage = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000111",
      title: textTitle("long"),
    });
    await insertBlock(longPage.id, {
      id: "00000000-0000-4000-8000-000000000181",
      plainText: longText,
    });

    const [longResult] = await searchWorkspace(db, owner, "target");
    expect(longResult?.match.snippet.length).toBeLessThanOrEqual(SEARCH_SNIPPET_MAX_LENGTH);
    expect(longResult?.match.snippet).toContain("target");
    expect(longResult?.match.snippet.startsWith("…")).toBe(true);
    expect(longResult?.match.snippet.endsWith("…")).toBe(true);
    expect(longResult?.match.snippet).not.toContain("<mark>");

    for (let prefix = 0; prefix < 8; prefix += 1) {
      const suffix = prefix.toString().padStart(2, "0");
      const emojiPage = await insertRawPage({
        id: `00000000-0000-4000-8000-0000000002${suffix}`,
        title: textTitle(`emoji ${prefix}`),
      });
      await insertBlock(emojiPage.id, {
        id: `00000000-0000-4000-8000-0000000003${suffix}`,
        plainText: `${"a".repeat(prefix)}${"😀".repeat(70)} needle ${"z".repeat(50)}`,
      });
    }
    const emojiResults = await searchWorkspace(db, owner, "needle");
    expect(emojiResults.length).toBeGreaterThanOrEqual(8);
    for (const result of emojiResults) {
      expect(result.match.snippet.length).toBeLessThanOrEqual(SEARCH_SNIPPET_MAX_LENGTH);
      expect(result.match.snippet.isWellFormed()).toBe(true);
      expect(result.match.snippet).not.toContain("<mark>");
    }

    const unsafePage = await insertRawPage({
      id: "00000000-0000-4000-8000-000000000113",
      title: textTitle("unsafe"),
    });
    await insertBlock(unsafePage.id, {
      id: "00000000-0000-4000-8000-000000000199",
      plainText: "bell\u0007needle\u0001text",
    });
    const unsafeResults = await searchWorkspace(db, owner, "needle");
    const unsafeSnippet = unsafeResults.find((result) => result.page.id === unsafePage.id)?.match
      .snippet;
    expect(unsafeSnippet).toContain("needle");
    for (let index = 0; index < (unsafeSnippet ?? "").length; index += 1) {
      const code = (unsafeSnippet ?? "").charCodeAt(index);
      const allowedWhitespace = code === 0x09 || code === 0x0a || code === 0x0d;
      if (!allowedWhitespace) {
        expect(code <= 0x1f || (code >= 0x7f && code <= 0x9f)).toBe(false);
      }
    }
  });

  it("can be called repeatedly without mutating pages, documents or blocks", async () => {
    const page = await createPage(db, owner, { title: "Stable page" });
    const before = {
      pages: await db.select().from(pages).where(eq(pages.id, page.id)),
      documents: await db.select().from(documents).where(eq(documents.pageId, page.id)),
      blocks: await db.select().from(blocks).where(eq(blocks.pageId, page.id)),
    };
    await delay(1);
    const first = await searchWorkspace(db, owner, "stable");
    const second = await searchWorkspace(db, owner, "stable");
    expect(first).toEqual(second);
    expect(await db.select().from(pages).where(eq(pages.id, page.id))).toEqual(before.pages);
    expect(await db.select().from(documents).where(eq(documents.pageId, page.id))).toEqual(
      before.documents,
    );
    expect(await db.select().from(blocks).where(eq(blocks.pageId, page.id))).toEqual(before.blocks);
  });
});
