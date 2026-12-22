import { createHash, randomBytes } from "node:crypto";
import type { Database } from "@ooorganize/db";
import {
  passwordCredentials,
  sessions,
  users,
  workspaceMemberships,
  workspaces,
} from "@ooorganize/db/schema";
import { and, asc, count, eq, gt, lte, sql } from "drizzle-orm";
import {
  AuthValidationError,
  EmailAlreadyExistsError,
  InvalidCredentialsError,
  SetupAlreadyCompletedError,
  WorkspaceNotFoundError,
} from "./errors.js";
import { hashPassword, normalizeEmail, PASSWORD_MAX_LENGTH, verifyPassword } from "./password.js";

export {
  AuthError,
  type AuthErrorCode,
  AuthValidationError,
  type AuthValidationErrorCode,
  EmailAlreadyExistsError,
  InvalidCredentialsError,
  SetupAlreadyCompletedError,
  WorkspaceNotFoundError,
} from "./errors.js";
export {
  hashPassword,
  normalizeEmail,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  verifyPassword,
} from "./password.js";

export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const NAME_MAX_LENGTH = 200;
const WORKSPACE_NAME_MAX_LENGTH = 100;
const DEFAULT_WORKSPACE_NAME = "My workspace";

export type UserRow = typeof users.$inferSelect;
export type WorkspaceRow = typeof workspaces.$inferSelect;
export type MembershipRow = typeof workspaceMemberships.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
/** Public session fields: token_hash and user_id never leave the auth service. */
export type AuthSession = Pick<SessionRow, "id" | "createdAt" | "lastUsedAt" | "expiresAt">;

export interface SetupState {
  setupRequired: boolean;
  userCount: number;
  workspaceCount: number;
}

export interface SetupOwnerInput {
  email: string;
  name?: string;
  password: string;
  workspaceName?: string;
}

export interface CreateMemberAccountInput {
  workspaceId: string;
  email: string;
  name?: string;
  password: string;
}

export interface SignInInput {
  email: string;
  password: string;
}

export interface SignInOptions {
  now?: Date;
  ttlMs?: number;
}

export interface SessionOptions {
  now?: Date;
}

export interface OwnerSetupResult {
  user: UserRow;
  workspace: WorkspaceRow;
  membership: MembershipRow;
}

export interface MemberAccountResult {
  user: UserRow;
  membership: MembershipRow;
}

export interface SignInResult {
  user: UserRow;
  membership: MembershipRow;
  session: AuthSession;
  token: string;
}

export interface ResolvedSession {
  session: AuthSession;
  user: UserRow;
  membership: MembershipRow;
}

/** Generates a base64url session token with 256 bits of entropy. */
export function createSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Only the SHA-256 hex digest of a session token is ever stored. */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function validateOptionalName(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length > NAME_MAX_LENGTH) {
    throw new AuthValidationError(
      "invalid_name",
      `Name must be at most ${NAME_MAX_LENGTH} characters.`,
    );
  }
  return trimmed.length > 0 ? trimmed : null;
}

function validateWorkspaceName(value: string | undefined): string {
  if (value === undefined) {
    return DEFAULT_WORKSPACE_NAME;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > WORKSPACE_NAME_MAX_LENGTH) {
    throw new AuthValidationError(
      "invalid_workspace_name",
      `Workspace name must be 1-${WORKSPACE_NAME_MAX_LENGTH} characters.`,
    );
  }
  return trimmed;
}

/** A lazily cached valid hash used to equalize sign-in timing on unknown inputs. */
let dummyPasswordHash: string | undefined;
async function verifyDummyPassword(password: string): Promise<void> {
  dummyPasswordHash ??= await hashPassword("timing-equalization-placeholder");
  await verifyPassword(password, dummyPasswordHash);
}

