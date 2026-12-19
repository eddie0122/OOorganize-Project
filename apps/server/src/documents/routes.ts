import {
  BlockNotFoundError,
  type EditorPartialBlock,
  InvalidBlockError,
  insertBlocks,
  removeBlock,
  updateBlock,
} from "@ooorganize/editor";
import type { FastifyInstance } from "fastify";
import { ApiError } from "../errors.js";
import { DocumentSaveError, type PageDocuments, PageNotFoundError } from "./PageDocuments.js";

const SERVER_ORIGIN = { source: "local", skipStoreHooks: true } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapError(error: unknown): never {
  if (error instanceof InvalidBlockError) {
    throw new ApiError(400, "validation_error", error.message);
  }
  if (error instanceof BlockNotFoundError || error instanceof PageNotFoundError) {
    throw new ApiError(404, "object_not_found", error.message);
  }
  if (error instanceof DocumentSaveError) {
    throw new ApiError(503, "service_unavailable", "The page could not be saved.");
  }
  throw error;
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    mapError(error);
  }
}

/** Registers the unauthenticated prototype routes, only when enabled. */
export function registerPrototypeRoutes(app: FastifyInstance, pages: PageDocuments): void {
  app.post("/api/prototype/pages", async (_request, reply) => {
    const id = await run(() => pages.createPage());
    reply.code(201);
    return { id };
  });

  app.get<{ Params: { id: string } }>("/api/prototype/pages/:id/blocks", async (request) => {
    const blocks = await run(() => pages.read(request.params.id));
    return { blocks };
  });

  app.post<{ Params: { id: string } }>("/api/prototype/pages/:id/blocks", async (request) => {
    const pageId = request.params.id;
    const body = request.body;
    if (!isRecord(body) || !Array.isArray(body.children)) {
      throw new ApiError(400, "validation_error", "children must be an array.");
    }
    if (body.after !== undefined && typeof body.after !== "string") {
      throw new ApiError(400, "validation_error", "after must be a block id.");
    }
    if (body.parent !== undefined && typeof body.parent !== "string") {
      throw new ApiError(400, "validation_error", "parent must be a block id.");
    }
    const options: { afterId?: string; parentId?: string } = {};
    if (body.after !== undefined) options.afterId = body.after;
    if (body.parent !== undefined) options.parentId = body.parent;
    const inserted = await run(() =>
      pages.mutate(pageId, (doc) =>
        insertBlocks(doc, body.children as EditorPartialBlock[], options, SERVER_ORIGIN),
      ),
    );
    return { blocks: inserted };
  });

  app.patch<{ Params: { id: string; blockId: string } }>(
    "/api/prototype/pages/:id/blocks/:blockId",
    async (request) => {
      const pageId = request.params.id;
      const blockId = request.params.blockId;
      const body = request.body;
      if (!isRecord(body)) {
        throw new ApiError(400, "validation_error", "The body must be an object.");
      }
      if (body.type !== undefined && typeof body.type !== "string") {
        throw new ApiError(400, "validation_error", "type must be a string.");
      }
      if (body.props !== undefined && !isRecord(body.props)) {
        throw new ApiError(400, "validation_error", "props must be an object.");
      }
      const update: { type?: string; props?: Record<string, unknown>; content?: unknown } = {};
      if (body.type !== undefined) update.type = body.type;
      if (body.props !== undefined) update.props = body.props;
      if (body.content !== undefined) update.content = body.content;
      await run(() =>
        pages.mutate(pageId, (doc) => updateBlock(doc, blockId, update, SERVER_ORIGIN)),
      );
      const blocks = await run(() => pages.read(pageId));
      return { blocks };
    },
  );

  app.delete<{ Params: { id: string; blockId: string } }>(
    "/api/prototype/pages/:id/blocks/:blockId",
    async (request) => {
      const pageId = request.params.id;
      const blockId = request.params.blockId;
      await run(() => pages.mutate(pageId, (doc) => removeBlock(doc, blockId, SERVER_ORIGIN)));
      const blocks = await run(() => pages.read(pageId));
      return { blocks };
    },
  );
}
