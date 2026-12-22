import { type AuthUser, can, newId, type PageSummary } from "@ooorganize/core";
import { sessions } from "@ooorganize/db/schema";
import {
  MetadataBroadcaster,
  type PageEvent,
  type PageEventType,
  SESSION_COOKIE_NAME,
} from "@ooorganize/server";
import { afterEach, describe, expect, it } from "vitest";
import type { AppFixture, AppFixtureOptions } from "./helpers.js";
import { createAppFixture, UUID_V4_PATTERN } from "./helpers.js";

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

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: overrides.userId ?? newId(),
    workspaceId: overrides.workspaceId ?? "workspace-a",
    role: overrides.role ?? "member",
  };
}

function makePage(workspaceId: string, overrides: Partial<PageSummary> = {}): PageSummary {
  const now = new Date("2026-12-23T00:00:00.000Z");
  return {
    id: newId(),
    workspaceId,
    parentType: "workspace",
    parentId: null,
    position: "a0",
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
  };
}

function makeEvent(type: PageEventType, page: PageSummary): PageEvent {
  return { type, page };
}

describe("MetadataBroadcaster", () => {
  it("delivers published events to matching workspace subscribers and reports counts", () => {
    const broadcaster = new MetadataBroadcaster();
    const workspaceId = "workspace-a";
    const received: PageEvent[] = [];
    const unsubscribe = broadcaster.subscribe(workspaceId, makeUser({ workspaceId }), (event) =>
      received.push(event),
    );
    expect(broadcaster.subscriberCount()).toBe(1);
    expect(broadcaster.subscriberCount(workspaceId)).toBe(1);
    expect(broadcaster.subscriberCount("workspace-b")).toBe(0);

    const event = makeEvent("page.created", makePage(workspaceId));
    broadcaster.publish(workspaceId, event);
    expect(received).toEqual([event]);

    unsubscribe();
    expect(broadcaster.subscriberCount()).toBe(0);
    expect(broadcaster.subscriberCount(workspaceId)).toBe(0);
  });

  it("returns an idempotent unsubscribe that removes only its subscriber without calling onClose", () => {
    const broadcaster = new MetadataBroadcaster();
    const workspaceId = "workspace-a";
    const firstEvents: PageEvent[] = [];
    const secondEvents: PageEvent[] = [];
    let closedCount = 0;
    const firstUnsubscribe = broadcaster.subscribe(
      workspaceId,
      makeUser({ workspaceId }),
      (event) => firstEvents.push(event),
      () => {
        closedCount += 1;
      },
    );
    broadcaster.subscribe(
      workspaceId,
      makeUser({ workspaceId }),
      (event) => secondEvents.push(event),
      () => {
        closedCount += 1;
      },
    );
    expect(broadcaster.subscriberCount(workspaceId)).toBe(2);

    firstUnsubscribe();
    firstUnsubscribe();
    expect(closedCount).toBe(0);
    expect(broadcaster.subscriberCount(workspaceId)).toBe(1);
    expect(broadcaster.subscriberCount()).toBe(1);

    const event = makeEvent("page.updated", makePage(workspaceId));
    broadcaster.publish(workspaceId, event);
    expect(firstEvents).toEqual([]);
    expect(secondEvents).toEqual([event]);
    expect(closedCount).toBe(0);
  });

  it("groups subscribers per workspace and ignores mismatched event workspaces", () => {
    const broadcaster = new MetadataBroadcaster();
    const workspaceA = "workspace-a";
    const workspaceB = "workspace-b";
    const eventsA: PageEvent[] = [];
    const eventsB: PageEvent[] = [];
    broadcaster.subscribe(workspaceA, makeUser({ workspaceId: workspaceA }), (event) =>
      eventsA.push(event),
    );
    broadcaster.subscribe(workspaceB, makeUser({ workspaceId: workspaceB }), (event) =>
      eventsB.push(event),
    );

    const eventA = makeEvent("page.created", makePage(workspaceA));
    broadcaster.publish(workspaceA, eventA);
    expect(eventsA).toEqual([eventA]);
    expect(eventsB).toEqual([]);

    broadcaster.publish(workspaceA, makeEvent("page.created", makePage(workspaceB)));
    broadcaster.publish(workspaceB, makeEvent("page.created", makePage(workspaceA)));
    broadcaster.publish("", eventA);
    broadcaster.publish("workspace-missing", eventA);
    expect(eventsA).toEqual([eventA]);
    expect(eventsB).toEqual([]);
  });

  it("rejects mismatched or invalid actors on subscribe and skips disallowed actors on publish", () => {
    const broadcaster = new MetadataBroadcaster();
    const workspaceId = "workspace-a";
    const received: PageEvent[] = [];
    const actor = { userId: newId(), workspaceId, role: "member" as const };
    const unsubscribe = broadcaster.subscribe(workspaceId, actor, (event) => received.push(event));

    const rejectedMismatch = broadcaster.subscribe(
      workspaceId,
      makeUser({ workspaceId: "workspace-b" }),
      () => {},
    );
    rejectedMismatch();
    expect(broadcaster.subscriberCount()).toBe(1);

    const invalidActors = [
      { userId: "", workspaceId, role: "member" as const },
      { userId: newId(), workspaceId, role: "admin" as unknown as "owner" },
      null as unknown as AuthUser,
    ];
    for (const invalid of invalidActors) {
      broadcaster.subscribe(workspaceId, invalid, () => {});
    }
    broadcaster.subscribe("", makeUser({ workspaceId: "" }), () => {});
    expect(broadcaster.subscriberCount()).toBe(1);

    // Trashed-page events still delegate to can(): members can read trashed pages.
    const trashedEvent = makeEvent("page.updated", makePage(workspaceId, { inTrash: true }));
    expect(can(actor, "page.read", { type: "page", workspaceId, inTrash: true })).toBe(true);
    broadcaster.publish(workspaceId, trashedEvent);
    expect(received).toEqual([trashedEvent]);

    // A subscriber whose actor no longer passes can() is skipped without throwing.
    actor.workspaceId = "workspace-b";
    broadcaster.publish(workspaceId, makeEvent("page.updated", makePage(workspaceId)));
    expect(received).toEqual([trashedEvent]);

    unsubscribe();
    expect(broadcaster.subscriberCount()).toBe(0);
  });

  it("removes a throwing subscriber, calls its onClose and keeps delivering to others", () => {
    const broadcaster = new MetadataBroadcaster();
    const workspaceId = "workspace-a";
    const healthy: PageEvent[] = [];
    let failingClosed = 0;
    broadcaster.subscribe(
      workspaceId,
      makeUser({ workspaceId }),
      () => {
        throw new Error("send failed");
      },
      () => {
        failingClosed += 1;
      },
    );
    broadcaster.subscribe(workspaceId, makeUser({ workspaceId }), (event) => healthy.push(event));

    const first = makeEvent("page.created", makePage(workspaceId));
    expect(() => broadcaster.publish(workspaceId, first)).not.toThrow();
    expect(failingClosed).toBe(1);
    expect(healthy).toEqual([first]);
    expect(broadcaster.subscriberCount(workspaceId)).toBe(1);

    const second = makeEvent("page.updated", makePage(workspaceId));
    broadcaster.publish(workspaceId, second);
    expect(failingClosed).toBe(1);
    expect(healthy).toEqual([first, second]);
  });

  it("swallows onClose failures on send failure and forced close", () => {
    const broadcaster = new MetadataBroadcaster();
    const workspaceId = "workspace-a";
    const healthy: PageEvent[] = [];
    broadcaster.subscribe(
      workspaceId,
      makeUser({ workspaceId }),
      () => {
        throw new Error("send failed");
      },
      () => {
        throw new Error("close failed");
      },
    );
    broadcaster.subscribe(workspaceId, makeUser({ workspaceId }), (event) => healthy.push(event));

    const event = makeEvent("page.moved", makePage(workspaceId));
    expect(() => broadcaster.publish(workspaceId, event)).not.toThrow();
    expect(healthy).toEqual([event]);

    broadcaster.subscribe(
      workspaceId,
      makeUser({ workspaceId }),
      () => {},
      () => {
        throw new Error("close failed");
      },
    );
    expect(() => broadcaster.close()).not.toThrow();
    expect(broadcaster.subscriberCount()).toBe(0);
  });

  it("relays trash, restore and delete events with page.read scoping and isolates failures", () => {
    const eventTypes: readonly PageEventType[] = ["page.trashed", "page.restored", "page.deleted"];
    expect(eventTypes).toHaveLength(3);

    const broadcaster = new MetadataBroadcaster();
    const workspaceId = "workspace-a";
    const memberEvents: PageEvent[] = [];
    const ownerEvents: PageEvent[] = [];
    const healthyEvents: PageEvent[] = [];
    let failingClosed = 0;
    broadcaster.subscribe(workspaceId, makeUser({ workspaceId, role: "member" }), (event) =>
      memberEvents.push(event),
    );
    broadcaster.subscribe(workspaceId, makeUser({ workspaceId, role: "owner" }), (event) =>
      ownerEvents.push(event),
    );
    broadcaster.subscribe(
      workspaceId,
      makeUser({ workspaceId, role: "member" }),
      () => {
        throw new Error("send failed");
      },
      () => {
        failingClosed += 1;
      },
    );
    broadcaster.subscribe(workspaceId, makeUser({ workspaceId, role: "member" }), (event) =>
      healthyEvents.push(event),
    );
    const crossEvents: PageEvent[] = [];
    broadcaster.subscribe(
      workspaceId,
      makeUser({ workspaceId: "workspace-b", role: "member" }),
      (event) => crossEvents.push(event),
    );

    const trashedPage = makePage(workspaceId, {
      inTrash: true,
      trashedAt: new Date("2026-12-23T01:00:00.000Z"),
    });
    const activePage = makePage(workspaceId);
    const events: readonly PageEvent[] = [
      makeEvent("page.trashed", trashedPage),
      makeEvent("page.restored", activePage),
      makeEvent("page.deleted", trashedPage),
    ];
    for (const event of events) {
      broadcaster.publish(workspaceId, event);
    }

    expect(memberEvents).toEqual(events);
    expect(ownerEvents).toEqual(events);
    expect(healthyEvents).toEqual(events);
    expect(crossEvents).toEqual([]);
    expect(failingClosed).toBe(1);
  });

  it("closes idempotently, notifies every subscriber and blocks later subscribe and publish", () => {
    const broadcaster = new MetadataBroadcaster();
    const workspaceA = "workspace-a";
    const workspaceB = "workspace-b";
    const received: PageEvent[] = [];
    let closed = 0;
    broadcaster.subscribe(
      workspaceA,
      makeUser({ workspaceId: workspaceA }),
      (event) => received.push(event),
      () => {
        closed += 1;
      },
    );
    broadcaster.subscribe(
      workspaceB,
      makeUser({ workspaceId: workspaceB }),
      (event) => received.push(event),
      () => {
        closed += 1;
      },
    );
    expect(broadcaster.subscriberCount()).toBe(2);

    broadcaster.close();
    broadcaster.close();
    expect(closed).toBe(2);
    expect(broadcaster.subscriberCount()).toBe(0);
    expect(broadcaster.subscriberCount(workspaceA)).toBe(0);

    const noop = broadcaster.subscribe(workspaceA, makeUser({ workspaceId: workspaceA }), (event) =>
      received.push(event),
    );
    noop();
    expect(broadcaster.subscriberCount()).toBe(0);
    broadcaster.publish(workspaceA, makeEvent("page.created", makePage(workspaceA)));
    expect(received).toEqual([]);
  });
});