export async function setupState(db: Database): Promise<SetupState> {
  const [userRow] = await db.select({ value: count() }).from(users);
  const [workspaceRow] = await db.select({ value: count() }).from(workspaces);
  const userCount = userRow?.value ?? 0;
  const workspaceCount = workspaceRow?.value ?? 0;
  return { setupRequired: userCount === 0 && workspaceCount === 0, userCount, workspaceCount };
}

export async function isSetupRequired(db: Database): Promise<boolean> {
  return (await setupState(db)).setupRequired;
}

/**
 * Bootstraps the first (and only, in Phase 1) owner, workspace and credential.
 * Validation and scrypt hashing happen before the transaction; conflicts are
 * handled with `onConflictDoNothing().returning()` so the transaction rolls
 * back cleanly instead of swallowing an aborted Postgres transaction.
 */
export async function setupOwner(db: Database, input: SetupOwnerInput): Promise<OwnerSetupResult> {
  const email = normalizeEmail(input.email);
  const name = validateOptionalName(input.name);
  const workspaceName = validateWorkspaceName(input.workspaceName);
  const passwordHash = await hashPassword(input.password);

  return db.transaction(async (tx) => {
    const state = await setupState(tx);
    if (!state.setupRequired) {
      throw new SetupAlreadyCompletedError();
    }

    const [workspace] = await tx.insert(workspaces).values({ name: workspaceName }).returning();
    if (workspace === undefined) {
      throw new SetupAlreadyCompletedError();
    }

    const [user] = await tx.insert(users).values({ email, name }).onConflictDoNothing().returning();
    if (user === undefined) {
      throw new EmailAlreadyExistsError();
    }

    await tx.insert(passwordCredentials).values({ userId: user.id, passwordHash });

    const [membership] = await tx
      .insert(workspaceMemberships)
      .values({ workspaceId: workspace.id, userId: user.id, role: "owner" })
      .onConflictDoNothing()
      .returning();
    if (membership === undefined) {
      // The partial unique owner index lost the concurrent setup race.
      throw new SetupAlreadyCompletedError();
    }

    return { user, workspace, membership };
  });
}

/** Creates a local `member` account in an existing workspace (owner action). */
export async function createMemberAccount(
  db: Database,
  input: CreateMemberAccountInput,
): Promise<MemberAccountResult> {
  const email = normalizeEmail(input.email);
  const name = validateOptionalName(input.name);
  const passwordHash = await hashPassword(input.password);

  return db.transaction(async (tx) => {
    const [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, input.workspaceId));
    if (workspace === undefined) {
      throw new WorkspaceNotFoundError();
    }

    const [user] = await tx.insert(users).values({ email, name }).onConflictDoNothing().returning();
    if (user === undefined) {
      throw new EmailAlreadyExistsError();
    }

    await tx.insert(passwordCredentials).values({ userId: user.id, passwordHash });
    const [membership] = await tx
      .insert(workspaceMemberships)
      .values({ workspaceId: workspace.id, userId: user.id, role: "member" })
      .returning();
    if (membership === undefined) {
      throw new EmailAlreadyExistsError();
    }
    return { user, membership };
  });
}

/**
 * Verifies credentials and opens a session. The plaintext token is returned
 * once; only its SHA-256 digest is stored. All authentication failures produce
 * the same `InvalidCredentialsError`.
 */
