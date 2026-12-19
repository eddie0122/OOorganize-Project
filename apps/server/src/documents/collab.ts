import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocketLike } from "@hocuspocus/server";
import crossws from "crossws/adapters/node";
import type { FastifyInstance } from "fastify";
import type { PageDocuments } from "./PageDocuments.js";

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

interface PeerConnection {
  handleMessage(data: Uint8Array): void;
  handleClose(event: { code: number; reason?: string }): void;
  touch(): void;
}

interface InternalPeer {
  _hocuspocus?: PeerConnection;
  websocket?: WebSocketLike;
}

export interface CollabHandle {
  close(): Promise<void>;
}

function rejectUpgrade(socket: Duplex, status: number, statusText: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {
    // The peer may already be gone.
  }
  socket.destroy();
}

function sameHost(origin: string, host: string | undefined): boolean {
  if (host === undefined || host.length === 0) {
    return false;
  }
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/** Attaches the Hocuspocus WebSocket endpoint at `/collab` to Fastify's server. */
export function attachCollab(app: FastifyInstance, pages: PageDocuments): CollabHandle {
  const hocuspocus = pages.hocuspocus;
  const adapter = crossws({
    serverOptions: { maxPayload: MAX_MESSAGE_BYTES },
    hooks: {
      open: (peer) => {
        const connection = hocuspocus.handleConnection(
          peer.websocket as unknown as WebSocketLike,
          peer.request as unknown as Request,
        );
        (peer as unknown as InternalPeer)._hocuspocus = connection as unknown as PeerConnection;
        const websocket = peer.websocket as unknown as {
          on?: (event: string, listener: () => void) => void;
        };
        websocket.on?.("pong", () => {
          connection.touch();
        });
      },
      message: (peer, message) => {
        (peer as unknown as InternalPeer)._hocuspocus?.handleMessage(message.uint8Array());
      },
      close: (peer, event) => {
        const code = typeof event.code === "number" ? event.code : 1006;
        const closeEvent =
          typeof event.reason === "string" ? { code, reason: event.reason } : { code };
        (peer as unknown as InternalPeer)._hocuspocus?.handleClose(closeEvent);
      },
      error: (peer, error) => {
        app.log.error({ err: error, peer: peer.id }, "WebSocket error");
      },
    },
  });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = request.url ?? "/";
    const path = url.split("?", 1)[0];
    if (path !== "/collab") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && !sameHost(origin, request.headers.host)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    if (pages.isClosed()) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    void adapter.handleUpgrade(request, socket, head).catch(() => {
      socket.destroy();
    });
  };

  app.server.on("upgrade", onUpgrade);

  return {
    async close(): Promise<void> {
      app.server.off("upgrade", onUpgrade);
      try {
        adapter.closeAll(1001, "Server closed", true);
        await adapter.close(1001, "Server closed");
      } catch {
        // Sockets may already be closed.
      }
    },
  };
}
