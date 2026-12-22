import {
  type CreatePageInput,
  createPage,
  deletePagePermanently,
  duplicatePage,
  type FileStorage,
  getPageTree,
  listFavorites,
  listTrash,
  type MovePageTarget,
  movePage,
  PageForbiddenError,
  type PageJsonValue,
  PageNotFoundError,
  type PageUpdateInput,
  PageValidationError,
  readPage,
  restorePage,
  setFavorite,
  trashPage,
  updatePage,
} from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth, sameOriginGuard } from "./auth.js";
import { ApiError } from "./errors.js";
import { MetadataBroadcaster } from "./events.js";

const INVALID_REQUEST_BODY = "Invalid request body.";
const PAGE_NOT_FOUND = "Page not found.";
const PERMISSION_DENIED = "You do not have permission to perform this action.";

const createBodySchema = z
  .object({
    parentType: z.enum(["workspace", "page"]).optional(),
    parentId: z.string().nullable().optional(),
    title: z.string().optional(),
    afterId: z.string().optional(),
    beforeId: z.string().optional(),
  })
  .strict();

const updateBodySchema = z
  .object({
    title: z.string().optional(),
    icon: z.unknown().optional(),
    cover: z.unknown().optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const moveBodySchema = z
  .object({
    parentType: z.enum(["workspace", "page"]),
    parentId: z.string().nullable().optional(),
    afterId: z.string().optional(),
    beforeId: z.string().optional(),
  })
  .strict();

const favoriteBodySchema = z.object({ favorite: z.boolean() }).strict();

type CreateBody = z.infer<typeof createBodySchema>;
type UpdateBody = z.infer<typeof updateBodySchema>;
type MoveBody = z.infer<typeof moveBodySchema>;

/**
 * Maps typed core page errors to standard API errors. Unknown errors rethrow
 * unchanged so the existing error handler decides their response.
 */
async function withPageErrors<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof PageNotFoundError) {
      throw new ApiError(404, "object_not_found", PAGE_NOT_FOUND);
    }
    if (error instanceof PageForbiddenError) {
      throw new ApiError(403, "restricted_resource", PERMISSION_DENIED);
    }
    if (error instanceof PageValidationError) {
      throw new ApiError(400, "validation_error", error.message);
    }
    throw error;
  }
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError(400, "validation_error", INVALID_REQUEST_BODY);
  }
  return parsed.data;
}

function buildCreateInput(data: CreateBody): CreatePageInput {
  const input: CreatePageInput = {};
  if (data.parentType !== undefined) {
    input.parentType = data.parentType;
  }
  if (data.parentId !== undefined) {
    input.parentId = data.parentId;
  }
  if (data.title !== undefined) {
    input.title = data.title;
  }
  if (data.afterId !== undefined) {
    input.afterId = data.afterId;
  }
  if (data.beforeId !== undefined) {
    input.beforeId = data.beforeId;
  }
  return input;
}

function buildUpdateInput(data: UpdateBody): PageUpdateInput {
  const patch: PageUpdateInput = {};
  let provided = 0;
  if (data.title !== undefined) {
    patch.title = data.title;
    provided += 1;
  }
  if (data.icon !== undefined) {
    patch.icon = data.icon as PageJsonValue;
    provided += 1;
  }
  if (data.cover !== undefined) {
    patch.cover = data.cover as PageJsonValue;
    provided += 1;
  }
  if (data.properties !== undefined) {
    patch.properties = data.properties as Record<string, PageJsonValue>;
    provided += 1;
  }
  if (provided === 0) {
    throw new ApiError(400, "validation_error", INVALID_REQUEST_BODY);
  }
  return patch;
}

function buildMoveTarget(data: MoveBody): MovePageTarget {
  const target: MovePageTarget = { parentType: data.parentType };
  if (data.parentId !== undefined) {
    target.parentId = data.parentId;
  }
  if (data.afterId !== undefined) {
    target.afterId = data.afterId;
  }
  if (data.beforeId !== undefined) {
    target.beforeId = data.beforeId;
  }
  return target;
}

