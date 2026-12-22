import { type AuthUser, can, type PageSummary } from "@ooorganize/core";
import type { FastifyInstance } from "fastify";
import { requireAuth, requireCan } from "./auth.js";

/** Metadata event types broadcast for successful page writes. */
export type PageEventType =
  | "page.created"
  | "page.updated"
  | "page.moved"
  | "page.trashed"
  | "page.restored"
  | "page.deleted";

/** Sanitized page metadata event delivered over the authenticated channel. */
export interface PageEvent {
  readonly type: PageEventType;
  readonly page: PageSummary;
}

interface Subscriber {
  readonly actor: AuthUser;
  readonly send: (event: PageEvent) => void;
  readonly onClose?: () => void;
  active: boolean;
}

const HEARTBEAT_INTERVAL_MS = 25_000;
const READY_FRAME = "event: ready\ndata: {}\n\n";
const HEARTBEAT_FRAME = ": ping\n\n";

function isUsableActor(actor: unknown): actor is AuthUser {
  if (typeof actor !== "object" || actor === null) {
    return false;
  }
  const candidate = actor as { workspaceId?: unknown };
  return typeof candidate.workspaceId === "string" && candidate.workspaceId.length > 0;
}

/**
 * In-memory metadata event broadcaster grouped by workspace. Delivery is
 * synchronous and re-checks core `can()` per subscriber; subscriber failures
 * are isolated so a disconnected client never breaks a page route response.
 */
export class MetadataBroadcaster {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private closed = false;

  /**
   * Registers a subscriber for `workspaceId` when the broadcaster is open, the
   * workspace matches the actor, and core `can()` allows `workspace.read`.
   * Returns an idempotent unsubscribe that does not invoke `onClose`; `onClose`
   * runs only on forced closure (broadcaster `close()` or a throwing `send`).
   */
  subscribe(
    workspaceId: string,
    actor: AuthUser,
    send: (event: PageEvent) => void,
    onClose?: () => void,
  ): () => void {
    const noop = (): void => {};
    if (this.closed || typeof send !== "function") {
      return noop;
    }
    if (typeof workspaceId !== "string" || workspaceId.length === 0) {
      return noop;
    }
    if (!isUsableActor(actor) || actor.workspaceId !== workspaceId) {
      return noop;
    }
    let permitted = false;
    try {
      permitted = can(actor, "workspace.read", { type: "workspace", workspaceId });
    } catch {
      permitted = false;
    }
    if (!permitted) {
      return noop;
    }

    const subscriber: Subscriber =
      typeof onClose === "function"
        ? { actor, send, onClose, active: true }
        : { actor, send, active: true };
    let set = this.subscribers.get(workspaceId);
    if (set === undefined) {
      set = new Set<Subscriber>();
      this.subscribers.set(workspaceId, set);
    }
    set.add(subscriber);

    return (): void => {
      this.remove(workspaceId, subscriber, false);
    };
  }

  /**
   * Delivers `event` synchronously to same-workspace subscribers whose actor
   * still passes `page.read` through `can()`. A subscriber whose `send` throws
   * is removed and closed without affecting the other subscribers or callers.
   */
  publish(workspaceId: string, event: PageEvent): void {
    if (this.closed || typeof workspaceId !== "string" || workspaceId.length === 0) {
      return;
    }
    const page: unknown = event.page;
    if (typeof page !== "object" || page === null) {
      return;
    }
    const pageRecord = page as { workspaceId?: unknown; inTrash?: unknown };
    if (pageRecord.workspaceId !== workspaceId) {
      return;
    }
    const set = this.subscribers.get(workspaceId);
    if (set === undefined) {
      return;
    }
    const inTrash = pageRecord.inTrash === true;
    const snapshot = [...set];
    for (const subscriber of snapshot) {
      if (!subscriber.active) {
        continue;
      }
      let allowed = false;
      try {
        allowed = can(subscriber.actor, "page.read", {
          type: "page",
          workspaceId,
          inTrash,
        });
      } catch {
        allowed = false;
      }
      if (!allowed) {
        continue;
      }
      try {
        subscriber.send(event);
      } catch {
        this.remove(workspaceId, subscriber, true);
      }
    }
  }