interface JsonResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
  readonly json: unknown;
}

interface PageJson {
  readonly id: string;
  readonly workspaceId: string;
  readonly parentType: string;
  readonly parentId: string | null;
  readonly position: string;
  readonly title: unknown;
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

interface PageEventJson {
  readonly type: string;
  readonly page: PageJson;
}

interface SseEvent {
  readonly event: string;
  readonly data: string;
  readonly json: unknown;
}

interface Waiter {
  readonly resolve: (event: SseEvent) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function parseSseBlock(block: string): SseEvent | undefined {
  let eventName = "message";
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    let value = separator === -1 ? "" : line.slice(separator + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) {
    return undefined;
  }
  const data = dataLines.join("\n");
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    json = undefined;
  }
  return { event: eventName, data, json };
}

class SseConnection {
  readonly response: Response;
  private readonly controller: AbortController;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private readonly queue: SseEvent[] = [];
  private readonly waiters: Waiter[] = [];
  private buffer = "";
  private closed = false;
  private streamDone = false;

  constructor(response: Response, controller: AbortController) {
    this.response = response;
    this.controller = controller;
    if (response.body === null) {
      throw new Error("SSE response has no body");
    }
    this.reader = response.body.getReader();
    void this.readLoop();
  }

  private async readLoop(): Promise<void> {
    try {
      for (;;) {
        const { done, value } = await this.reader.read();
        if (done) {
          break;
        }
        this.buffer += this.decoder.decode(value, { stream: true });
        this.drainBuffer();
      }
    } catch {
      // Abort and network errors both mean the stream ended.
    } finally {
      this.streamDone = true;
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("SSE stream ended"));
      }
    }
  }

  private drainBuffer(): void {
    for (;;) {
      const boundary = this.buffer.indexOf("\n\n");
      if (boundary === -1) {
        return;
      }
      const block = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const event = parseSseBlock(block);
      if (event !== undefined) {
        this.deliver(event);
      }
    }
  }

  private deliver(event: SseEvent): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    } else {
      this.queue.push(event);
    }
  }

  nextEvent(timeoutMs = 5000): Promise<SseEvent> {
    const queued = this.queue.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    if (this.streamDone) {
      return Promise.reject(new Error("SSE stream ended"));
    }
    return new Promise<SseEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((candidate) => candidate.timer === timer);
        if (index !== -1) {
          this.waiters.splice(index, 1);
        }
        reject(new Error("Timed out waiting for SSE event"));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.controller.abort();
    } catch {
      // Already aborted.
    }
    try {
      await this.reader.cancel();
    } catch {
      // Cancelling an aborted or closed stream is harmless.
    }
    try {
      this.reader.releaseLock();
    } catch {
      // A pending read can keep the lock until it settles.
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function waitFor<T>(
  check: () => T | undefined,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await delay(25);
  }
}

