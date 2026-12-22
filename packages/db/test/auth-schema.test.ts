import { randomUUID } from "node:crypto";
import * as schema from "@ooorganize/db/schema";
import {
  passwordCredentials,
  sessions,
  users,
  workspaceMemberships,
  workspaces,
} from "@ooorganize/db/schema";
import { eq } from "drizzle-orm";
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

describe("auth schema", () => {
  let test: TestDatabase;

  beforeAll(async () => {
    test = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await test.cleanup();
  });

  beforeEach(async () => {
    const db = test.handle.db;
    await db.delete(workspaces);
    await db.delete(users);
  });

  it("resolves @ooorganize/db/schema with all auth tables", () => {
    expect(schema.passwordCredentials).toBe(passwordCredentials);
    expect(schema.sessions).toBe(sessions);
    expect(schema.workspaceMemberships).toBe(workspaceMemberships);
    expect(schema.users).toBe(users);
    expect(schema.workspaces).toBe(workspaces);
  });

  it("inserts and reads back new tables with defaults filled in", async () => {
    const db = test.handle.db;

    const [user] = await db
      .insert(users)
      .values({ email: `auth-schema-${randomUUID()}@example.com` })
      .returning();
    expect(user?.id).toBeDefined();
    expect(user?.createdAt).toBeInstanceOf(Date);
    expect(user?.updatedAt).toBeInstanceOf(Date);

    const [workspace] = await db.insert(workspaces).values({ name: "Auth workspace" }).returning();
    expect(workspace?.id).toBeDefined();

    const [credential] = await db
      .insert(passwordCredentials)
      .values({ userId: user?.id as string, passwordHash: "scrypt$1$16384$8$1$abc$def" })
      .returning();
    expect(credential?.userId).toBe(user?.id);
    expect(credential?.createdAt).toBeInstanceOf(Date);
    expect(credential?.updatedAt).toBeInstanceOf(Date);

    const expiresAt = new Date(Date.now() + 60_000);
    const [session] = await db
      .insert(sessions)
      .values({ userId: user?.id as string, tokenHash: `hash-${randomUUID()}`, expiresAt })
      .returning();
    expect(session?.id).toBeDefined();
    expect(session?.createdAt).toBeInstanceOf(Date);
    expect(session?.lastUsedAt).toBeInstanceOf(Date);
    expect(session?.expiresAt).toEqual(expiresAt);

    const [membership] = await db
      .insert(workspaceMemberships)
      .values({
        workspaceId: workspace?.id as string,
        userId: user?.id as string,
        role: "owner",
      })
      .returning();
    expect(membership?.id).toBeDefined();
    expect(membership?.role).toBe("owner");
    expect(membership?.createdAt).toBeInstanceOf(Date);
    expect(membership?.updatedAt).toBeInstanceOf(Date);
  });

  it("enforces case-insensitive unique emails, unique session hashes and unique workspace-user pairs", async () => {
    const db = test.handle.db;
    const suffix = randomUUID();

    await db.insert(users).values({ email: `Auth${suffix}@Example.COM` });
    const duplicateEmail = await captureError(
      db.insert(users).values({ email: `auth${suffix}@example.com` }),
    );
    expect(sqlStateOf(duplicateEmail)).toBe("23505");
    expect(constraintOf(duplicateEmail)).toBe("users_email_lower_key");

    const [user] = await db
      .insert(users)
      .values({ email: `pair-${suffix}@example.com` })
      .returning();
    const [workspace] = await db
      .insert(workspaces)
      .values({ name: `Pair ${suffix}` })
      .returning();
    await db.insert(workspaceMemberships).values({
      workspaceId: workspace?.id as string,
      userId: user?.id as string,
      role: "owner",
    });
    const duplicatePair = await captureError(
      db.insert(workspaceMemberships).values({
        workspaceId: workspace?.id as string,
        userId: user?.id as string,
        role: "member",
      }),
    );
    expect(sqlStateOf(duplicatePair)).toBe("23505");
    expect(constraintOf(duplicatePair)).toBe("workspace_memberships_workspace_user_key");

    const tokenHash = `token-hash-${suffix}`;
    await db.insert(sessions).values({
      userId: user?.id as string,
      tokenHash,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const duplicateSession = await captureError(
      db.insert(sessions).values({
        userId: user?.id as string,
        tokenHash,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    expect(sqlStateOf(duplicateSession)).toBe("23505");
    expect(constraintOf(duplicateSession)).toBe("sessions_token_hash_key");
  });

  it("rejects unknown roles with the role check constraint", async () => {
    const db = test.handle.db;
    const [user] = await db
      .insert(users)
      .values({ email: `role-${randomUUID()}@example.com` })
      .returning();
    const [workspace] = await db.insert(workspaces).values({ name: "Role check" }).returning();

    const error = await captureError(
      db.insert(workspaceMemberships).values({
        workspaceId: workspace?.id as string,
        userId: user?.id as string,
        role: "admin",
      }),
    );
    expect(sqlStateOf(error)).toBe("23514");
    expect(constraintOf(error)).toBe("workspace_memberships_role_check");
  });

  it("allows only a single owner via the partial unique index", async () => {
    const db = test.handle.db;
    const suffix = randomUUID();
    const [workspace] = await db
      .insert(workspaces)
      .values({ name: `Owner ${suffix}` })
      .returning();
    const [owner] = await db
      .insert(users)
      .values({ email: `owner-${suffix}@example.com` })
      .returning();
    const [other] = await db
      .insert(users)
      .values({ email: `other-${suffix}@example.com` })
      .returning();

    await db.insert(workspaceMemberships).values({
      workspaceId: workspace?.id as string,
      userId: owner?.id as string,
      role: "owner",
    });
    const secondOwner = await captureError(
      db.insert(workspaceMemberships).values({
        workspaceId: workspace?.id as string,
        userId: other?.id as string,
        role: "owner",
      }),
    );
    expect(sqlStateOf(secondOwner)).toBe("23505");
    expect(constraintOf(secondOwner)).toBe("workspace_memberships_single_owner_idx");

    // Non-owner memberships are unaffected by the partial index.
    await db.insert(workspaceMemberships).values({
      workspaceId: workspace?.id as string,
      userId: other?.id as string,
      role: "member",
    });
    expect(
      await db
        .select()
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, workspace?.id as string)),
    ).toHaveLength(2);
  });

  it("cascades deletes of users and workspaces to credentials, sessions and memberships", async () => {
    const db = test.handle.db;
    const suffix = randomUUID();
    const [user] = await db
      .insert(users)
      .values({ email: `cascade-user-${suffix}@example.com` })
      .returning();
    const [workspace] = await db
      .insert(workspaces)
      .values({ name: `Cascade ${suffix}` })
      .returning();

    await db.insert(passwordCredentials).values({
      userId: user?.id as string,
      passwordHash: "scrypt$1$16384$8$1$abc$def",
    });
    await db.insert(sessions).values({
      userId: user?.id as string,
      tokenHash: `cascade-token-${suffix}`,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await db.insert(workspaceMemberships).values({
      workspaceId: workspace?.id as string,
      userId: user?.id as string,
      role: "owner",
    });

    await db.delete(users).where(eq(users.id, user?.id as string));
    expect(
      await db
        .select()
        .from(passwordCredentials)
        .where(eq(passwordCredentials.userId, user?.id as string)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(sessions)
        .where(eq(sessions.userId, user?.id as string)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.userId, user?.id as string)),
    ).toHaveLength(0);

    const [member] = await db
      .insert(users)
      .values({ email: `cascade-member-${suffix}@example.com` })
      .returning();
    await db.insert(workspaceMemberships).values({
      workspaceId: workspace?.id as string,
      userId: member?.id as string,
      role: "member",
    });
    await db.delete(workspaces).where(eq(workspaces.id, workspace?.id as string));
    expect(
      await db
        .select()
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.userId, member?.id as string)),
    ).toHaveLength(0);
  });
});
