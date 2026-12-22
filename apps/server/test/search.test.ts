import { fractionalIndexBetween, newId } from "@ooorganize/core";
import { blocks, pages, workspaces } from "@ooorganize/db/schema";
import { SESSION_COOKIE_NAME } from "@ooorganize/server";
import { eq } from "drizzle-orm";
import type { InjectOptions } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AppFixture, AppFixtureOptions } from "./helpers.js";
import { createAppFixture, UUID_V4_PATTERN } from "./helpers.js";

type InjectPayload = NonNullable<InjectOptions["payload"]>;

interface ApiResponse {
  readonly statusCode: number;
  readonly headers: unknown;
  readonly body: string;
  json(): unknown;
}

interface PageResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly parentType: string;
  readonly parentId: string | null;
  readonly position: string;
  readonly title: Array<{ type: "text"; text: { content: string; link: null } }>;
  readonly icon: unknown;
  readonly cover: unknown;
  readonly properties: Record<string, unknown>;
  readonly inTrash: boolean;
  readonly trashedAt: string | null;
  readonly createdBy: string | null;
  readonly lastEditedBy: string | null;
  readonly createdAt: string;
  readonly lastEditedAt: string;
}

interface SearchMatchResponse {
  readonly kind: "title" | "property" | "block";
  readonly snippet: string;
  readonly blockId?: string;
}

interface SearchResultResponse {
  readonly page: PageResponse;
  readonly match: SearchMatchResponse;
}

const PAGE_SUMMARY_KEYS = [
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
];
const SORTED_PAGE_SUMMARY_KEYS = [...PAGE_SUMMARY_KEYS].sort();
const STANDARD_ERROR_KEYS = ["code", "message", "object", "request_id", "status"];

const OWNER_EMAIL = "owner@example.com";
const OWNER_PASSWORD = "correct-horse-battery-staple";
const MEMBER_EMAIL = "member@example.com";
const MEMBER_PASSWORD = "member-secret-password";
const HOST = "localhost:7788";
const ORIGIN = `http://${HOST}`;

function requireDefined<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`${label} is not defined`);
  }
  return value;
}

async function createAuthFixture(options: AppFixtureOptions = {}): Promise<AppFixture> {
  const created = await createAppFixture(options);
  await created.database.migrate();
  return created;
}

function setCookieHeader(response: Pick<ApiResponse, "headers">): string | undefined {
  const headers = response.headers as Record<string, unknown> | undefined;
  const value = headers?.["set-cookie"];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    return value[0];
  }
  return undefined;
}

function sessionToken(response: Pick<ApiResponse, "headers">): string {
  const header = setCookieHeader(response);
  expect(header).toBeDefined();
  const token = header?.match(/(?:^|;\s*)oo_session=([^;]*)/)?.[1];
  expect(token).toBeTruthy();
  return token as string;
}

function cookieHeader(token: string): Record<string, string> {
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function originHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { host: HOST, origin: ORIGIN, ...extra };
}

function authHeaders(token: string): Record<string, string> {
  return { ...originHeaders(), ...cookieHeader(token) };
}

function expectError(
  response: ApiResponse,
  status: number,
  code: string,
  message?: string,
): Record<string, unknown> {
  expect(response.statusCode).toBe(status);
  const body = response.json() as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(STANDARD_ERROR_KEYS);
  expect(body.object).toBe("error");
  expect(body.status).toBe(status);
  expect(body.code).toBe(code);
  expect(typeof body.request_id).toBe("string");
  expect(body.request_id).toMatch(UUID_V4_PATTERN);
  expect(typeof body.message).toBe("string");
  if (message !== undefined) {
    expect(body.message).toBe(message);
  }
  return body;
}

function expectNoSecrets(response: ApiResponse, secrets: readonly string[] = []): void {
  for (const secret of secrets) {
    if (secret.length > 0) {
      expect(response.body).not.toContain(secret);
    }
  }
  expect(response.body).not.toContain("scrypt$");
  expect(response.body).not.toContain('"state":');
  expect(response.body).not.toContain('"documents":');
  expect(response.body).not.toContain('"blocks":');
  expect(response.body).not.toContain("storageKey");
  expect(response.body).not.toContain("storage_key");
  const lower = response.body.toLowerCase();
  expect(lower).not.toContain("passwordhash");
  expect(lower).not.toContain("password_hash");
  expect(lower).not.toContain("tokenhash");
  expect(lower).not.toContain("token_hash");
  expect(lower).not.toContain("sqlstate");
  expect(lower).not.toContain("syntax error");
  expect(lower).not.toContain("stack trace");
  expect(lower).not.toContain("node_modules");
}

