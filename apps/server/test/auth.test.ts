import { DEFAULT_SESSION_TTL_MS, hashSessionToken, PASSWORD_MAX_LENGTH } from "@ooorganize/core";
import { passwordCredentials, sessions, users, workspaceMemberships } from "@ooorganize/db/schema";
import {
  clearSessionCookieHeader,
  SESSION_COOKIE_NAME,
  sessionCookieHeader,
} from "@ooorganize/server";
import { eq } from "drizzle-orm";
import type { InjectOptions } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AppFixture, AppFixtureOptions } from "./helpers.js";
import { createAppFixture, INDEX_HTML } from "./helpers.js";

type InjectPayload = NonNullable<InjectOptions["payload"]>;

/** `createAppFixture` does not migrate; auth routes need the schema applied. */
async function createAuthFixture(options: AppFixtureOptions = {}): Promise<AppFixture> {
  const created = await createAppFixture(options);
  await created.database.migrate();
  return created;
}

const OWNER_EMAIL = "Owner@Example.COM";
const NORMALIZED_OWNER_EMAIL = "owner@example.com";
const OWNER_PASSWORD = "correct-horse-battery-staple";
const MEMBER_EMAIL = "Member@Example.COM";
const NORMALIZED_MEMBER_EMAIL = "member@example.com";
const MEMBER_PASSWORD = "member-secret-password";
const HOST = "localhost:7788";
const ORIGIN = `http://${HOST}`;

interface ApiResponse {
  readonly statusCode: number;
  readonly headers: unknown;
  readonly body: string;
  json(): unknown;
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

function expectError(
  response: ApiResponse,
  status: number,
  code: string,
  message?: string,
): Record<string, unknown> {
  expect(response.statusCode).toBe(status);
  const body = response.json() as Record<string, unknown>;
  expect(body.object).toBe("error");
  expect(body.status).toBe(status);
  expect(body.code).toBe(code);
  expect(typeof body.request_id).toBe("string");
  if (message !== undefined) {
    expect(body.message).toBe(message);
  }
  return body;
}

async function createOwner(
  fixture: AppFixture,
  payload: Record<string, unknown> = {
    email: OWNER_EMAIL,
    name: "Owner",
    password: OWNER_PASSWORD,
    workspaceName: "Acme",
  },
): Promise<{ response: ApiResponse; token: string }> {
  const response = await fixture.app.inject({
    method: "POST",
    url: "/api/auth/setup",
    headers: { host: HOST },
    payload,
  });
  expect(response.statusCode).toBe(201);
  return { response, token: sessionToken(response) };
}

describe("auth routes", () => {
  let fixture: AppFixture | undefined;

  afterEach(async () => {
    await fixture?.cleanup();
    fixture = undefined;
  });

  describe("status and setup", () => {
    it("reports setupRequired true before setup and false after", async () => {
      fixture = await createAuthFixture();
      const before = await fixture.app.inject({ method: "GET", url: "/api/auth/status" });
      expect(before.statusCode).toBe(200);
      expect(before.json()).toEqual({ setupRequired: true });

      await createOwner(fixture);

      const after = await fixture.app.inject({ method: "GET", url: "/api/auth/status" });
      expect(after.statusCode).toBe(200);
      expect(after.json()).toEqual({ setupRequired: false });
    }, 15_000);

    it("creates the owner, workspace, credential and hashed session, and sets a safe cookie", async () => {
      fixture = await createAuthFixture();
      const { response, token } = await createOwner(fixture);
      expect(response.statusCode).toBe(201);

      const body = response.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["membership", "user", "workspace"]);
      const user = body.user as Record<string, unknown>;
      const workspace = body.workspace as Record<string, unknown>;
      const membership = body.membership as Record<string, unknown>;
      expect(Object.keys(user).sort()).toEqual(["avatarUrl", "email", "id", "name"]);
      expect(Object.keys(workspace).sort()).toEqual(["id", "name"]);
      expect(Object.keys(membership).sort()).toEqual(["role", "workspaceId"]);
      expect(user.email).toBe(NORMALIZED_OWNER_EMAIL);
      expect(user.name).toBe("Owner");
      expect(user.avatarUrl).toBeNull();
      expect(workspace.name).toBe("Acme");
      expect(membership.role).toBe("owner");
      expect(membership.workspaceId).toBe(workspace.id);

      const cookie = setCookieHeader(response) as string;
      expect(cookie.startsWith(`${SESSION_COOKIE_NAME}=${token};`)).toBe(true);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain(`Max-Age=${DEFAULT_SESSION_TTL_MS / 1000}`);
      expect(cookie).not.toContain("Secure");
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);

      const [session] = await fixture.database.db.select().from(sessions);
      expect(session).toBeDefined();
      expect(session?.tokenHash).toBe(hashSessionToken(token));
      expect(session?.tokenHash).not.toBe(token);

      const [credential] = await fixture.database.db.select().from(passwordCredentials);
      expect(credential?.passwordHash).not.toBe(OWNER_PASSWORD);
      expect(credential?.passwordHash.startsWith("scrypt$")).toBe(true);

      expect(response.body).not.toContain(OWNER_PASSWORD);
      expect(response.body).not.toContain(credential?.passwordHash as string);
      expect(response.body).not.toContain(token);
      expect(response.body).not.toContain(session?.tokenHash as string);
    }, 15_000);

    it("adds Secure to session and clear cookies only when requested for HTTPS", async () => {
      expect(sessionCookieHeader("sample-token", { secure: true })).toBe(
        `${SESSION_COOKIE_NAME}=sample-token; HttpOnly; SameSite=Lax; Path=/; Max-Age=${DEFAULT_SESSION_TTL_MS / 1000}; Secure`,
      );
      expect(sessionCookieHeader("sample-token")).not.toContain("Secure");
      expect(clearSessionCookieHeader({ secure: true })).toBe(
        `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure`,
      );
      expect(clearSessionCookieHeader()).not.toContain("Secure");
    });

    it("rejects second setup with 409 and creates no new session or cookie", async () => {
      fixture = await createAuthFixture();
      await createOwner(fixture);
      const before = await fixture.database.db.select().from(sessions);

      const response = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/setup",
        headers: originHeaders(),
        payload: { email: "second@example.com", password: "another-long-password" },
      });
      expectError(response, 409, "conflict_error", "Setup has already been completed.");
      expect(setCookieHeader(response)).toBeUndefined();
      expect(await fixture.database.db.select().from(sessions)).toEqual(before);
      expect((await fixture.database.db.select().from(users)).length).toBe(1);
    }, 15_000);