export async function signIn(
  db: Database,
  input: SignInInput,
  options?: SignInOptions,
): Promise<SignInResult> {
  let email: string;
  try {
    email = normalizeEmail(input.email);
  } catch (error) {
    if (error instanceof AuthValidationError) {
      throw new InvalidCredentialsError();
    }
    throw error;
  }
  // Treat out-of-range sign-in passwords as invalid credentials, not a
  // validation error, so input length cannot be used as an account oracle.
  if (input.password.length < 1 || input.password.length > PASSWORD_MAX_LENGTH) {
    throw new InvalidCredentialsError();
  }

  const [user] = await db.select().from(users).where(sql`lower(${users.email}) = ${email}`);
  if (user === undefined) {
    await verifyDummyPassword(input.password);
    throw new InvalidCredentialsError();
  }

  const [credential] = await db
    .select()
    .from(passwordCredentials)
    .where(eq(passwordCredentials.userId, user.id));
  if (credential === undefined) {
    await verifyDummyPassword(input.password);
    throw new InvalidCredentialsError();
  }
  if (!(await verifyPassword(input.password, credential.passwordHash))) {
    throw new InvalidCredentialsError();
  }

  // Phase 1 has one workspace; if multiple memberships appear later, callers
  // will need to choose a workspace explicitly. Earliest membership wins here.
  const [membership] = await db
    .select()
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.userId, user.id))
    .orderBy(asc(workspaceMemberships.createdAt), asc(workspaceMemberships.id))
    .limit(1);
  if (membership === undefined) {
    throw new InvalidCredentialsError();
  }

  const now = options?.now ?? new Date();
  const ttlMs = options?.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  const expiresAt = new Date(now.getTime() + ttlMs);
  const token = createSessionToken();
  const [inserted] = await db
    .insert(sessions)
    .values({
      userId: user.id,
      tokenHash: hashSessionToken(token),
      expiresAt,
      createdAt: now,
      lastUsedAt: now,
    })
    .returning({
      id: sessions.id,
      createdAt: sessions.createdAt,
      lastUsedAt: sessions.lastUsedAt,
      expiresAt: sessions.expiresAt,
    });
  if (inserted === undefined) {
    throw new InvalidCredentialsError();
  }
  return { user, membership, session: inserted, token };
}

/** Resolves an active session, touching `last_used_at` at most every 5 minutes. */
export async function resolveSession(
  db: Database,
  token: string,
  options?: SessionOptions,
): Promise<ResolvedSession | null> {
  if (typeof token !== "string" || token.length === 0 || token.length > 512) {
    return null;
  }
  const now = options?.now ?? new Date();
  const tokenHash = hashSessionToken(token);

  const [row] = await db
    .select({ session: sessions, user: users, membership: workspaceMemberships })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .innerJoin(workspaceMemberships, eq(workspaceMemberships.userId, users.id))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now)))
    .orderBy(asc(workspaceMemberships.createdAt), asc(workspaceMemberships.id))
    .limit(1);
  if (row === undefined) {
    return null;
  }

  let lastUsedAt = row.session.lastUsedAt;
  if (now.getTime() - lastUsedAt.getTime() > SESSION_TOUCH_INTERVAL_MS) {
    const [updated] = await db
      .update(sessions)
      .set({ lastUsedAt: now })
      .where(eq(sessions.id, row.session.id))
      .returning({ lastUsedAt: sessions.lastUsedAt });
    if (updated !== undefined) {
      lastUsedAt = updated.lastUsedAt;
    }
  }

  return {
    session: {
      id: row.session.id,
      createdAt: row.session.createdAt,
      lastUsedAt,
      expiresAt: row.session.expiresAt,
    },
    user: row.user,
    membership: row.membership,
  };
}

export async function revokeSession(db: Database, token: string): Promise<boolean> {
  if (typeof token !== "string" || token.length === 0 || token.length > 512) {
    return false;
  }
  const deleted = await db
    .delete(sessions)
    .where(eq(sessions.tokenHash, hashSessionToken(token)))
    .returning({ id: sessions.id });
  return deleted.length > 0;
}

export async function revokeAllSessions(db: Database, userId: string): Promise<number> {
  const deleted = await db
    .delete(sessions)
    .where(eq(sessions.userId, userId))
    .returning({ id: sessions.id });
  return deleted.length;
}

export async function purgeExpiredSessions(
  db: Database,
  options?: SessionOptions,
): Promise<number> {
  const now = options?.now ?? new Date();
  const deleted = await db
    .delete(sessions)
    .where(lte(sessions.expiresAt, now))
    .returning({ id: sessions.id });
  return deleted.length;
}
