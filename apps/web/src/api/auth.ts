/**
 * Client for the internal `/api/auth/*` routes. Every request is a
 * same-origin cookie request; no tokens are ever read or written by JS.
 * Responses are validated before use and failures become {@link AuthApiError}
 * with fixed safe messages (or the server's standard error message).
 */

export interface AuthUser {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly avatarUrl: string | null;
}

export interface AuthWorkspace {
  readonly id: string;
  readonly name: string;
}

export type WorkspaceRole = "owner" | "member";

export interface AuthMembership {
  readonly workspaceId: string;
  readonly role: WorkspaceRole;
}

export interface SessionInfo {
  readonly user: AuthUser;
  readonly workspace: AuthWorkspace;
  readonly membership: AuthMembership;
}

export interface AuthStatus {
  readonly setupRequired: boolean;
}

export interface SetupInput {
  readonly email: string;
  readonly name?: string;
  readonly password: string;
  readonly workspaceName?: string;
}

export interface SignInInput {
  readonly email: string;
  readonly password: string;
}

export interface CreateAccountInput {
  readonly email: string;
  readonly name?: string;
  readonly password: string;
}

export interface CreatedAccount {
  readonly user: AuthUser;
  readonly membership: AuthMembership;
}

export type AuthApiErrorKind = "http" | "network" | "invalid-response";

export interface AuthApiErrorOptions {
  readonly status?: number | null;
  readonly code?: string;
  readonly requestId?: string;
}

/** A safe, typed auth failure. Messages never contain raw exception text or request bodies. */
export class AuthApiError extends Error {
  readonly kind: AuthApiErrorKind;
  readonly status: number | null;
  readonly code: string;
  readonly requestId?: string;

  constructor(kind: AuthApiErrorKind, message: string, options: AuthApiErrorOptions = {}) {
    super(message);
    this.name = "AuthApiError";
    this.kind = kind;
    this.status = options.status ?? null;
    this.code = options.code ?? kind;
    if (options.requestId !== undefined) {
      this.requestId = options.requestId;
    }
  }
}

const NETWORK_ERROR_MESSAGE = "Could not reach the server. Check your connection and try again.";
const INVALID_RESPONSE_MESSAGE = "The server returned an unexpected response.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseRole(value: unknown): WorkspaceRole | null {
  return value === "owner" || value === "member" ? value : null;
}

function parseUser(value: unknown): AuthUser | null {
  if (!isRecord(value)) return null;
  const { id, email, name, avatarUrl } = value;
  if (typeof id !== "string" || typeof email !== "string") return null;
  if (!(name === null || typeof name === "string")) return null;
  if (!(avatarUrl === null || typeof avatarUrl === "string")) return null;
  return { id, email, name, avatarUrl };
}

function parseWorkspace(value: unknown): AuthWorkspace | null {
  if (!isRecord(value)) return null;
  const { id, name } = value;
  if (typeof id !== "string" || typeof name !== "string") return null;
  return { id, name };
}

function parseMembership(value: unknown): AuthMembership | null {
  if (!isRecord(value)) return null;
  const { workspaceId, role } = value;
  const parsedRole = parseRole(role);
  if (typeof workspaceId !== "string" || parsedRole === null) return null;
  return { workspaceId, role: parsedRole };
}

function parseSession(value: unknown): SessionInfo | null {
  if (!isRecord(value)) return null;
  const user = parseUser(value.user);
  const workspace = parseWorkspace(value.workspace);
  const membership = parseMembership(value.membership);
  if (user === null || workspace === null || membership === null) return null;
  return { user, workspace, membership };
}

function parseCreatedAccount(value: unknown): CreatedAccount | null {
  if (!isRecord(value)) return null;
  const user = parseUser(value.user);
  const membership = parseMembership(value.membership);
  if (user === null || membership === null) return null;
  return { user, membership };
}

interface ParsedErrorBody {
  readonly code: string;
  readonly message: string;
  readonly requestId: string;
}

function parseErrorBody(value: unknown): ParsedErrorBody | null {
  if (!isRecord(value)) return null;
  if (value.object !== "error") return null;
  if (typeof value.status !== "number") return null;
  if (typeof value.code !== "string" || value.code.length === 0) return null;
  if (typeof value.message !== "string" || value.message.length === 0) return null;
  if (typeof value.request_id !== "string") return null;
  return { code: value.code, message: value.message, requestId: value.request_id };
}

type JsonRead = { readonly ok: true; readonly body: unknown } | { readonly ok: false };

async function readJson(response: Response): Promise<JsonRead> {
  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false };
  }
}

