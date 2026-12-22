import {
  AuthValidationError,
  createMemberAccount,
  createSessionToken,
  DEFAULT_SESSION_TTL_MS,
  EmailAlreadyExistsError,
  hashPassword,
  hashSessionToken,
  InvalidCredentialsError,
  isSetupRequired,
  normalizeEmail,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  purgeExpiredSessions,
  resolveSession,
  revokeAllSessions,
  revokeSession,
  SESSION_TOUCH_INTERVAL_MS,
  SetupAlreadyCompletedError,
  setupOwner,
  setupState,
  signIn,
  verifyPassword,
  WorkspaceNotFoundError,
} from "@ooorganize/core";
import {
  passwordCredentials,
  sessions,
  users,
  workspaceMemberships,
  workspaces,
} from "@ooorganize/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestDatabase } from "../../db/test/helpers.js";
import { createTestDatabase } from "../../db/test/helpers.js";

const PASSWORD = "correct-horse-battery-staple";

function useTestDatabase(): { getTest: () => TestDatabase } {
  let test: TestDatabase;
  beforeAll(async () => {
    test = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    await test.cleanup();
  });
  return { getTest: () => test };
}

describe("password helpers", () => {
  it("hashes with versioned scrypt parameters and unique salts", async () => {
    const first = await hashPassword(PASSWORD);
    const second = await hashPassword(PASSWORD);
    const parts = first.split("$");
    expect(parts).toHaveLength(7);
    expect(parts.slice(0, 5)).toEqual(["scrypt", "1", "16384", "8", "1"]);
    expect(Buffer.from(parts[5] as string, "base64url")).toHaveLength(16);
    expect(Buffer.from(parts[6] as string, "base64url")).toHaveLength(64);
    expect(first).not.toBe(second);
    expect(await verifyPassword(PASSWORD, first)).toBe(true);
    expect(await verifyPassword(PASSWORD, second)).toBe(true);
    expect(await verifyPassword("wrong-password", first)).toBe(false);
    expect(first).not.toContain(PASSWORD);
  });

  it("returns false for malformed hashes and invalid input lengths", async () => {
    const valid = await hashPassword(PASSWORD);
    for (const hash of [
      "",
      "not-a-hash",
      valid.replace("scrypt$1", "scrypt$2"),
      valid.replace("$16384$", "$4096$"),
      `${valid}$extra`,
      "scrypt$1$16384$8$1$!!!$!!!",
    ]) {
      expect(await verifyPassword(PASSWORD, hash)).toBe(false);
    }
    expect(await verifyPassword("", valid)).toBe(false);
    expect(await verifyPassword("a".repeat(201), valid)).toBe(false);
  });

  it("validates password length and normalizes emails", async () => {
    await expect(hashPassword("a".repeat(PASSWORD_MIN_LENGTH - 1))).rejects.toMatchObject({
      code: "invalid_password",
    });
    await expect(hashPassword("a".repeat(PASSWORD_MAX_LENGTH + 1))).rejects.toBeInstanceOf(
      AuthValidationError,
    );
    expect(normalizeEmail("  Owner@Example.COM  ")).toBe("owner@example.com");
    expect(() => normalizeEmail("not-an-email")).toThrow(AuthValidationError);
    expect(() => normalizeEmail(`${"a".repeat(250)}@example.com`)).toThrow(AuthValidationError);
  });
});

describe("owner setup", () => {
  const { getTest } = useTestDatabase();

  it("bootstraps the first owner, workspace, credential and membership", async () => {
    const db = getTest().handle.db;
    expect(await setupState(db)).toEqual({
      setupRequired: true,
      userCount: 0,
      workspaceCount: 0,
    });
    expect(await isSetupRequired(db)).toBe(true);

    const { user, workspace, membership } = await setupOwner(db, {
      email: "  Owner@Example.COM ",
      name: " Owner ",
      password: PASSWORD,
    });
    expect(user.email).toBe("owner@example.com");
    expect(user.name).toBe("Owner");
    expect(workspace.name).toBe("My workspace");
    expect(membership.role).toBe("owner");
    expect(membership.userId).toBe(user.id);
    expect(membership.workspaceId).toBe(workspace.id);

    expect(await isSetupRequired(db)).toBe(false);
    expect(await setupState(db)).toEqual({
      setupRequired: false,
      userCount: 1,
      workspaceCount: 1,
    });

    const [credential] = await db
      .select()
      .from(passwordCredentials)
      .where(eq(passwordCredentials.userId, user.id));
    expect(credential?.passwordHash.startsWith("scrypt$1$")).toBe(true);
    expect(credential?.passwordHash).not.toContain(PASSWORD);
    expect(JSON.stringify(credential)).not.toContain(PASSWORD);

    await expect(
      setupOwner(db, { email: "second@example.com", password: PASSWORD }),
    ).rejects.toBeInstanceOf(SetupAlreadyCompletedError);
  });

  it("validates input before any database writes", async () => {
    const db = getTest().handle.db;
    await expect(
      setupOwner(db, {
        email: "owner@example.com",
        password: PASSWORD,
        name: "a".repeat(201),
      }),
    ).rejects.toMatchObject({ code: "invalid_name" });
    await expect(
      setupOwner(db, {
        email: "owner@example.com",
        password: PASSWORD,
        workspaceName: "a".repeat(101),
      }),
    ).rejects.toMatchObject({ code: "invalid_workspace_name" });
    expect(await setupState(db)).toEqual({
      setupRequired: false,
      userCount: 1,
      workspaceCount: 1,
    });
  });
});