/** Registers the authenticated internal `/api/pages...` routes. */
export function registerPageRoutes(
  app: FastifyInstance,
  database: Database,
  broadcaster?: MetadataBroadcaster,
  storage?: FileStorage,
): void {
  const events = broadcaster ?? new MetadataBroadcaster();

  app.get("/api/pages/tree", async (request) => {
    const { actor } = requireAuth(request);
    const pages = await withPageErrors(() => getPageTree(database, actor));
    return { pages };
  });

  app.get("/api/pages/trash", async (request) => {
    const { actor } = requireAuth(request);
    const pages = await withPageErrors(() => listTrash(database, actor));
    return { pages };
  });

  app.get("/api/pages/favorites", async (request) => {
    const { actor } = requireAuth(request);
    const pages = await withPageErrors(() => listFavorites(database, actor));
    return { pages };
  });

  app.get<{ Params: { pageId: string } }>("/api/pages/:pageId", async (request) => {
    const { actor } = requireAuth(request);
    const { pageId } = request.params;
    const page = await withPageErrors(() => readPage(database, actor, pageId));
    return { page };
  });

  app.post("/api/pages", { onRequest: sameOriginGuard }, async (request, reply) => {
    const { actor } = requireAuth(request);
    const input = buildCreateInput(parseBody(createBodySchema, request.body));
    const page = await withPageErrors(() => createPage(database, actor, input));
    events.publish(actor.workspaceId, { type: "page.created", page });
    reply.code(201);
    return { page };
  });

  app.patch<{ Params: { pageId: string } }>(
    "/api/pages/:pageId",
    { onRequest: sameOriginGuard },
    async (request) => {
      const { actor } = requireAuth(request);
      const { pageId } = request.params;
      const patch = buildUpdateInput(parseBody(updateBodySchema, request.body));
      const page = await withPageErrors(() => updatePage(database, actor, pageId, patch));
      events.publish(actor.workspaceId, { type: "page.updated", page });
      return { page };
    },
  );

  app.post<{ Params: { pageId: string } }>(
    "/api/pages/:pageId/move",
    { onRequest: sameOriginGuard },
    async (request) => {
      const { actor } = requireAuth(request);
      const { pageId } = request.params;
      const target = buildMoveTarget(parseBody(moveBodySchema, request.body));
      const page = await withPageErrors(() => movePage(database, actor, pageId, target));
      events.publish(actor.workspaceId, { type: "page.moved", page });
      return { page };
    },
  );

  app.post<{ Params: { pageId: string } }>(
    "/api/pages/:pageId/duplicate",
    { onRequest: sameOriginGuard },
    async (request, reply) => {
      const { actor } = requireAuth(request);
      const { pageId } = request.params;
      const page = await withPageErrors(() => duplicatePage(database, actor, pageId));
      events.publish(actor.workspaceId, { type: "page.created", page });
      reply.code(201);
      return { page };
    },
  );

  app.post<{ Params: { pageId: string } }>(
    "/api/pages/:pageId/favorite",
    { onRequest: sameOriginGuard },
    async (request) => {
      const { actor } = requireAuth(request);
      const { pageId } = request.params;
      const body = parseBody(favoriteBodySchema, request.body);
      return withPageErrors(() => setFavorite(database, actor, pageId, body.favorite));
    },
  );

  app.post<{ Params: { pageId: string } }>(
    "/api/pages/:pageId/trash",
    { onRequest: sameOriginGuard },
    async (request) => {
      const { actor } = requireAuth(request);
      const { pageId } = request.params;
      const page = await withPageErrors(() => trashPage(database, actor, pageId));
      events.publish(actor.workspaceId, { type: "page.trashed", page });
      return { page };
    },
  );

  app.post<{ Params: { pageId: string } }>(
    "/api/pages/:pageId/restore",
    { onRequest: sameOriginGuard },
    async (request) => {
      const { actor } = requireAuth(request);
      const { pageId } = request.params;
      const page = await withPageErrors(() => restorePage(database, actor, pageId));
      events.publish(actor.workspaceId, { type: "page.restored", page });
      return { page };
    },
  );

  app.delete<{ Params: { pageId: string } }>(
    "/api/pages/:pageId",
    { onRequest: sameOriginGuard },
    async (request) => {
      const { actor } = requireAuth(request);
      const { pageId } = request.params;
      const result = await withPageErrors(() =>
        deletePagePermanently(database, storage, actor, pageId),
      );
      events.publish(actor.workspaceId, { type: "page.deleted", page: result.page });
      return {
        ok: true,
        page: result.page,
        deletedPageIds: result.deletedPageIds,
        deletedFileIds: result.deletedFileIds,
      };
    },
  );
}