interface RequestOptions {
  readonly method?: "GET" | "POST";
  readonly body?: Record<string, string>;
  readonly signal?: AbortSignal;
}

function withSignal(options: RequestOptions, signal: AbortSignal | undefined): RequestOptions {
  return signal === undefined ? options : { ...options, signal };
}

async function sendRequest(path: string, options: RequestOptions = {}): Promise<Response> {
  const { method = "GET", body, signal } = options;
  const headers: Record<string, string> = { accept: "application/json" };
  const init: RequestInit = { method, credentials: "same-origin", headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  if (signal !== undefined) {
    init.signal = signal;
  }
  try {
    return await fetch(path, init);
  } catch {
    throw new AuthApiError("network", NETWORK_ERROR_MESSAGE, {
      status: null,
      code: "network_error",
    });
  }
}

function invalidResponse(status: number | null): AuthApiError {
  return new AuthApiError("invalid-response", INVALID_RESPONSE_MESSAGE, {
    status,
    code: "invalid_response",
  });
}

async function httpErrorFromResponse(response: Response): Promise<AuthApiError> {
  const json = await readJson(response);
  if (json.ok) {
    const parsed = parseErrorBody(json.body);
    if (parsed !== null) {
      return new AuthApiError("http", parsed.message, {
        status: response.status,
        code: parsed.code,
        requestId: parsed.requestId,
      });
    }
  }
  return new AuthApiError("http", `The request failed with status ${response.status}.`, {
    status: response.status,
    code: "http_error",
  });
}

function optionalField(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** `GET /api/auth/status` — whether first-run owner setup is still required. */
export async function fetchAuthStatus(signal?: AbortSignal): Promise<AuthStatus> {
  const response = await sendRequest("/api/auth/status", withSignal({ method: "GET" }, signal));
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  if (!json.ok || !isRecord(json.body) || typeof json.body.setupRequired !== "boolean") {
    throw invalidResponse(response.status);
  }
  return { setupRequired: json.body.setupRequired };
}

/**
 * `GET /api/auth/me` — the current session, or `null` when the server answers
 * 401. Any other failure throws so callers can tell an outage from signed-out.
 */
export async function fetchMe(signal?: AbortSignal): Promise<SessionInfo | null> {
  const response = await sendRequest("/api/auth/me", withSignal({ method: "GET" }, signal));
  if (response.status === 401) return null;
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const session = json.ok ? parseSession(json.body) : null;
  if (session === null) throw invalidResponse(response.status);
  return session;
}

/** `POST /api/auth/setup` — creates the first owner and signs them in. */
export async function setupOwner(input: SetupInput, signal?: AbortSignal): Promise<SessionInfo> {
  const body: Record<string, string> = { email: input.email, password: input.password };
  const name = optionalField(input.name);
  if (name !== undefined) body.name = name;
  const workspaceName = optionalField(input.workspaceName);
  if (workspaceName !== undefined) body.workspaceName = workspaceName;
  const response = await sendRequest(
    "/api/auth/setup",
    withSignal({ method: "POST", body }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const session = json.ok ? parseSession(json.body) : null;
  if (session === null) throw invalidResponse(response.status);
  return session;
}

/** `POST /api/auth/sign-in` — signs in with email and password. */
export async function signIn(input: SignInInput, signal?: AbortSignal): Promise<SessionInfo> {
  const response = await sendRequest(
    "/api/auth/sign-in",
    withSignal({ method: "POST", body: { email: input.email, password: input.password } }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const session = json.ok ? parseSession(json.body) : null;
  if (session === null) throw invalidResponse(response.status);
  return session;
}

/** `POST /api/auth/sign-out` — revokes the session and clears the cookie. */
export async function signOut(signal?: AbortSignal): Promise<void> {
  const response = await sendRequest(
    "/api/auth/sign-out",
    withSignal({ method: "POST", body: {} }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  if (!json.ok || !isRecord(json.body) || json.body.ok !== true) {
    throw invalidResponse(response.status);
  }
}

/** `POST /api/auth/accounts` — owner-only creation of a member account. */
export async function createAccount(
  input: CreateAccountInput,
  signal?: AbortSignal,
): Promise<CreatedAccount> {
  const body: Record<string, string> = { email: input.email, password: input.password };
  const name = optionalField(input.name);
  if (name !== undefined) body.name = name;
  const response = await sendRequest(
    "/api/auth/accounts",
    withSignal({ method: "POST", body }, signal),
  );
  if (!response.ok) throw await httpErrorFromResponse(response);
  const json = await readJson(response);
  const account = json.ok ? parseCreatedAccount(json.body) : null;
  if (account === null) throw invalidResponse(response.status);
  return account;
}
