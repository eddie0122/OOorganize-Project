import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import fastifyStatic from "@fastify/static";
import { createLocalFileStorage, newId } from "@ooorganize/core";
import type { DatabaseHandle } from "@ooorganize/db";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { registerAuth } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { attachCollab } from "./documents/collab.js";
import { PageDocuments } from "./documents/PageDocuments.js";
import { registerPrototypeRoutes } from "./documents/routes.js";
import { errorBody, registerApiErrors, sendApiError } from "./errors.js";
import { MetadataBroadcaster, registerEventRoutes } from "./events.js";
import { registerFileRoutes } from "./files.js";
import { registerPageRoutes } from "./pages.js";
import { registerSearchRoutes } from "./search.js";

/** How long `GET /api/health` waits for a database ping before answering 503. */
const HEALTH_PING_TIMEOUT_MS = 2000;

/**
 * Path prefixes that belong to APIs, not to the web app. A request whose
 * first path segment is one of these never falls back to `index.html`.
 */
const API_SEGMENTS = new Set(["api", "v1", "mcp", "collab"]);

const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  [
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; font-src 'self' data:; connect-src 'self'; frame-src https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'",
  ],
  ["x-content-type-options", "nosniff"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
];

export interface BuildAppOptions {
  readonly config: ServerConfig;
  readonly database: DatabaseHandle;
  readonly version: string;
}

/**
 * Builds the server: request ids, the health endpoint, one error format and
 * the built web app. Does not listen and does not close the database. The
 * instance is not `ready()` yet, so callers (and tests) can add routes
 * before the first request.
 */
export async function buildApp({
  config,
  database,
  version,
}: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.logLevel },
    genReqId: () => newId(),
    return503OnClosing: false,
    frameworkErrors(error, request, reply) {
      // Bad URLs are rejected by the router before hooks run, so set the
      // common headers and answer with the standard body here.
      applyCommonHeaders(reply, request.id);
      sendApiError(error, request, reply);
    },
  });

  app.addHook("onRequest", async (request, reply) => {
    // Any id the client sends is ignored: the id is always server-generated.
    applyCommonHeaders(reply, request.id);

    const rawPath = splitPath(request.url);
    const decodedPath = safeDecodePath(rawPath);
    const isWebMethod = request.method === "GET" || request.method === "HEAD";
    const hasUnsafePath =
      decodedPath === undefined ||
      hasTraversal(rawPath) ||
      hasTraversal(decodedPath) ||
      rawPath.startsWith("//") ||
      decodedPath.startsWith("//");
    if (hasUnsafePath) {
      return reply.code(404).send(errorBody(404, "object_not_found", "Not found.", request.id));
    }
    if (request.is404 && !isWebMethod) {
      return reply.code(404).send(errorBody(404, "object_not_found", "Not found.", request.id));
    }
  });

  registerApiErrors(app);
  registerAuth(app, database.db);
  const metadataBroadcaster = new MetadataBroadcaster();
  app.decorate("metadataBroadcaster", metadataBroadcaster);
  registerEventRoutes(app, metadataBroadcaster);
  const fileStorage = createLocalFileStorage(join(config.dataDir, "files"));
  registerPageRoutes(app, database.db, metadataBroadcaster, fileStorage);
  registerSearchRoutes(app, database.db);
  registerFileRoutes(app, database.db, fileStorage);

  const pageDocuments = new PageDocuments(database, {
    warn: (obj, msg) => app.log.warn(obj, msg),
    allowAnonymous: config.prototype,
  });
  app.decorate("pageDocuments", pageDocuments);
  const collab = attachCollab(app, pageDocuments);
  if (config.prototype) {
    registerPrototypeRoutes(app, pageDocuments);
  }
  app.addHook("preClose", async () => {
    try {
      metadataBroadcaster.close();
    } finally {
      try {
        await pageDocuments.close();
      } finally {
        await collab.close();
      }
    }
  });

  app.get("/api/health", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const databaseOk = await pingWithinLimit(() => database.ping());
    if (databaseOk) {
      return { status: "ok", database: "ok", version };
    }
    reply.code(503);
    return { status: "error", database: "unreachable", version };
  });

  const webBuildPresent = isDirectory(config.webDir);
  if (webBuildPresent) {
    const assetsRoot = join(config.webDir, "assets") + sep;
    app.register(fastifyStatic, {
      root: config.webDir,
      setHeaders(reply, filePath) {
        if (filePath.startsWith(assetsRoot)) {
          reply.header("cache-control", "public, max-age=31536000, immutable");
        } else {
          reply.header("cache-control", "no-cache");
        }
      },
    });
  } else {
    app.log.warn(
      { webDir: config.webDir },
      "Web build not found; web paths answer 503 until the web app is built",
    );
  }

  app.setNotFoundHandler((request, reply) => {
    const rawPath = splitPath(request.url);
    const decodedPath = safeDecodePath(rawPath);
    const normalizedPath = (decodedPath ?? "").replace(/^\/+/, "");
    const firstSegment = normalizedPath.split("/", 1)[0] ?? "";
    const underApi = API_SEGMENTS.has(firstSegment);
    const underAssets = firstSegment === "assets";
    const isWebMethod = request.method === "GET" || request.method === "HEAD";
    const hasUnsafePath =
      decodedPath === undefined ||
      hasTraversal(rawPath) ||
      hasTraversal(decodedPath) ||
      rawPath.startsWith("//") ||
      decodedPath.startsWith("//");

    // API paths, missing assets, unsafe paths and non-GET/HEAD methods answer
    // JSON 404s instead of the SPA fallback.
    if (hasUnsafePath || underApi || underAssets || !isWebMethod) {
      reply.code(404);
      return reply.send(errorBody(404, "object_not_found", "Not found.", request.id));
    }

    if (!webBuildPresent) {
      reply.code(503);
      return reply.send(
        errorBody(
          503,
          "service_unavailable",
          "The web app is not built. Run the build, then reload.",
          request.id,
        ),
      );
    }

    // SPA fallback: unknown GET/HEAD web paths serve index.html so client
    // routes like /p/<id> keep working after a reload.
    return sendIndexHtml(reply, config.webDir);
  });

  return app;
}

/**
 * Runs `ping()` with a time limit. A hanging ping answers false when the
 * limit passes and never keeps the timer alive afterwards; a ping that
 * rejects later does not become an unhandled rejection.
 */
async function pingWithinLimit(ping: () => Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ping().then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), HEALTH_PING_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function applyCommonHeaders(reply: FastifyReply, requestId: string): void {
  reply.header("x-request-id", requestId);
  for (const [name, value] of SECURITY_HEADERS) {
    reply.header(name, value);
  }
}

function splitPath(url: string): string {
  const queryStart = url.indexOf("?");
  return queryStart === -1 ? url : url.slice(0, queryStart);
}

function safeDecodePath(path: string): string | undefined {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

/**
 * True when a path contains traversal markers: a `.` or `..` segment, a
 * backslash or a NUL byte. Rejecting these keeps static lookup and the SPA
 * fallback inside OO_WEB_DIR.
 */
function hasTraversal(path: string): boolean {
  if (path.includes("\\") || path.includes("\0")) {
    return true;
  }
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function sendIndexHtml(reply: FastifyReply, webDir: string): Promise<void> {
  try {
    const html = await readFile(join(webDir, "index.html"));
    reply.header("content-type", "text/html; charset=utf-8");
    reply.header("cache-control", "no-cache");
    await reply.send(html);
  } catch (error) {
    await reply.send(error);
  }
}
