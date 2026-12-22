/**
 * Helpers shared by the web app's component tests. The root Vitest config
 * keeps the default `node` environment; tests that need a DOM select
 * happy-dom with a `// @vitest-environment happy-dom` comment at the top.
 */
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import type { SessionInfo } from "../src/api/auth.js";
import type { PageSummary } from "../src/api/pages.js";

/** The viewport query the app shell uses to decide overlay behaviour. */
export const MOBILE_QUERY = "(max-width: 767px)";
/** The query the theme code uses to follow the operating system. */
export const DARK_QUERY = "(prefers-color-scheme: dark)";

// Every test file that imports this module gets the reset: unmount rendered
// components, drop stubbed globals and fake timers, clear storage and remove
// the theme attributes the components set on <html>.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.colorScheme = "";
});

type MediaQueryChangeListener = (event: MediaQueryListEvent) => void;

/** A controllable stand-in for one `matchMedia` result. */
export interface MediaQueryMock {
  media: string;
  matches: boolean;
  addEventListener(type: "change", listener: MediaQueryChangeListener): void;
  removeEventListener(type: "change", listener: MediaQueryChangeListener): void;
  /** Flips `matches` and notifies listeners, like a real viewport change. */
  setMatches(matches: boolean): void;
}

function createMediaQueryMock(media: string, matches: boolean): MediaQueryMock {
  const listeners = new Set<MediaQueryChangeListener>();
  const mock: MediaQueryMock = {
    media,
    matches,
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
    setMatches: (next) => {
      mock.matches = next;
      const event = { matches: next } as MediaQueryListEvent;
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
  return mock;
}

/**
 * Replaces `matchMedia` with controllable mocks. In happy-dom `window` is
 * `globalThis`, so one stub covers bare and `window.` calls. Returns a
 * helper for flipping a query's state after render.
 */
export function stubMatchMedia(initialMatches: Record<string, boolean>): {
  setMatches: (query: string, matches: boolean) => void;
} {
  const mocks = new Map<string, MediaQueryMock>();
  const select = (query: string): MediaQueryMock => {
    let mock = mocks.get(query);
    if (!mock) {
      mock = createMediaQueryMock(query, initialMatches[query] ?? false);
      mocks.set(query, mock);
    }
    return mock;
  };
  vi.stubGlobal("matchMedia", select);
  return {
    setMatches: (query, matches) => {
      select(query).setMatches(matches);
    },
  };
}

/** Deterministic signed-in owner session used by shell and auth tests. */
export const TEST_OWNER_SESSION: SessionInfo = {
  user: { id: "user-owner", email: "owner@example.com", name: "Olivia Owner", avatarUrl: null },
  workspace: { id: "workspace-test", name: "Test Workspace" },
  membership: { workspaceId: "workspace-test", role: "owner" },
};

const FIXTURE_ISO_DATE = "2026-12-23T00:00:00.000Z";

/** Builds a valid 15-field page summary fixture with optional overrides. */
export function makePageSummary(overrides: Partial<PageSummary> = {}): PageSummary {
  return {
    id: "page-test",
    workspaceId: "workspace-test",
    parentType: "workspace",
    parentId: null,
    position: "a0",
    title: [],
    icon: null,
    cover: null,
    properties: {},
    inTrash: false,
    trashedAt: null,
    createdBy: "user-owner",
    lastEditedBy: "user-owner",
    createdAt: FIXTURE_ISO_DATE,
    lastEditedAt: FIXTURE_ISO_DATE,
    ...overrides,
  };
}

/** One recorded `fetch` call made against {@link stubAppFetch}. */
export interface StubCall {
  readonly method: string;
  /** Path, query and hash, e.g. `/api/auth/status?x=1`. */
  readonly url: string;
  /** Pathname only, e.g. `/api/auth/status`. */
  readonly path: string;
  readonly search: string;
  /** Parsed JSON body when the request had a JSON string body. */
  readonly body: unknown;
  readonly credentials: RequestCredentials | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal | null | undefined;
}

/** A stub handler; throw or reject to simulate a network failure. */
export type StubHandler = (call: StubCall) => Response | Promise<Response>;

type FakeEventListener = (event: { type: string; data: string }) => void;

/**
 * A controllable stand-in for `EventSource`: records its URL, lets tests
 * dispatch named events and tracks listener removal and `close()`.
 */
export class FakeEventSource {
  readonly url: string;
  closed = false;
  private readonly listeners = new Map<string, Set<FakeEventListener>>();

  constructor(url: string | URL) {
    this.url = typeof url === "string" ? url : url.toString();
  }

  addEventListener(type: string, listener: FakeEventListener): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: FakeEventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, data: string): void {
    const set = this.listeners.get(type);
    if (set === undefined) return;
    const event = { type, data };
    for (const listener of [...set]) {
      listener(event);
    }
  }

  close(): void {
    this.closed = true;
  }

  /** Number of currently registered listeners, optionally for one event type. */
  listenerCount(type?: string): number {
    if (type !== undefined) return this.listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

export interface StubAppFetchOptions {
  readonly setupRequired?: boolean;
  /** `null` means signed out; omit for the default signed-in owner session. */
  readonly session?: SessionInfo | null;
  /** Keyed by path (`/api/auth/me`) or by `METHOD /path`; overrides built-ins. */
  readonly overrides?: Readonly<Record<string, StubHandler>>;
}

export interface StubAppFetch {
  readonly fetchMock: ReturnType<typeof vi.fn>;
  readonly calls: StubCall[];
  readonly eventSources: FakeEventSource[];
  readonly setSession: (session: SessionInfo | null) => void;
  readonly setSetupRequired: (setupRequired: boolean) => void;
}

/** JSON `Response` helper for stub handlers. */
export function stubJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Installs a URL-routing `fetch` stub covering `/api/health` and the
 * `/api/auth/*` endpoints. Defaults to a signed-in owner session and a healthy
 * server. Records every call so tests can assert URLs, methods, bodies,
 * headers and credentials.
 */
export function stubAppFetch(options: StubAppFetchOptions = {}): StubAppFetch {
  let setupRequired = options.setupRequired ?? false;
  let session: SessionInfo | null =
    options.session === undefined ? TEST_OWNER_SESSION : options.session;
  const overrides = options.overrides ?? {};
  const calls: StubCall[] = [];
  const eventSources: FakeEventSource[] = [];

  class StubEventSource extends FakeEventSource {
    constructor(url: string | URL) {
      super(url);
      eventSources.push(this);
    }
  }
  vi.stubGlobal("EventSource", StubEventSource);

  function defaultHandler(call: StubCall): Response {
    if (call.method === "GET" && call.path === "/api/health") {
      return stubJsonResponse({ status: "ok", database: "ok", version: "0.0.0" });
    }
    if (call.method === "GET" && call.path === "/api/pages/tree") {
      return stubJsonResponse({ pages: [] });
    }
    if (call.method === "GET" && call.path === "/api/pages/favorites") {
      return stubJsonResponse({ pages: [] });
    }
    if (call.method === "GET" && call.path === "/api/pages/trash") {
      return stubJsonResponse({ pages: [] });
    }
    if (call.method === "GET" && call.path === "/api/search") {
      return stubJsonResponse({ results: [] });
    }
    if (call.method === "GET" && call.path.startsWith("/api/pages/")) {
      const segment = call.path.slice("/api/pages/".length);
      if (
        segment.length > 0 &&
        segment !== "tree" &&
        segment !== "favorites" &&
        segment !== "trash" &&
        !segment.includes("/")
      ) {
        let pageId = segment;
        try {
          pageId = decodeURIComponent(segment);
        } catch {
          pageId = segment;
        }
        return stubJsonResponse({ page: makePageSummary({ id: pageId }) });
      }
    }
    if (call.method === "GET" && call.path === "/api/auth/status") {
      return stubJsonResponse({ setupRequired });
    }
    if (call.method === "GET" && call.path === "/api/auth/me") {
      if (session === null) {
        return stubJsonResponse(
          {
            object: "error",
            status: 401,
            code: "unauthorized",
            message: "Authentication required.",
            request_id: "test",
          },
          401,
        );
      }
      return stubJsonResponse(session);
    }
    if (call.method === "POST" && call.path === "/api/auth/sign-out") {
      return stubJsonResponse({ ok: true });
    }
    return stubJsonResponse(
      {
        object: "error",
        status: 404,
        code: "object_not_found",
        message: "Not found.",
        request_id: "test",
      },
      404,
    );
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers !== undefined) {
      new Headers(init.headers).forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
    }
    let body: unknown;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else if (init?.body !== undefined && init.body !== null) {
      body = init.body;
    }
    const call: StubCall = {
      method,
      url: `${parsed.pathname}${parsed.search}${parsed.hash}`,
      path: parsed.pathname,
      search: parsed.search,
      body,
      credentials: init?.credentials,
      headers,
      signal: init?.signal,
    };
    calls.push(call);
    const override = overrides[`${method} ${call.path}`] ?? overrides[call.path];
    if (override !== undefined) {
      return await override(call);
    }
    return defaultHandler(call);
  });

  vi.stubGlobal("fetch", fetchMock);

  return {
    fetchMock,
    calls,
    eventSources,
    setSession: (next) => {
      session = next;
    },
    setSetupRequired: (next) => {
      setupRequired = next;
    },
  };
}