function expectNoSecrets(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    if (secret.length > 0) {
      expect(text).not.toContain(secret);
    }
  }
  expect(text).not.toContain("scrypt$");
  expect(text).not.toContain('"state":');
  expect(text).not.toContain('"documents":');
  expect(text).not.toContain('"blocks":');
  const lower = text.toLowerCase();
  expect(lower).not.toContain("password");
  expect(lower).not.toContain("token_hash");
  expect(lower).not.toContain("tokenhash");
  expect(lower).not.toContain("password_hash");
  expect(lower).not.toContain("passwordhash");
  expect(lower).not.toContain("oo_session");
  expect(lower).not.toContain("cookie");
  expect(lower).not.toContain("sqlstate");
  expect(lower).not.toContain("syntax error");
  expect(lower).not.toContain("stack trace");
  expect(lower).not.toContain("node_modules");
}

function expectStandardError(
  response: Pick<JsonResponse, "status" | "json">,
  status: number,
  code: string,
  message?: string,
): void {
  expect(response.status).toBe(status);
  const body = response.json as Record<string, unknown>;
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
}

function parsePageResponse(response: JsonResponse): PageJson {
  const body = response.json as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(["page"]);
  return body.page as PageJson;
}

function parseEvent(event: SseEvent): PageEventJson {
  const json = event.json as PageEventJson;
  expect(Object.keys(json).sort()).toEqual(["page", "type"]);
  return json;
}