async function createOwner(
  fixture: AppFixture,
  payload: Record<string, unknown> = {
    email: OWNER_EMAIL,
    name: "Owner",
    password: OWNER_PASSWORD,
    workspaceName: "Acme",
  },
): Promise<{ token: string; userId: string; workspaceId: string }> {
  const response = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/setup",
    headers: { host: HOST },
    payload: payload as InjectPayload,
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as {
    user: { id: string };
    workspace: { id: string };
    membership: { workspaceId: string };
  };
  return {
    token: sessionToken(response),
    userId: body.user.id,
    workspaceId: body.membership.workspaceId,
  };
}

async function createMember(
  fixture: AppFixture,
  ownerToken: string,
  email: string = MEMBER_EMAIL,
  password: string = MEMBER_PASSWORD,
): Promise<{ token: string; userId: string; workspaceId: string }> {
  const created = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/accounts",
    headers: authHeaders(ownerToken),
    payload: { email, name: "Member", password } as InjectPayload,
  });
  expect(created.statusCode).toBe(201);
  const createdBody = created.json() as {
    user: { id: string };
    membership: { workspaceId: string };
  };
  const signIn = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/sign-in",
    headers: originHeaders(),
    payload: { email, password } as InjectPayload,
  });
  expect(signIn.statusCode).toBe(200);
  return {
    token: sessionToken(signIn),
    userId: createdBody.user.id,
    workspaceId: createdBody.membership.workspaceId,
  };
}

async function createPageViaApi(
  fixture: AppFixture,
  token: string,
  payload: Record<string, unknown> = {},
): Promise<PageResponse> {
  const response = await fixture.app.inject({
    method: "POST",
    url: "/api/pages",
    headers: authHeaders(token),
    payload: payload as InjectPayload,
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as { page: PageResponse };
  return body.page;
}

async function patchPageViaApi(
  fixture: AppFixture,
  token: string,
  pageId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const response = await fixture.app.inject({
    method: "PATCH",
    url: `/api/pages/${pageId}`,
    headers: authHeaders(token),
    payload: payload as InjectPayload,
  });
  expect(response.statusCode).toBe(200);
}

async function getPage(fixture: AppFixture, token: string, pageId: string): Promise<PageResponse> {
  const response = await fixture.app.inject({
    method: "GET",
    url: `/api/pages/${pageId}`,
    headers: cookieHeader(token),
  });
  expect(response.statusCode).toBe(200);
  const body = response.json() as { page: PageResponse };
  return body.page;
}

async function searchViaApi(
  fixture: AppFixture,
  token: string,
  query: string,
  options: { limit?: string } = {},
): Promise<ApiResponse> {
  const params = new URLSearchParams();
  params.set("q", query);
  if (options.limit !== undefined) {
    params.set("limit", options.limit);
  }
  return fixture.app.inject({
    method: "GET",
    url: `/api/search?${params.toString()}`,
    headers: cookieHeader(token),
  });
}

function parseResults(response: ApiResponse): SearchResultResponse[] {
  expect(response.statusCode).toBe(200);
  const body = response.json() as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(["results"]);
  return body.results as SearchResultResponse[];
}

async function insertRawPage(
  fixture: AppFixture,
  workspaceId: string,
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
  const [row] = await fixture.database.db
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
      createdBy: null,
      lastEditedBy: null,
      createdAt: now,
      lastEditedAt: now,
      ...overrides,
    })
    .returning();
  return requireDefined(row, "inserted raw page");
}