  /**
   * Closes the broadcaster idempotently: every subscriber's `onClose` runs with
   * errors swallowed and all registrations are cleared. Later subscriptions
   * and publications are no-ops.
   */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const closing: Subscriber[] = [];
    for (const set of this.subscribers.values()) {
      for (const subscriber of set) {
        closing.push(subscriber);
      }
    }
    this.subscribers.clear();
    for (const subscriber of closing) {
      subscriber.active = false;
      this.notifyClose(subscriber);
    }
  }

  /** Number of open subscribers in total, or for one workspace when given. */
  subscriberCount(workspaceId?: string): number {
    if (workspaceId === undefined) {
      let total = 0;
      for (const set of this.subscribers.values()) {
        total += set.size;
      }
      return total;
    }
    return this.subscribers.get(workspaceId)?.size ?? 0;
  }

  private remove(workspaceId: string, subscriber: Subscriber, notify: boolean): void {
    if (!subscriber.active) {
      return;
    }
    subscriber.active = false;
    const set = this.subscribers.get(workspaceId);
    if (set !== undefined) {
      set.delete(subscriber);
      if (set.size === 0) {
        this.subscribers.delete(workspaceId);
      }
    }
    if (notify) {
      this.notifyClose(subscriber);
    }
  }

  private notifyClose(subscriber: Subscriber): void {
    const onClose = subscriber.onClose;
    if (onClose === undefined) {
      return;
    }
    try {
      onClose();
    } catch {
      // Forced-close hooks are best effort and never break other subscribers.
    }
  }
}

declare module "fastify" {
  interface FastifyInstance {
    metadataBroadcaster: MetadataBroadcaster;
  }
}

/** Registers the authenticated `GET /api/events` metadata SSE route. */
export function registerEventRoutes(app: FastifyInstance, broadcaster: MetadataBroadcaster): void {
  app.get("/api/events", async (request, reply) => {
    const auth = requireAuth(request);
    requireCan(request, "workspace.read", {
      type: "workspace",
      workspaceId: auth.actor.workspaceId,
    });

    const raw = reply.raw;
    reply.hijack();

    let cleanedUp = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: (() => void) | undefined;

    function cleanup(): void {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      const currentUnsubscribe = unsubscribe;
      unsubscribe = undefined;
      if (currentUnsubscribe !== undefined) {
        try {
          currentUnsubscribe();
        } catch {
          // The subscription may already have been removed by the broadcaster.
        }
      }
      raw.removeListener("close", onRawClose);
      raw.removeListener("error", onRawError);
      request.raw.removeListener("aborted", onRequestAborted);
      try {
        if (!raw.writableEnded && !raw.destroyed) {
          raw.end();
        }
      } catch {
        // Ending an already-closed response is harmless.
      }
    }

    function onRawClose(): void {
      cleanup();
    }

    function onRawError(): void {
      cleanup();
    }

    function onRequestAborted(): void {
      cleanup();
    }

    const send = (event: PageEvent): void => {
      if (cleanedUp || raw.writableEnded || raw.destroyed) {
        throw new Error("SSE stream is closed");
      }
      raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };

    const onForcedClose = (): void => {
      cleanup();
    };

    const writeHeartbeat = (): void => {
      if (cleanedUp || raw.writableEnded || raw.destroyed) {
        cleanup();
        return;
      }
      try {
        raw.write(HEARTBEAT_FRAME);
      } catch {
        cleanup();
      }
    };

    try {
      raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "x-request-id": request.id,
      });
      raw.write(READY_FRAME);
    } catch {
      cleanup();
      return;
    }

    raw.on("close", onRawClose);
    raw.on("error", onRawError);
    request.raw.on("aborted", onRequestAborted);

    try {
      unsubscribe = broadcaster.subscribe(auth.actor.workspaceId, auth.actor, send, onForcedClose);
    } catch {
      cleanup();
      return;
    }

    try {
      heartbeat = setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS);
      heartbeat.unref?.();
    } catch {
      cleanup();
    }
  });
}