describe("concurrent owner setup", () => {
  const { getTest } = useTestDatabase();

  it("lets exactly one concurrent setupOwner win", async () => {
    const db = getTest().handle.db;
    const results = await Promise.allSettled([
      setupOwner(db, { email: "one@example.com", password: PASSWORD }),
      setupOwner(db, { email: "two@example.com", password: PASSWORD }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.status === "rejected" && rejected[0].reason).toBeInstanceOf(
      SetupAlreadyCompletedError,
    );

    expect(await db.select().from(users)).toHaveLength(1);
    expect(await db.select().from(workspaces)).toHaveLength(1);
    expect(await db.select().from(passwordCredentials)).toHaveLength(1);
    const memberships = await db.select().from(workspaceMemberships);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.role).toBe("owner");
  });
});

describe("member accounts and sign-in", () => {
  const { getTest } = useTestDatabase();

  it("creates member accounts and rejects duplicate emails or missing workspaces", async () => {
    const db = getTest().handle.db;
    const { user: owner, workspace } = await setupOwner(db, {
      email: "owner@example.com",
      password: PASSWORD,
    });

    const { user: member, membership } = await createMemberAccount(db, {
      workspaceId: workspace.id,
      email: " Member@Example.COM ",
      name: "Member",
      password: "member-password-123",
    });
    expect(member.email).toBe("member@example.com");
    expect(membership.role).toBe("member");
    expect(membership.workspaceId).toBe(workspace.id);
    expect(membership.userId).toBe(member.id);
    expect(owner.id).not.toBe(member.id);

    await expect(
      createMemberAccount(db, {
        workspaceId: workspace.id,
        email: "MEMBER@example.com",
        password: "another-password",
      }),
    ).rejects.toBeInstanceOf(EmailAlreadyExistsError);
    await expect(
      createMemberAccount(db, {
        workspaceId: "00000000-0000-4000-8000-000000000000",
        email: "third@example.com",
        password: "another-password",
      }),
    ).rejects.toBeInstanceOf(WorkspaceNotFoundError);
    expect(await db.select().from(users)).toHaveLength(2);
  });

  it("signs in with generic failures and stores only hashes", async () => {
    const db = getTest().handle.db;

    const signedIn = await signIn(db, {
      email: "  OWNER@example.com ",
      password: PASSWORD,
    });
    expect(signedIn.user.email).toBe("owner@example.com");
    expect(signedIn.membership.role).toBe("owner");
    expect(signedIn.session.expiresAt.getTime() - signedIn.session.createdAt.getTime()).toBe(
      DEFAULT_SESSION_TTL_MS,
    );
    expect(signedIn.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(signedIn.session).toEqual({
      id: expect.any(String),
      createdAt: expect.any(Date),
      lastUsedAt: expect.any(Date),
      expiresAt: expect.any(Date),
    });

    const [sessionRow] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, signedIn.session.id));
    expect(sessionRow?.tokenHash).toBe(hashSessionToken(signedIn.token));
    expect(sessionRow?.tokenHash).not.toContain(signedIn.token);

    const [credentialRow] = await db
      .select()
      .from(passwordCredentials)
      .where(eq(passwordCredentials.userId, signedIn.user.id));
    expect(JSON.stringify(credentialRow)).not.toContain(PASSWORD);

    for (const input of [
      { email: "nobody@example.com", password: PASSWORD },
      { email: "owner@example.com", password: "wrong-password" },
      { email: "owner@example.com", password: "" },
      { email: "owner@example.com", password: "a".repeat(201) },
      { email: "not-an-email", password: PASSWORD },
    ]) {
      await expect(signIn(db, input)).rejects.toMatchObject({
        code: "invalid_credentials",
        message: "Invalid email or password.",
      });
    }

    // A user with no password credential must fail generically.
    await db.insert(users).values({ email: "no-credential@example.com" });
    await expect(
      signIn(db, { email: "no-credential@example.com", password: PASSWORD }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);

    // A user with a credential but no membership must fail generically.
    const [orphan] = await db
      .insert(users)
      .values({ email: "no-membership@example.com" })
      .returning();
    await db.insert(passwordCredentials).values({
      userId: orphan?.id as string,
      passwordHash: await hashPassword(PASSWORD),
    });
    await expect(
      signIn(db, { email: "no-membership@example.com", password: PASSWORD }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);
  });
});

describe("session lifecycle", () => {
  const { getTest } = useTestDatabase();

  it("resolves, touches, expires, revokes and purges sessions", async () => {
    const db = getTest().handle.db;
    const { user, workspace } = await setupOwner(db, {
      email: "owner@example.com",
      password: PASSWORD,
    });
    const { user: member } = await createMemberAccount(db, {
      workspaceId: workspace.id,
      email: "member@example.com",
      password: "member-password-123",
    });

    const createdAt = new Date("2026-12-23T00:00:00.000Z");
    const ttlMs = 60 * 60 * 1000;
    const first = await signIn(
      db,
      { email: user.email, password: PASSWORD },
      { now: createdAt, ttlMs },
    );
    const second = await signIn(
      db,
      { email: user.email, password: PASSWORD },
      { now: createdAt, ttlMs },
    );
    const memberSession = await signIn(
      db,
      { email: member.email, password: "member-password-123" },
      { now: createdAt },
    );

    expect(createSessionToken()).not.toBe(first.token);

    const resolved = await resolveSession(db, first.token, {
      now: new Date(createdAt.getTime() + 1000),
    });
    expect(resolved?.user.id).toBe(user.id);
    expect(resolved?.membership.role).toBe("owner");
    expect(resolved?.session.id).toBe(first.session.id);
    expect(resolved?.session.lastUsedAt).toEqual(createdAt);

    // Within the touch interval, last_used_at stays unchanged.
    const beforeTouch = await resolveSession(db, first.token, {
      now: new Date(createdAt.getTime() + SESSION_TOUCH_INTERVAL_MS),
    });
    expect(beforeTouch?.session.lastUsedAt).toEqual(createdAt);

    // Past the touch interval, last_used_at advances.
    const touchTime = new Date(createdAt.getTime() + SESSION_TOUCH_INTERVAL_MS + 1000);
    const afterTouch = await resolveSession(db, first.token, { now: touchTime });
    expect(afterTouch?.session.lastUsedAt).toEqual(touchTime);

    // Expired sessions and invalid tokens never resolve.
    expect(
      await resolveSession(db, first.token, { now: new Date(createdAt.getTime() + ttlMs) }),
    ).toBeNull();
    expect(await resolveSession(db, "")).toBeNull();
    expect(await resolveSession(db, "bogus-token")).toBeNull();

    expect(await revokeSession(db, second.token)).toBe(true);
    expect(await revokeSession(db, second.token)).toBe(false);
    expect(await resolveSession(db, second.token)).toBeNull();
    expect(await revokeSession(db, "bogus-token")).toBe(false);

    // A longer-lived owner session survives the purge so revoking all of the
    // owner's sessions can be verified independently.
    await signIn(
      db,
      { email: user.email, password: PASSWORD },
      { now: createdAt, ttlMs: ttlMs * 2 },
    );

    expect(await purgeExpiredSessions(db, { now: new Date(createdAt.getTime() + ttlMs) })).toBe(1);
    expect(await db.select().from(sessions)).toHaveLength(2);

    expect(await revokeAllSessions(db, user.id)).toBe(1);
    expect(await revokeAllSessions(db, user.id)).toBe(0);
    expect(await resolveSession(db, first.token)).toBeNull();
    expect(await resolveSession(db, memberSession.token)).not.toBeNull();
    expect(await revokeAllSessions(db, member.id)).toBe(1);

    const rows = await db.select().from(sessions);
    expect(rows).toHaveLength(0);
  });
});

describe("session token storage", () => {
  const { getTest } = useTestDatabase();

  it("never stores plaintext tokens", async () => {
    const db = getTest().handle.db;
    const { user } = await setupOwner(db, { email: "owner@example.com", password: PASSWORD });
    const { token } = await signIn(db, { email: user.email, password: PASSWORD });
    const rows = await db.select().from(sessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).toBe(hashSessionToken(token));
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(await resolveSession(db, token)).not.toBeNull();
  });
});