async function apiRequest(
  baseURL: string,
  method: string,
  path: string,
  options: {
    readonly token?: string;
    readonly body?: unknown;
    readonly origin?: string | null;
  } = {},
): Promise<JsonResponse> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) {
    headers.cookie = `${SESSION_COOKIE_NAME}=${options.token}`;
  }
  if (options.origin !== null) {
    headers.origin = options.origin ?? baseURL;
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(`${baseURL}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const body = await response.text();
  let json: unknown;
  try {
    json = body.length > 0 ? JSON.parse(body) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, body, json };
}

function sessionTokenFromResponse(response: Response): string {
  const setCookie = response.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  const token = setCookie?.match(/(?:^|;\s*)oo_session=([^;]*)/)?.[1];
  expect(token).toBeTruthy();
  return token as string;
}

async function createOwner(baseURL: string): Promise<{
  readonly token: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly email: string;
  readonly password: string;
}> {
  const email = `owner-${newId()}@example.com`;
  const password = "correct-horse-battery-staple";
  const response = await fetch(`${baseURL}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseURL },
    body: JSON.stringify({ email, name: "Owner", password, workspaceName: "Acme" }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as {
    user: { id: string };
    membership: { workspaceId: string };
  };
  return {
    token: sessionTokenFromResponse(response),
    userId: body.user.id,
    workspaceId: body.membership.workspaceId,
    email,
    password,
  };
}

async function createMember(
  baseURL: string,
  ownerToken: string,
): Promise<{ readonly token: string; readonly email: string; readonly password: string }> {
  const email = `member-${newId()}@example.com`;
  const password = "member-secret-password";
  const created = await fetch(`${baseURL}/api/auth/accounts`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseURL,
      cookie: `${SESSION_COOKIE_NAME}=${ownerToken}`,
    },
    body: JSON.stringify({ email, name: "Member", password }),
  });
  expect(created.status).toBe(201);
  const signIn = await fetch(`${baseURL}/api/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseURL },
    body: JSON.stringify({ email, password }),
  });
  expect(signIn.status).toBe(200);
  return { token: sessionTokenFromResponse(signIn), email, password };
}

interface Env {
  readonly fixture: AppFixture;
  readonly baseURL: string;
}

describe("events route", () => {
  const activeEnvs: Env[] = [];
  const activeClients: SseConnection[] = [];

  afterEach(async () => {
    for (const client of activeClients.splice(0)) {
      await client.close();
    }
    for (const env of activeEnvs.splice(0)) {
      await env.fixture.cleanup();
    }
  });

  async function startEnv(options: AppFixtureOptions = {}): Promise<Env> {
    const fixture = await createAppFixture(options);
    await fixture.database.migrate();
    await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const address = fixture.app.server.address();
    if (address === null || typeof address === "string") {
      await fixture.cleanup();
      throw new Error("Expected a TCP address");
    }
    const env: Env = { fixture, baseURL: `http://127.0.0.1:${address.port}` };
    activeEnvs.push(env);
    return env;
  }

  async function openSse(baseURL: string, token: string): Promise<SseConnection> {
    const controller = new AbortController();
    const response = await fetch(`${baseURL}/api/events`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` },
      signal: controller.signal,
    });
    if (response.status !== 200) {
      await response.text().catch(() => "");
      controller.abort();
      throw new Error(`Expected 200 SSE response, got ${response.status}`);
    }
    const connection = new SseConnection(response, controller);
    activeClients.push(connection);
    return connection;
  }

  async function expectReady(connection: SseConnection): Promise<void> {
    const ready = await connection.nextEvent();
    expect(ready.event).toBe("ready");
    expect(ready.data).toBe("{}");
    expect(ready.json).toEqual({});
  }

  it("rejects unauthenticated and invalid or expired sessions and streams SSE headers plus ready", async () => {
    const env = await startEnv();
    const anonymous = await apiRequest(env.baseURL, "GET", "/api/events", { origin: null });
    expectStandardError(anonymous, 401, "unauthorized", "Authentication required.");
    expectNoSecrets(anonymous.body, []);

    const bogus = await apiRequest(env.baseURL, "GET", "/api/events", {
      token: "not-a-real-session-token",
      origin: null,
    });
    expectStandardError(bogus, 401, "unauthorized", "Authentication required.");

    const owner = await createOwner(env.baseURL);
    const sse = await openSse(env.baseURL, owner.token);
    expect(sse.response.status).toBe(200);
    const contentType = sse.response.headers.get("content-type") ?? "";
    expect(contentType.startsWith("text/event-stream")).toBe(true);
    const cacheControl = (sse.response.headers.get("cache-control") ?? "").toLowerCase();
    expect(cacheControl).toContain("no-cache");
    expect(cacheControl).toContain("no-transform");
    expect(sse.response.headers.get("x-accel-buffering")).toBe("no");
    expect(sse.response.headers.get("connection")).toBe("keep-alive");
    await expectReady(sse);
    await sse.close();

    await env.fixture.database.db
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 60_000) });
    const expired = await apiRequest(env.baseURL, "GET", "/api/events", {
      token: owner.token,
      origin: null,
    });
    expectStandardError(expired, 401, "unauthorized", "Authentication required.");
    expectNoSecrets(expired.body, [owner.token, owner.password]);
  }, 15_000);

  it("relays create, update and move events matching route responses", async () => {
    const env = await startEnv();
    const owner = await createOwner(env.baseURL);
    const sse = await openSse(env.baseURL, owner.token);
    await expectReady(sse);

    const createdResponse = await apiRequest(env.baseURL, "POST", "/api/pages", {
      token: owner.token,
      body: { title: "Root" },
    });
    expect(createdResponse.status).toBe(201);
    const createdPage = parsePageResponse(createdResponse);
    expect(Object.keys(createdPage).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    const createdEvent = await sse.nextEvent();
    expect(createdEvent.event).toBe("page.created");
    expect(parseEvent(createdEvent)).toEqual({ type: "page.created", page: createdPage });
    expectNoSecrets(createdEvent.data, [owner.token, owner.password]);
    expectNoSecrets(createdResponse.body, [owner.token, owner.password]);

    const updateResponse = await apiRequest(env.baseURL, "PATCH", `/api/pages/${createdPage.id}`, {
      token: owner.token,
      body: {
        title: "Renamed",
        icon: { type: "emoji", value: "📄" },
        cover: ["cover", 1],
        properties: { done: true, count: 2 },
      },
    });
    expect(updateResponse.status).toBe(200);
    const updatedPage = parsePageResponse(updateResponse);
    expect(Object.keys(updatedPage).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    const updatedEvent = await sse.nextEvent();
    expect(updatedEvent.event).toBe("page.updated");
    expect(parseEvent(updatedEvent)).toEqual({ type: "page.updated", page: updatedPage });
    expectNoSecrets(updatedEvent.data, [owner.token, owner.password]);

    const moveResponse = await apiRequest(
      env.baseURL,
      "POST",
      `/api/pages/${createdPage.id}/move`,
      { token: owner.token, body: { parentType: "workspace" } },
    );
    expect(moveResponse.status).toBe(200);
    const movedPage = parsePageResponse(moveResponse);
    expect(Object.keys(movedPage).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    const movedEvent = await sse.nextEvent();
    expect(movedEvent.event).toBe("page.moved");
    expect(parseEvent(movedEvent)).toEqual({ type: "page.moved", page: movedPage });
    expectNoSecrets(movedEvent.data, [owner.token, owner.password]);
  }, 15_000);

  it("emits no events for failed create, update and move requests", async () => {
    const env = await startEnv();
    const owner = await createOwner(env.baseURL);
    const sse = await openSse(env.baseURL, owner.token);
    await expectReady(sse);

    const createdResponse = await apiRequest(env.baseURL, "POST", "/api/pages", {
      token: owner.token,
      body: { title: "Valid" },
    });
    expect(createdResponse.status).toBe(201);
    const createdPage = parsePageResponse(createdResponse);
    const createdEvent = await sse.nextEvent();
    expect(createdEvent.event).toBe("page.created");
    expect(parseEvent(createdEvent).page.id).toBe(createdPage.id);

    const failures = [
      await apiRequest(env.baseURL, "POST", "/api/pages", {
        token: owner.token,
        body: { workspaceId: owner.workspaceId, title: "Bad" },
      }),
      await apiRequest(env.baseURL, "POST", "/api/pages", {
        token: owner.token,
        body: { title: "Cross" },
        origin: "https://evil.example",
      }),
      await apiRequest(env.baseURL, "PATCH", `/api/pages/${newId()}`, {
        token: owner.token,
        body: { title: "Missing" },
      }),
      await apiRequest(env.baseURL, "POST", "/api/pages", { body: { title: "Anon" } }),
      await apiRequest(env.baseURL, "POST", `/api/pages/${createdPage.id}/move`, {
        token: owner.token,
        body: { parentType: "block" },
      }),
    ];
    expect(failures.map((failure) => failure.status)).toEqual([400, 403, 404, 401, 400]);

    const validUpdate = await apiRequest(env.baseURL, "PATCH", `/api/pages/${createdPage.id}`, {
      token: owner.token,
      body: { title: "After failures" },
    });
    expect(validUpdate.status).toBe(200);
    const updatedPage = parsePageResponse(validUpdate);
    const nextEvent = await sse.nextEvent(3000);
    expect(nextEvent.event).toBe("page.updated");
    expect(parseEvent(nextEvent)).toEqual({ type: "page.updated", page: updatedPage });
  }, 15_000);

  it("delivers identical events to owner and member and removes disconnected subscribers", async () => {
    const env = await startEnv();
    const owner = await createOwner(env.baseURL);
    const member = await createMember(env.baseURL, owner.token);
    const ownerSse = await openSse(env.baseURL, owner.token);
    const memberSse = await openSse(env.baseURL, member.token);
    await expectReady(ownerSse);
    await expectReady(memberSse);
    expect(env.fixture.app.metadataBroadcaster.subscriberCount()).toBe(2);
    expect(env.fixture.app.metadataBroadcaster.subscriberCount(owner.workspaceId)).toBe(2);

    const createdResponse = await apiRequest(env.baseURL, "POST", "/api/pages", {
      token: owner.token,
      body: { title: "Shared" },
    });
    expect(createdResponse.status).toBe(201);
    const createdPage = parsePageResponse(createdResponse);
    const ownerCreated = await ownerSse.nextEvent();
    const memberCreated = await memberSse.nextEvent();
    expect(ownerCreated.event).toBe("page.created");
    expect(memberCreated.event).toBe("page.created");
    expect(ownerCreated.data).toBe(memberCreated.data);
    expect(parseEvent(ownerCreated)).toEqual({ type: "page.created", page: createdPage });

    const updatedResponse = await apiRequest(env.baseURL, "PATCH", `/api/pages/${createdPage.id}`, {
      token: member.token,
      body: { title: "Shared updated" },
    });
    expect(updatedResponse.status).toBe(200);
    const updatedPage = parsePageResponse(updatedResponse);
    const ownerUpdated = await ownerSse.nextEvent();
    const memberUpdated = await memberSse.nextEvent();
    expect(ownerUpdated.data).toBe(memberUpdated.data);
    expect(parseEvent(ownerUpdated)).toEqual({ type: "page.updated", page: updatedPage });

    const movedResponse = await apiRequest(
      env.baseURL,
      "POST",
      `/api/pages/${createdPage.id}/move`,
      { token: owner.token, body: { parentType: "workspace" } },
    );
    expect(movedResponse.status).toBe(200);
    const movedPage = parsePageResponse(movedResponse);
    const ownerMoved = await ownerSse.nextEvent();
    const memberMoved = await memberSse.nextEvent();
    expect(ownerMoved.data).toBe(memberMoved.data);
    expect(parseEvent(ownerMoved)).toEqual({ type: "page.moved", page: movedPage });

    await memberSse.close();
    await memberSse.close();
    await waitFor(
      () =>
        env.fixture.app.metadataBroadcaster.subscriberCount(owner.workspaceId) === 1
          ? true
          : undefined,
      5000,
      "member subscriber removal",
    );
    expect(env.fixture.app.metadataBroadcaster.subscriberCount()).toBe(1);

    const secondResponse = await apiRequest(env.baseURL, "POST", "/api/pages", {
      token: owner.token,
      body: { title: "Still delivered" },
    });
    expect(secondResponse.status).toBe(201);
    const secondPage = parsePageResponse(secondResponse);
    const ownerSecond = await ownerSse.nextEvent();
    expect(parseEvent(ownerSecond)).toEqual({ type: "page.created", page: secondPage });

    await ownerSse.close();
    await waitFor(
      () => (env.fixture.app.metadataBroadcaster.subscriberCount() === 0 ? true : undefined),
      5000,
      "owner subscriber removal",
    );
  }, 20_000);

  it("relays trash, restore and delete events with sanitized summaries and none for failures", async () => {
    const env = await startEnv();
    const owner = await createOwner(env.baseURL);
    const member = await createMember(env.baseURL, owner.token);
    const sse = await openSse(env.baseURL, owner.token);
    await expectReady(sse);

    const createdResponse = await apiRequest(env.baseURL, "POST", "/api/pages", {
      token: owner.token,
      body: { title: "Trashable" },
    });
    expect(createdResponse.status).toBe(201);
    const page = parsePageResponse(createdResponse);
    const createdEvent = await sse.nextEvent();
    expect(createdEvent.event).toBe("page.created");
    expect(parseEvent(createdEvent)).toEqual({ type: "page.created", page });

    const trashResponse = await apiRequest(env.baseURL, "POST", `/api/pages/${page.id}/trash`, {
      token: member.token,
    });
    expect(trashResponse.status).toBe(200);
    const trashedPage = parsePageResponse(trashResponse);
    expect(Object.keys(trashedPage).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(trashedPage.inTrash).toBe(true);
    expect(trashedPage.trashedAt).not.toBeNull();
    const trashEvent = await sse.nextEvent();
    expect(trashEvent.event).toBe("page.trashed");
    expect(parseEvent(trashEvent)).toEqual({ type: "page.trashed", page: trashedPage });
    expectNoSecrets(trashEvent.data, [owner.token, member.token, owner.password, member.password]);
    expect(trashEvent.data).not.toContain("storageKey");
    expect(trashEvent.data).not.toContain("storage_key");

    const restoreResponse = await apiRequest(env.baseURL, "POST", `/api/pages/${page.id}/restore`, {
      token: member.token,
    });
    expect(restoreResponse.status).toBe(200);
    const restoredPage = parsePageResponse(restoreResponse);
    expect(restoredPage.inTrash).toBe(false);
    expect(restoredPage.trashedAt).toBeNull();
    const restoreEvent = await sse.nextEvent();
    expect(restoreEvent.event).toBe("page.restored");
    expect(parseEvent(restoreEvent)).toEqual({ type: "page.restored", page: restoredPage });
    expectNoSecrets(restoreEvent.data, [owner.token, member.token, owner.password]);

    const secondTrashResponse = await apiRequest(
      env.baseURL,
      "POST",
      `/api/pages/${page.id}/trash`,
      { token: owner.token },
    );
    expect(secondTrashResponse.status).toBe(200);
    const secondTrashedPage = parsePageResponse(secondTrashResponse);
    const secondTrashEvent = await sse.nextEvent();
    expect(secondTrashEvent.event).toBe("page.trashed");
    expect(parseEvent(secondTrashEvent)).toEqual({
      type: "page.trashed",
      page: secondTrashedPage,
    });

    const failures = [
      await apiRequest(env.baseURL, "POST", `/api/pages/${page.id}/trash`, {
        token: owner.token,
      }),
      await apiRequest(env.baseURL, "POST", `/api/pages/${page.id}/trash`, {
        token: member.token,
      }),
      await apiRequest(env.baseURL, "POST", `/api/pages/${page.id}/trash`),
      await apiRequest(env.baseURL, "POST", `/api/pages/${page.id}/trash`, {
        token: owner.token,
        origin: "https://evil.example",
      }),
      await apiRequest(env.baseURL, "POST", `/api/pages/${newId()}/trash`, {
        token: owner.token,
      }),
      await apiRequest(env.baseURL, "DELETE", `/api/pages/${page.id}`, {
        token: member.token,
      }),
      await apiRequest(env.baseURL, "DELETE", `/api/pages/${page.id}`),
      await apiRequest(env.baseURL, "DELETE", `/api/pages/${page.id}`, {
        token: owner.token,
        origin: "https://evil.example",
      }),
      await apiRequest(env.baseURL, "DELETE", `/api/pages/${newId()}`, {
        token: owner.token,
      }),
    ];
    expect(failures.map((failure) => failure.status)).toEqual([
      400, 403, 401, 403, 404, 403, 401, 403, 404,
    ]);

    const deleteResponse = await apiRequest(env.baseURL, "DELETE", `/api/pages/${page.id}`, {
      token: owner.token,
    });
    expect(deleteResponse.status).toBe(200);
    const deleteBody = deleteResponse.json as Record<string, unknown>;
    expect(Object.keys(deleteBody).sort()).toEqual([
      "deletedFileIds",
      "deletedPageIds",
      "ok",
      "page",
    ]);
    expect(deleteBody.ok).toBe(true);
    expect(deleteBody.deletedPageIds).toEqual([page.id]);
    expect(deleteBody.deletedFileIds).toEqual([]);
    const deletedPage = deleteBody.page as PageJson;
    expect(Object.keys(deletedPage).sort()).toEqual(SORTED_PAGE_SUMMARY_KEYS);
    expect(deletedPage.inTrash).toBe(true);
    const deleteEvent = await sse.nextEvent();
    expect(deleteEvent.event).toBe("page.deleted");
    expect(parseEvent(deleteEvent)).toEqual({ type: "page.deleted", page: deletedPage });
    expectNoSecrets(deleteEvent.data, [owner.token, member.token, owner.password]);
    expect(deleteEvent.data).not.toContain("storageKey");
    expect(deleteEvent.data).not.toContain("storage_key");
  }, 20_000);

  it("ends open SSE streams and resolves cleanup when the app closes", async () => {
    const env = await startEnv();
    const owner = await createOwner(env.baseURL);
    const sse = await openSse(env.baseURL, owner.token);
    await expectReady(sse);
    expect(env.fixture.app.metadataBroadcaster.subscriberCount(owner.workspaceId)).toBe(1);

    await withTimeout(env.fixture.cleanup(), 5000, "fixture cleanup");
    expect(env.fixture.app.metadataBroadcaster.subscriberCount()).toBe(0);
    await expect(sse.nextEvent(5000)).rejects.toThrow(/ended/);
  }, 15_000);

  it("keeps health, web, prototype gating and secrecy intact with the events route registered", async () => {
    const env = await startEnv({ prototype: false });
    const health = await apiRequest(env.baseURL, "GET", "/api/health", { origin: null });
    expect(health.status).toBe(200);
    const root = await fetch(`${env.baseURL}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("INDEX_HTML_MARKER");

    const prototype = await apiRequest(env.baseURL, "GET", "/api/prototype/pages", {
      origin: null,
    });
    expect(prototype.status).toBe(404);
    const prototypeBody = prototype.json as Record<string, unknown>;
    expect(prototypeBody.object).toBe("error");
    expect(prototypeBody.code).toBe("object_not_found");

    const owner = await createOwner(env.baseURL);
    const sse = await openSse(env.baseURL, owner.token);
    await expectReady(sse);
    const createdResponse = await apiRequest(env.baseURL, "POST", "/api/pages", {
      token: owner.token,
      body: { title: "Regression" },
    });
    expect(createdResponse.status).toBe(201);
    const page = parsePageResponse(createdResponse);
    const event = await sse.nextEvent();
    expect(parseEvent(event)).toEqual({ type: "page.created", page });

    const secrets = [owner.token, owner.password, "oo_session"];
    expectNoSecrets(event.data, secrets);
    expectNoSecrets(createdResponse.body, secrets);
    expectNoSecrets(prototype.body, secrets);

    const anonymous = await apiRequest(env.baseURL, "GET", "/api/events", { origin: null });
    expectStandardError(anonymous, 401, "unauthorized", "Authentication required.");
    expectNoSecrets(anonymous.body, secrets);
  }, 20_000);
});
