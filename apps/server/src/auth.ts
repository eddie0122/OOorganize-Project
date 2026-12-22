import {
  type Action,
  type AuthSession,
  type AuthUser,
  AuthValidationError,
  can,
  createMemberAccount,
  DEFAULT_SESSION_TTL_MS,
  EmailAlreadyExistsError,
  InvalidCredentialsError,
  isSetupRequired,
  isWorkspaceRole,
  type MembershipRow,
  type Resource,
  resolveSession,
  revokeSession,
  SetupAlreadyCompletedError,
  setupOwner,
  signIn,
  type UserRow,
  WorkspaceNotFoundError,
  type WorkspaceRow,
} from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import { workspaces } from "@ooorganize/db/schema";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ApiError } from "./errors.js";

export const SESSION_COOKIE_NAME = "oo_session";

const COOKIE_ATTRIBUTES = "HttpOnly; SameSite=Lax; Path=/";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const INVALID_REQUEST_BODY = "Invalid request body.";
const PERMISSION_DENIED = "You do not have permission to perform this action.";
const CROSS_ORIGIN_DENIED = "Cross-origin request denied.";

/** Resolved session, user and membership attached to every incoming request. */
export interface RequestAuth {
  readonly user: UserRow;
  readonly membership: MembershipRow;
  readonly session: AuthSession;
}

/** {@link RequestAuth} plus the `can()` actor derived from it. */
export type AuthenticatedContext = RequestAuth & { readonly actor: AuthUser };

declare module "fastify" {
  interface FastifyRequest {
    auth: RequestAuth | null;
  }
}

/** Parsed cookie name/value pairs; malformed segments are skipped, first non-empty value wins. */
export type CookieMap = Readonly<Record<string, string>>;

export interface SessionCookieOptions {
  readonly secure?: boolean;
  readonly maxAgeSeconds?: number;
}

export function parseCookies(cookieHeader: unknown): CookieMap {
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  if (typeof cookieHeader !== "string") {
    return result;
  }
  for (const segment of cookieHeader.split(";")) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const separator = trimmed.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (name.length === 0 || value.length === 0 || Object.hasOwn(result, name)) {
      continue;
    }
    result[name] = value;
  }
  return result;
}