/** Test-only fixture for the derived `blocks` projection; production never writes blocks. */
async function insertBlock(
  fixture: AppFixture,
  pageId: string,
  overrides: Partial<typeof blocks.$inferInsert> = {},
): Promise<typeof blocks.$inferSelect> {
  const now = new Date();
  const [row] = await fixture.database.db
    .insert(blocks)
    .values({
      id: newId(),
      pageId,
      parentBlockId: null,
      position: 0,
      type: "paragraph",
      data: {},
      plainText: "",
      hasChildren: false,
      createdBy: null,
      lastEditedBy: null,
      createdAt: now,
      lastEditedAt: now,
      ...overrides,
    })
    .returning();
  return requireDefined(row, "inserted raw block");
}

function textTitle(
  content: string,
): Array<{ type: "text"; text: { content: string; link: null } }> {
  return [{ type: "text", text: { content, link: null } }];
}

describe("search route", () => {
  let fixture: AppFixture | undefined;

  afterEach(async () => {
    await fixture?.cleanup();
    fixture = undefined;
  });

  it("returns exact SearchResult and PageSummary shapes with ISO dates for title matches", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    const created = await createPageViaApi(f, owner.token, { title: "Hello World" });
    const expectedPage = await getPage(f, owner.token, created.id);

    const response = await searchViaApi(f, owner.token, "hello");
    const results = parseResults(response);
    expect(results).toHaveLength(1);
    const result = requireDefined(results[0], "search result");
    expect(Object.keys(result).sort()).toEqual(["match", "page"]);
    expect(Object.keys(result.match).sort()).toEqual(["kind", "snippet"]);
    expect(result.match.kind).toBe("title");
    expect(result.match.snippet).toBe("Hello World");
    expect(Object.keys(result.page).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(result.page).toEqual(expectedPage);
    for (const date of [result.page.createdAt, result.page.lastEditedAt]) {
      expect(new Date(date).toISOString()).toBe(date);
    }
    expect(result.page.trashedAt).toBeNull();
    expectNoSecrets(response, [owner.token, OWNER_PASSWORD]);
  });

  it("matches properties and blocks, including blockId only for block matches", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    const propertyPage = await createPageViaApi(f, owner.token, { title: "Plain page" });
    await patchPageViaApi(f, owner.token, propertyPage.id, {
      properties: { tags: ["alpha"], note: "beta" },
    });
    const blockPage = await createPageViaApi(f, owner.token, { title: "Block page" });
    const block = await insertBlock(f, blockPage.id, {
      plainText: "A derived block body with alpha",
    });

    const propertyResponse = await searchViaApi(f, owner.token, "alpha");
    const propertyResults = parseResults(propertyResponse);
    const propertyResult = requireDefined(
      propertyResults.find((entry) => entry.page.id === propertyPage.id),
      "property result",
    );
    expect(Object.keys(propertyResult.match).sort()).toEqual(["kind", "snippet"]);
    expect(propertyResult.match.kind).toBe("property");
    expect(propertyResult.match.snippet).toContain("alpha");
    expect("blockId" in propertyResult.match).toBe(false);

    const blockResponse = await searchViaApi(f, owner.token, "derived block");
    const blockResults = parseResults(blockResponse);
    const blockResult = requireDefined(
      blockResults.find((entry) => entry.page.id === blockPage.id),
      "block result",
    );
    expect(Object.keys(blockResult.match).sort()).toEqual(["blockId", "kind", "snippet"]);
    expect(blockResult.match.kind).toBe("block");
    expect(blockResult.match.blockId).toBe(block.id);
    expect(blockResult.match.snippet).toContain("derived block");
    expectNoSecrets(blockResponse, [owner.token, OWNER_PASSWORD]);
  });

  it("matches URL-encoded Korean, case-insensitive text and literal wildcard characters", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    const korean = await createPageViaApi(f, owner.token, { title: "안녕하세요 세계" });
    const mixed = await createPageViaApi(f, owner.token, { title: "Mixed CASE title" });
    const percent = await createPageViaApi(f, owner.token, { title: "100% done" });
    await createPageViaApi(f, owner.token, { title: "100 percent" });
    const underscore = await createPageViaApi(f, owner.token, { title: "under_score" });
    await createPageViaApi(f, owner.token, { title: "underXscore" });
    const backslash = await createPageViaApi(f, owner.token, { title: "back\\slash" });
    await createPageViaApi(f, owner.token, { title: "backslash" });

    const koreanResponse = await f.app.inject({
      method: "GET",
      url: `/api/search?q=${encodeURIComponent("세계")}`,
      headers: cookieHeader(owner.token),
    });
    expect(parseResults(koreanResponse).map((entry) => entry.page.id)).toEqual([korean.id]);

    expect(
      parseResults(await searchViaApi(f, owner.token, "mixed case")).map((entry) => entry.page.id),
    ).toEqual([mixed.id]);
    expect(
      parseResults(await searchViaApi(f, owner.token, "%")).map((entry) => entry.page.id),
    ).toEqual([percent.id]);
    expect(
      parseResults(await searchViaApi(f, owner.token, "_")).map((entry) => entry.page.id),
    ).toEqual([underscore.id]);
    expect(
      parseResults(await searchViaApi(f, owner.token, "\\")).map((entry) => entry.page.id),
    ).toEqual([backslash.id]);
  });

  it("authenticates before query validation", async () => {
    const f = await createAuthFixture();
    fixture = f;
    await createOwner(f);

    const missingQuery = await f.app.inject({ method: "GET", url: "/api/search" });
    expectError(missingQuery, 401, "unauthorized");
    const validQuery = await f.app.inject({ method: "GET", url: "/api/search?q=hello" });
    expectError(validQuery, 401, "unauthorized");
  });

  it("validates q and limit with standard 400 errors and accepts valid limits", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    for (const index of [0, 1, 2]) {
      await insertRawPage(f, owner.workspaceId, {
        title: textTitle(`limit term ${index}`),
        lastEditedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      });
    }

    const missing = await f.app.inject({
      method: "GET",
      url: "/api/search",
      headers: cookieHeader(owner.token),
    });
    expectError(missing, 400, "validation_error", "Search query is required.");
    const empty = await f.app.inject({
      method: "GET",
      url: "/api/search?q=",
      headers: cookieHeader(owner.token),
    });
    expectError(empty, 400, "validation_error", "Search query is required.");
    const whitespace = await f.app.inject({
      method: "GET",
      url: "/api/search?q=%20%20",
      headers: cookieHeader(owner.token),
    });
    expectError(whitespace, 400, "validation_error", "Search query is required.");
    const repeated = await f.app.inject({
      method: "GET",
      url: "/api/search?q=one&q=two",
      headers: cookieHeader(owner.token),
    });
    expectError(repeated, 400, "validation_error", "Search query is required.");
    const overlong = await searchViaApi(f, owner.token, "a".repeat(201));
    expectError(overlong, 400, "validation_error", "Search query must be at most 200 characters.");
    const unsafe = await f.app.inject({
      method: "GET",
      url: "/api/search?q=%00",
      headers: cookieHeader(owner.token),
    });
    expectError(unsafe, 400, "validation_error", "Search query contains unsupported characters.");

    const invalidLimits = ["0", "-1", "1.5", "abc", "51", "", "01", "999999999999999999999"];
    for (const limit of invalidLimits) {
      const response = await searchViaApi(f, owner.token, "limit term", { limit });
      expectError(
        response,
        400,
        "validation_error",
        "Search limit must be an integer from 1 to 50.",
      );
    }
    const repeatedLimit = await f.app.inject({
      method: "GET",
      url: "/api/search?q=limit+term&limit=1&limit=2",
      headers: cookieHeader(owner.token),
    });
    expectError(
      repeatedLimit,
      400,
      "validation_error",
      "Search limit must be an integer from 1 to 50.",
    );

    const limitOne = parseResults(await searchViaApi(f, owner.token, "limit term", { limit: "1" }));
    expect(limitOne).toHaveLength(1);
    const limitFifty = parseResults(
      await searchViaApi(f, owner.token, "limit term", { limit: "50" }),
    );
    expect(limitFifty).toHaveLength(3);
  });

  it("bounds result count and preserves deterministic ordering", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    const ids = [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
      "00000000-0000-4000-8000-000000000005",
    ];
    for (let index = 0; index < ids.length; index += 1) {
      await insertRawPage(f, owner.workspaceId, {
        id: ids[index],
        title: textTitle("bounded ordering term"),
        lastEditedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      });
    }

    const results = parseResults(
      await searchViaApi(f, owner.token, "bounded ordering", { limit: "3" }),
    );
    expect(results.map((entry) => entry.page.id)).toEqual([ids[4], ids[3], ids[2]]);
  });

  it("allows members and excludes trashed and cross-workspace pages and blocks", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    const member = await createMember(f, owner.token);
    const visible = await createPageViaApi(f, owner.token, {
      title: "member visible term",
    });

    const memberResponse = await searchViaApi(f, member.token, "member visible");
    expect(parseResults(memberResponse).map((entry) => entry.page.id)).toEqual([visible.id]);

    const ghost = await createPageViaApi(f, owner.token, { title: "ghost visible term" });
    await insertBlock(f, ghost.id, { plainText: "ghost visible term" });
    await f.database.db
      .update(pages)
      .set({ inTrash: true, trashedAt: new Date() })
      .where(eq(pages.id, ghost.id));
    expect(parseResults(await searchViaApi(f, member.token, "ghost visible"))).toEqual([]);

    const [otherWorkspace] = await f.database.db
      .insert(workspaces)
      .values({ name: "Other workspace" })
      .returning();
    const otherWorkspaceId = requireDefined(otherWorkspace, "other workspace").id;
    const otherPage = await insertRawPage(f, otherWorkspaceId, {
      title: textTitle("shared visible term"),
    });
    await insertBlock(f, otherPage.id, { plainText: "shared visible term" });
    const ownPage = await createPageViaApi(f, owner.token, {
      title: "shared visible term",
    });

    const ownerResults = parseResults(await searchViaApi(f, owner.token, "shared visible"));
    expect(ownerResults.map((entry) => entry.page.id)).toEqual([ownPage.id]);
    const memberResults = parseResults(await searchViaApi(f, member.token, "shared visible"));
    expect(memberResults.map((entry) => entry.page.id)).toEqual([ownPage.id]);
  });

  it("allows GET requests without Origin or same-origin headers", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    const page = await createPageViaApi(f, owner.token, { title: "guardless term" });

    const noOrigin = await f.app.inject({
      method: "GET",
      url: "/api/search?q=guardless",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${owner.token}` },
    });
    expect(parseResults(noOrigin).map((entry) => entry.page.id)).toEqual([page.id]);

    const crossOrigin = await f.app.inject({
      method: "GET",
      url: "/api/search?q=guardless",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${owner.token}`, origin: "https://evil.test" },
    });
    expect(parseResults(crossOrigin).map((entry) => entry.page.id)).toEqual([page.id]);
  });

  it("keeps response bodies free of documents, blocks, credentials and SQL details", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    const page = await createPageViaApi(f, owner.token, { title: "secret safe term" });

    const response = await f.app.inject({
      method: "GET",
      url: "/api/search?q=secret+safe",
      headers: authHeaders(owner.token),
    });
    const results = parseResults(response);
    expect(results.map((entry) => entry.page.id)).toEqual([page.id]);
    expectNoSecrets(response, [owner.token, OWNER_PASSWORD]);
    const lower = response.body.toLowerCase();
    expect(lower).not.toContain("password");
    expect(lower).not.toContain("storagekey");
    expect(lower).not.toContain("storage_key");
  });

  it("keeps health, auth and page tree routes intact", async () => {
    const f = await createAuthFixture();
    fixture = f;
    const owner = await createOwner(f);
    const page = await createPageViaApi(f, owner.token, { title: "Smoke" });

    const health = await f.app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok", database: "ok", version: "0.0.0" });

    const status = await f.app.inject({ method: "GET", url: "/api/auth/status" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ setupRequired: false });

    const me = await f.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: cookieHeader(owner.token),
    });
    expect(me.statusCode).toBe(200);

    const tree = await f.app.inject({
      method: "GET",
      url: "/api/pages/tree",
      headers: cookieHeader(owner.token),
    });
    expect(tree.statusCode).toBe(200);
    const treeBody = tree.json() as { pages: Array<{ id: string }> };
    expect(treeBody.pages.map((node) => node.id)).toContain(page.id);

    const search = parseResults(await searchViaApi(f, owner.token, "smoke"));
    expect(search.map((entry) => entry.page.id)).toEqual([page.id]);
  });
});