    it("rejects invalid setup input with 400 validation_error", async () => {
      fixture = await createAuthFixture();
      const cases: Array<InjectPayload | undefined> = [
        undefined,
        {},
        { email: OWNER_EMAIL },
        { password: OWNER_PASSWORD },
        { email: 42, password: OWNER_PASSWORD },
        { email: OWNER_EMAIL, password: 123 },
        { email: "not-an-email", password: OWNER_PASSWORD },
        { email: OWNER_EMAIL, password: "short" },
        { email: OWNER_EMAIL, password: "a".repeat(PASSWORD_MAX_LENGTH + 1) },
        { email: OWNER_EMAIL, password: OWNER_PASSWORD, name: 7 },
        { email: OWNER_EMAIL, password: OWNER_PASSWORD, workspaceName: "   " },
        { email: OWNER_EMAIL, password: OWNER_PASSWORD, workspaceName: "x".repeat(101) },
      ];
      for (const payload of cases) {
        const response = await fixture.app.inject({
          method: "POST",
          url: "/api/auth/setup",
          headers: originHeaders(),
          payload: payload as InjectPayload,
        });
        expectError(response, 400, "validation_error");
        expect(setCookieHeader(response)).toBeUndefined();
      }
      expect(await fixture.app.inject({ method: "GET", url: "/api/auth/status" })).toMatchObject({
        statusCode: 200,
        body: '{"setupRequired":true}',
      });
    }, 15_000);