/** Reads the session token from a `Cookie` header without decoding or DB access. */
export function readSessionToken(cookieHeader: unknown): string | null {
  const value = parseCookies(cookieHeader)[SESSION_COOKIE_NAME];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function sessionCookieHeader(token: string, options: SessionCookieOptions = {}): string {
  const maxAgeSeconds = options.maxAgeSeconds ?? Math.floor(DEFAULT_SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE_NAME}=${token}; ${COOKIE_ATTRIBUTES}; Max-Age=${maxAgeSeconds}${options.secure === true ? "; Secure" : ""}`;
}

export function clearSessionCookieHeader(options: { readonly secure?: boolean } = {}): string {
  return `${SESSION_COOKIE_NAME}=; ${COOKIE_ATTRIBUTES}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${options.secure === true ? "; Secure" : ""}`;
}

/** Throws `401 unauthorized` when the request has no resolved session. */
export function requireAuth(request: FastifyRequest): AuthenticatedContext {
  const auth = request.auth;
  if (auth === null || auth === undefined) {
    throw new ApiError(401, "unauthorized", "Authentication required.");
  }
  if (!isWorkspaceRole(auth.membership.role)) {
    throw new ApiError(403, "restricted_resource", PERMISSION_DENIED);
  }
  const actor: AuthUser = {
    userId: auth.user.id,
    workspaceId: auth.membership.workspaceId,
    role: auth.membership.role,
  };
  return { user: auth.user, membership: auth.membership, session: auth.session, actor };
}

/** The single server-side permission gate: delegates to core `can()`. */
export function requireCan(
  request: FastifyRequest,
  action: Action,
  resource: Resource,
): AuthenticatedContext {
  const context = requireAuth(request);
  if (!can(context.actor, action, resource)) {
    throw new ApiError(403, "restricted_resource", PERMISSION_DENIED);
  }
  return context;
}

function firstHeaderValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function crossOriginError(): ApiError {
  return new ApiError(403, "restricted_resource", CROSS_ORIGIN_DENIED);
}

/** Synchronous same-origin check for state-changing HTTP methods. */
export function assertSameOrigin(request: FastifyRequest): void {
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return;
  }
  const fetchSite = firstHeaderValue(request.headers["sec-fetch-site"]);
  if (fetchSite?.trim().toLowerCase().includes("cross-site")) {
    throw crossOriginError();
  }
  const originHeader = request.headers.origin;
  if (originHeader === undefined) {
    return;
  }
  const origin = firstHeaderValue(originHeader);
  const host = firstHeaderValue(request.headers.host);
  if (origin === null || host === null) {
    throw crossOriginError();
  }
  const trimmedHost = host.trim().toLowerCase();
  if (origin.trim().length === 0 || trimmedHost.length === 0) {
    throw crossOriginError();
  }
  let url: URL;
  try {
    url = new URL(origin.trim());
  } catch {
    throw crossOriginError();
  }
  if (url.host.toLowerCase() !== trimmedHost) {
    throw crossOriginError();
  }
}

/** Route `onRequest` hook wrapper around {@link assertSameOrigin}. */
export async function sameOriginGuard(request: FastifyRequest): Promise<void> {
  assertSameOrigin(request);
}

const setupBodySchema = z.object({
  email: z.string(),
  name: z.string().optional(),
  password: z.string(),
  workspaceName: z.string().optional(),
});

const signInBodySchema = z.object({
  email: z.string(),
  password: z.string(),
});

const memberBodySchema = z.object({
  email: z.string(),
  name: z.string().optional(),
  password: z.string(),
});

function mapAuthError(error: unknown): never {
  if (error instanceof AuthValidationError) {
    throw new ApiError(400, "validation_error", error.message);
  }
  if (error instanceof InvalidCredentialsError) {
    throw new ApiError(401, "unauthorized", "Invalid email or password.");
  }
  if (error instanceof SetupAlreadyCompletedError) {
    throw new ApiError(409, "conflict_error", "Setup has already been completed.");
  }
  if (error instanceof EmailAlreadyExistsError) {
    throw new ApiError(409, "conflict_error", "An account with this email already exists.");
  }
  if (error instanceof WorkspaceNotFoundError) {
    throw new ApiError(404, "object_not_found", "Workspace not found.");
  }
  throw error;
}

async function withAuthErrors<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    return mapAuthError(error);
  }
}

function serializeUser(user: UserRow): {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
} {
  return { id: user.id, email: user.email, name: user.name, avatarUrl: user.avatarUrl };
}

function serializeWorkspace(workspace: Pick<WorkspaceRow, "id" | "name">): {
  id: string;
  name: string;
} {
  return { id: workspace.id, name: workspace.name };
}

function serializeMembership(membership: MembershipRow): {
  workspaceId: string;
  role: string;
} {
  return { workspaceId: membership.workspaceId, role: membership.role };
}

/** Registers the request auth hook and all `/api/auth/...` routes unconditionally. */
export function registerAuth(app: FastifyInstance, database: Database): void {
  app.decorateRequest("auth", null);

  app.addHook("onRequest", async (request) => {
    const token = readSessionToken(request.headers.cookie);
    if (token === null) {
      request.auth = null;
      return;
    }
    try {
      const resolved = await resolveSession(database, token);
      request.auth =
        resolved === null
          ? null
          : {
              user: resolved.user,
              membership: resolved.membership,
              session: resolved.session,
            };
    } catch {
      // Never log cookie/token/error details; unrelated requests must keep working.
      request.auth = null;
      request.log.warn("Session lookup failed");
    }
  });

  app.get("/api/auth/status", async () => ({
    setupRequired: await isSetupRequired(database),
  }));

  app.get("/api/auth/me", async (request) => {
    const auth = requireAuth(request);
    requireCan(request, "workspace.read", {
      type: "workspace",
      workspaceId: auth.actor.workspaceId,
    });
    const workspace = await withAuthErrors(async () => {
      const [row] = await database
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .where(eq(workspaces.id, auth.membership.workspaceId))
        .limit(1);
      if (row === undefined) {
        throw new WorkspaceNotFoundError();
      }
      return row;
    });
    return {
      user: serializeUser(auth.user),
      workspace: serializeWorkspace(workspace),
      membership: serializeMembership(auth.membership),
    };
  });

  app.post("/api/auth/setup", { onRequest: sameOriginGuard }, async (request, reply) => {
    const parsed = setupBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(400, "validation_error", INVALID_REQUEST_BODY);
    }
    return withAuthErrors(async () => {
      const email = parsed.data.email;
      const password = parsed.data.password;
      const input = {
        email,
        password,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.workspaceName !== undefined
          ? { workspaceName: parsed.data.workspaceName }
          : {}),
      };
      const result = await setupOwner(database, input);
      const signedIn = await signIn(database, { email, password });
      reply.header(
        "set-cookie",
        sessionCookieHeader(signedIn.token, { secure: request.protocol === "https" }),
      );
      reply.code(201);
      return {
        user: serializeUser(result.user),
        workspace: serializeWorkspace(result.workspace),
        membership: serializeMembership(result.membership),
      };
    });
  });

  app.post("/api/auth/sign-in", { onRequest: sameOriginGuard }, async (request, reply) => {
    const parsed = signInBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(400, "validation_error", INVALID_REQUEST_BODY);
    }
    return withAuthErrors(async () => {
      const signedIn = await signIn(database, {
        email: parsed.data.email,
        password: parsed.data.password,
      });
      const workspace = await database
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .where(eq(workspaces.id, signedIn.membership.workspaceId))
        .limit(1)
        .then((rows) => rows[0]);
      if (workspace === undefined) {
        await revokeSession(database, signedIn.token).catch(() => false);
        throw new WorkspaceNotFoundError();
      }
      reply.header(
        "set-cookie",
        sessionCookieHeader(signedIn.token, { secure: request.protocol === "https" }),
      );
      return {
        user: serializeUser(signedIn.user),
        workspace: serializeWorkspace(workspace),
        membership: serializeMembership(signedIn.membership),
      };
    });
  });

  app.post("/api/auth/sign-out", { onRequest: sameOriginGuard }, async (request, reply) => {
    const token = readSessionToken(request.headers.cookie);
    if (token !== null) {
      try {
        await revokeSession(database, token);
      } catch {
        // Best-effort revocation: still clear the cookie and answer `{ ok: true }`.
        request.log.warn("Session revocation failed");
      }
    }
    reply.header("set-cookie", clearSessionCookieHeader({ secure: request.protocol === "https" }));
    return { ok: true };
  });

  app.post("/api/auth/accounts", { onRequest: sameOriginGuard }, async (request, reply) => {
    const auth = requireAuth(request);
    requireCan(request, "workspace.manage_members", {
      type: "workspace",
      workspaceId: auth.actor.workspaceId,
    });
    const parsed = memberBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(400, "validation_error", INVALID_REQUEST_BODY);
    }
    return withAuthErrors(async () => {
      const result = await createMemberAccount(database, {
        workspaceId: auth.actor.workspaceId,
        email: parsed.data.email,
        password: parsed.data.password,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      });
      reply.code(201);
      return {
        user: serializeUser(result.user),
        membership: serializeMembership(result.membership),
      };
    });
  });
}