    it("ignores unknown extra setup fields without echoing or escalating them", async () => {
      fixture = await createAuthFixture();
      const response = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/setup",
        headers: originHeaders(),
        payload: {
          email: OWNER_EMAIL,
          password: OWNER_PASSWORD,
          role: "admin",
          workspaceId: "00000000-0000-4000-8000-000000000000",
          isOwner: true,
        },
      });
      expect(response.statusCode).toBe(201);
      const body = response.json() as Record<string, unknown>;
      expect(body).not.toHaveProperty("role");
      expect(body).not.toHaveProperty("workspaceId");
      expect(body).not.toHaveProperty("isOwner");
      expect((body.membership as Record<string, unknown>).role).toBe("owner");
      expect(response.body).not.toContain("isOwner");
    }, 15_000);
  });

  describe("GET /api/auth/me", () => {
    it("returns 401 for anonymous, bogus, revoked and expired sessions", async () => {
      fixture = await createAuthFixture();
      const { token } = await createOwner(fixture);
      await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers: { ...originHeaders(), ...cookieHeader(token) },
      });

      for (const headers of [{}, cookieHeader("bogus-token"), cookieHeader(token)]) {
        const response = await fixture.app.inject({
          method: "GET",
          url: "/api/auth/me",
          headers,
        });
        expectError(response, 401, "unauthorized", "Authentication required.");
      }

      const expired = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: originHeaders(),
        payload: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
      });
      expect(expired.statusCode).toBe(200);
      const expiredToken = sessionToken(expired);
      await fixture.database.db
        .update(sessions)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(sessions.tokenHash, hashSessionToken(expiredToken)));
      const response = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: cookieHeader(expiredToken),
      });
      expectError(response, 401, "unauthorized", "Authentication required.");
    }, 15_000);

    it("returns exact safe user, workspace and membership fields for a valid session", async () => {
      fixture = await createAuthFixture();
      const { token } = await createOwner(fixture);

      const response = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: cookieHeader(token),
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["membership", "user", "workspace"]);
      const user = body.user as Record<string, unknown>;
      const workspace = body.workspace as Record<string, unknown>;
      const membership = body.membership as Record<string, unknown>;
      expect(Object.keys(user).sort()).toEqual(["avatarUrl", "email", "id", "name"]);
      expect(Object.keys(workspace).sort()).toEqual(["id", "name"]);
      expect(Object.keys(membership).sort()).toEqual(["role", "workspaceId"]);
      expect(user.email).toBe(NORMALIZED_OWNER_EMAIL);
      expect(workspace.name).toBe("Acme");
      expect(membership.role).toBe("owner");

      const [dbUser] = await fixture.database.db
        .select()
        .from(users)
        .where(eq(users.email, NORMALIZED_OWNER_EMAIL));
      expect(user.id).toBe(dbUser?.id);
      expect(response.body).not.toContain(OWNER_PASSWORD);
      expect(response.body).not.toContain(token);
    }, 15_000);
  });

  describe("POST /api/auth/sign-in", () => {
    it("signs in with a valid credential and sets the session cookie", async () => {
      fixture = await createAuthFixture();
      await createOwner(fixture);
      const response = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: originHeaders(),
        payload: { email: `  ${OWNER_EMAIL.toLowerCase()}  `, password: OWNER_PASSWORD },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["membership", "user", "workspace"]);
      expect((body.user as Record<string, unknown>).email).toBe(NORMALIZED_OWNER_EMAIL);
      expect((body.membership as Record<string, unknown>).role).toBe("owner");
      const token = sessionToken(response);
      const cookie = setCookieHeader(response) as string;
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain(`Max-Age=${DEFAULT_SESSION_TTL_MS / 1000}`);
      const me = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: cookieHeader(token),
      });
      expect(me.statusCode).toBe(200);
    }, 15_000);

    it("returns identical generic 401 with no cookie for all credential failures", async () => {
      fixture = await createAuthFixture();
      await createOwner(fixture);
      const before = await fixture.database.db.select().from(sessions);
      const failures: InjectPayload[] = [
        { email: NORMALIZED_OWNER_EMAIL, password: "wrong-password" },
        { email: "unknown@example.com", password: OWNER_PASSWORD },
        { email: "not-an-email", password: OWNER_PASSWORD },
        { email: NORMALIZED_OWNER_EMAIL, password: "" },
        { email: NORMALIZED_OWNER_EMAIL, password: "a".repeat(PASSWORD_MAX_LENGTH + 1) },
      ];
      const bodies: string[] = [];
      for (const payload of failures) {
        const response = await fixture.app.inject({
          method: "POST",
          url: "/api/auth/sign-in",
          headers: originHeaders(),
          payload,
        });
        const body = expectError(response, 401, "unauthorized", "Invalid email or password.");
        bodies.push(JSON.stringify({ ...body, request_id: "ignored" }));
        expect(setCookieHeader(response)).toBeUndefined();
      }
      expect(new Set(bodies).size).toBe(1);
      expect(await fixture.database.db.select().from(sessions)).toEqual(before);
    }, 15_000);

    it("uses the standard 400 format for missing fields and malformed JSON", async () => {
      fixture = await createAuthFixture();
      await createOwner(fixture);
      const missing = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: originHeaders(),
        payload: { email: NORMALIZED_OWNER_EMAIL },
      });
      expectError(missing, 400, "validation_error");
      expect(setCookieHeader(missing)).toBeUndefined();

      const malformed = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: { ...originHeaders(), "content-type": "application/json" },
        payload: "{not-json",
      });
      expectError(malformed, 400, "invalid_json");
      expect(setCookieHeader(malformed)).toBeUndefined();
    }, 15_000);
  });

  describe("POST /api/auth/sign-out", () => {
    it("revokes the session, clears the cookie and invalidates the old cookie", async () => {
      fixture = await createAuthFixture();
      const { token } = await createOwner(fixture);
      expect((await fixture.database.db.select().from(sessions)).length).toBe(1);

      const response = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers: { ...originHeaders(), ...cookieHeader(token) },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      const cookie = setCookieHeader(response) as string;
      expect(cookie.startsWith(`${SESSION_COOKIE_NAME}=;`)).toBe(true);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain("Max-Age=0");
      expect(cookie).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
      expect(await fixture.database.db.select().from(sessions)).toEqual([]);

      const me = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: cookieHeader(token),
      });
      expectError(me, 401, "unauthorized", "Authentication required.");
    }, 15_000);

    it("is idempotent with no or bogus cookie", async () => {
      fixture = await createAuthFixture();
      for (const headers of [originHeaders(), { ...originHeaders(), ...cookieHeader("bogus") }]) {
        const response = await fixture.app.inject({
          method: "POST",
          url: "/api/auth/sign-out",
          headers,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true });
        expect(setCookieHeader(response)).toContain("Max-Age=0");
      }
    }, 15_000);
  });

  describe("POST /api/auth/accounts", () => {
    it("lets the owner create a member who can sign in and read the workspace", async () => {
      fixture = await createAuthFixture();
      const { token: ownerToken } = await createOwner(fixture);
      const me = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: cookieHeader(ownerToken),
      });
      const ownerWorkspaceId = (me.json() as { workspace: { id: string } }).workspace.id;

      const created = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/accounts",
        headers: { ...originHeaders(), ...cookieHeader(ownerToken) },
        payload: { email: MEMBER_EMAIL, name: "Member", password: MEMBER_PASSWORD },
      });
      expect(created.statusCode).toBe(201);
      const body = created.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["membership", "user"]);
      const user = body.user as Record<string, unknown>;
      const membership = body.membership as Record<string, unknown>;
      expect(Object.keys(user).sort()).toEqual(["avatarUrl", "email", "id", "name"]);
      expect(Object.keys(membership).sort()).toEqual(["role", "workspaceId"]);
      expect(user.email).toBe(NORMALIZED_MEMBER_EMAIL);
      expect(membership.role).toBe("member");
      expect(membership.workspaceId).toBe(ownerWorkspaceId);
      expect(created.body).not.toContain(MEMBER_PASSWORD);
      expect(created.body).not.toContain("scrypt$");

      const [credential] = await fixture.database.db
        .select()
        .from(passwordCredentials)
        .where(eq(passwordCredentials.userId, user.id as string));
      expect(credential?.passwordHash.startsWith("scrypt$")).toBe(true);
      expect(created.body).not.toContain(credential?.passwordHash as string);

      const signIn = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: originHeaders(),
        payload: { email: NORMALIZED_MEMBER_EMAIL, password: MEMBER_PASSWORD },
      });
      expect(signIn.statusCode).toBe(200);
      const memberMe = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: cookieHeader(sessionToken(signIn)),
      });
      expect(memberMe.statusCode).toBe(200);
      expect((memberMe.json() as { membership: { role: string } }).membership.role).toBe("member");
    }, 15_000);

    it("rejects duplicates, members, anonymous callers and invalid input without creating accounts", async () => {
      fixture = await createAuthFixture();
      const { token: ownerToken } = await createOwner(fixture);
      const authHeaders = { ...originHeaders(), ...cookieHeader(ownerToken) };
      const payload = { email: MEMBER_EMAIL, password: MEMBER_PASSWORD };

      const created = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/accounts",
        headers: authHeaders,
        payload,
      });
      expect(created.statusCode).toBe(201);

      const duplicate = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/accounts",
        headers: authHeaders,
        payload,
      });
      expectError(duplicate, 409, "conflict_error", "An account with this email already exists.");

      const memberSignIn = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: originHeaders(),
        payload: { email: NORMALIZED_MEMBER_EMAIL, password: MEMBER_PASSWORD },
      });
      const memberToken = sessionToken(memberSignIn);
      const denied = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/accounts",
        headers: { ...originHeaders(), ...cookieHeader(memberToken) },
        payload: { email: "new@example.com", password: "another-long-password" },
      });
      expectError(
        denied,
        403,
        "restricted_resource",
        "You do not have permission to perform this action.",
      );

      const anonymous = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/accounts",
        headers: originHeaders(),
        payload: { email: "new@example.com", password: "another-long-password" },
      });
      expectError(anonymous, 401, "unauthorized", "Authentication required.");

      for (const invalid of [
        { password: MEMBER_PASSWORD },
        { email: "not-an-email", password: MEMBER_PASSWORD },
        { email: "new@example.com", password: "short" },
        { email: "new@example.com", password: 42 },
        { email: "new@example.com", password: MEMBER_PASSWORD, name: 123 },
      ]) {
        const response = await fixture.app.inject({
          method: "POST",
          url: "/api/auth/accounts",
          headers: authHeaders,
          payload: invalid,
        });
        expectError(response, 400, "validation_error");
      }

      expect((await fixture.database.db.select().from(users)).length).toBe(2);
      expect((await fixture.database.db.select().from(workspaceMemberships)).length).toBe(2);
    }, 15_000);
  });

  describe("same-origin guard", () => {
    it("denies cross-origin, null, malformed, mismatched port and cross-site requests on all state-changing routes", async () => {
      fixture = await createAuthFixture();
      const badHeaders: Record<string, string>[] = [
        { host: HOST, origin: "https://evil.example" },
        { host: HOST, origin: "null" },
        { host: HOST, origin: "not a url" },
        { host: HOST, origin: "http://localhost:9999" },
        { host: HOST, origin: ORIGIN, "sec-fetch-site": "cross-site" },
        { host: HOST, "sec-fetch-site": "cross-site" },
        { origin: ORIGIN },
        { host: HOST, origin: "" },
      ];

      for (const headers of badHeaders) {
        const setup = await fixture.app.inject({
          method: "POST",
          url: "/api/auth/setup",
          headers,
          payload: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
        });
        expectError(setup, 403, "restricted_resource", "Cross-origin request denied.");
        expect(setCookieHeader(setup)).toBeUndefined();
      }
      expect((await fixture.database.db.select().from(users)).length).toBe(0);
      expect(await fixture.app.inject({ method: "GET", url: "/api/auth/status" })).toMatchObject({
        body: '{"setupRequired":true}',
      });

      await createOwner(fixture);
      const signInAttempt = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: { host: HOST, origin: ORIGIN, "sec-fetch-site": "cross-site" },
        payload: { email: NORMALIZED_OWNER_EMAIL, password: OWNER_PASSWORD },
      });
      expectError(signInAttempt, 403, "restricted_resource", "Cross-origin request denied.");
      expect(setCookieHeader(signInAttempt)).toBeUndefined();

      const validSignIn = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: originHeaders(),
        payload: { email: NORMALIZED_OWNER_EMAIL, password: OWNER_PASSWORD },
      });
      const token = sessionToken(validSignIn);

      const deniedSignOut = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers: { ...cookieHeader(token), host: HOST, origin: "https://evil.example" },
      });
      expectError(deniedSignOut, 403, "restricted_resource", "Cross-origin request denied.");
      expect(setCookieHeader(deniedSignOut)).toBeUndefined();
      expect((await fixture.database.db.select().from(sessions)).length).toBe(2);

      for (const headers of badHeaders) {
        const accounts = await fixture.app.inject({
          method: "POST",
          url: "/api/auth/accounts",
          headers: { ...headers, ...cookieHeader(token) },
          payload: { email: MEMBER_EMAIL, password: MEMBER_PASSWORD },
        });
        expectError(accounts, 403, "restricted_resource", "Cross-origin request denied.");
      }
      expect((await fixture.database.db.select().from(users)).length).toBe(1);
    }, 15_000);

    it("allows matching Origin, case-insensitive host, same-site and missing Origin", async () => {
      fixture = await createAuthFixture();
      const setup = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/setup",
        headers: {
          host: "LOCALHOST:7788",
          origin: "HTTP://LOCALHOST:7788",
          "sec-fetch-site": "same-origin",
        },
        payload: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
      });
      expect(setup.statusCode).toBe(201);
      const token = sessionToken(setup);

      const signIn = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: { ...originHeaders(), "sec-fetch-site": "same-origin" },
        payload: { email: NORMALIZED_OWNER_EMAIL, password: OWNER_PASSWORD },
      });
      expect(signIn.statusCode).toBe(200);

      const accounts = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/accounts",
        headers: { host: HOST, ...cookieHeader(token) },
        payload: { email: MEMBER_EMAIL, password: MEMBER_PASSWORD },
      });
      expect(accounts.statusCode).toBe(201);

      const signOut = await fixture.app.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers: { ...originHeaders(), ...cookieHeader(token) },
      });
      expect(signOut.statusCode).toBe(200);

      const safeMethod = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/status",
        headers: { host: HOST, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      });
      expect(safeMethod.statusCode).toBe(200);
    }, 15_000);
  });

  describe("cookie parsing and unrelated routes", () => {
    it("resolves a valid token among multiple cookies, whitespace and empty segments", async () => {
      fixture = await createAuthFixture();
      const { token } = await createOwner(fixture);
      const cookie = `theme=light;  ; broken; =empty; ${SESSION_COOKIE_NAME}=${token}; other=value`;
      const response = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
    }, 15_000);

    it("tolerates duplicate, empty and malformed cookie headers without throwing", async () => {
      fixture = await createAuthFixture();
      const { token } = await createOwner(fixture);
      const cookies: ReadonlyArray<readonly [string, number]> = [
        [`${SESSION_COOKIE_NAME}=`, 401],
        [`${SESSION_COOKIE_NAME}=bogus; ${SESSION_COOKIE_NAME}=${token}`, 401],
        [`${SESSION_COOKIE_NAME}=${token}; ${SESSION_COOKIE_NAME}=bogus`, 200],
        [";;;===;noequals; =;", 401],
        ["", 401],
      ];
      for (const [cookie, expectedStatus] of cookies) {
        const response = await fixture.app.inject({
          method: "GET",
          url: "/api/auth/me",
          headers: { cookie },
        });
        expect(response.statusCode).toBe(expectedStatus);
      }
      const health = await fixture.app.inject({
        method: "GET",
        url: "/api/health",
        headers: { cookie: "oo_session=bogus" },
      });
      expect(health.statusCode).toBe(200);
      const web = await fixture.app.inject({
        method: "GET",
        url: "/",
        headers: { cookie: "oo_session=bogus" },
      });
      expect(web.statusCode).toBe(200);
      expect(web.body).toBe(INDEX_HTML);
    }, 15_000);
  });

  describe("prototype gating", () => {
    it("keeps prototype routes off when prototype is false even with a valid owner session", async () => {
      fixture = await createAuthFixture({ prototype: false });
      const { token } = await createOwner(fixture);
      const status = await fixture.app.inject({ method: "GET", url: "/api/auth/status" });
      expect(status.json()).toEqual({ setupRequired: false });
      const me = await fixture.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: cookieHeader(token),
      });
      expect(me.statusCode).toBe(200);
      const prototype = await fixture.app.inject({
        method: "POST",
        url: "/api/prototype/pages",
        headers: { ...originHeaders(), ...cookieHeader(token) },
      });
      expect(prototype.statusCode).toBe(404);
    }, 15_000);

    it("preserves unauthenticated prototype routes when enabled while auth still requires a cookie", async () => {
      fixture = await createAuthFixture({ prototype: true });
      const me = await fixture.app.inject({ method: "GET", url: "/api/auth/me" });
      expectError(me, 401, "unauthorized", "Authentication required.");
      const status = await fixture.app.inject({ method: "GET", url: "/api/auth/status" });
      expect(status.json()).toEqual({ setupRequired: true });
      const prototype = await fixture.app.inject({ method: "POST", url: "/api/prototype/pages" });
      expect(prototype.statusCode).toBe(201);
      expect(typeof (prototype.json() as { id: unknown }).id).toBe("string");
    }, 15_000);
  });
});
