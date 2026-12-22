import {
  MAX_SEARCH_LIMIT,
  PageForbiddenError,
  PageNotFoundError,
  PageValidationError,
  searchWorkspace,
} from "@ooorganize/core";
import type { Database } from "@ooorganize/db";
import type { FastifyInstance } from "fastify";
import { requireAuth } from "./auth.js";
import { ApiError } from "./errors.js";

const PAGE_NOT_FOUND = "Page not found.";
const PERMISSION_DENIED = "You do not have permission to perform this action.";
const SEARCH_QUERY_REQUIRED = "Search query is required.";
const SEARCH_LIMIT_INVALID = "Search limit must be an integer from 1 to 50.";
const LIMIT_PATTERN = /^[1-9][0-9]*$/;

/**
 * Maps typed core search/page errors to standard API errors. Unknown errors
 * rethrow unchanged so the existing error handler decides their response.
 */
async function withSearchErrors<T>(action: () => Promise<T>): Promise<T> {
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

interface ParsedSearchQuery {
  readonly q: string;
  readonly limit?: number;
}

function queryRecord(query: unknown): Record<string, unknown> {
  if (typeof query !== "object" || query === null || Array.isArray(query)) {
    return {};
  }
  return query as Record<string, unknown>;
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function parseSearchQuery(query: unknown): ParsedSearchQuery {
  const record = queryRecord(query);
  const rawQ = ownValue(record, "q");
  if (typeof rawQ !== "string" || rawQ.trim().length === 0) {
    throw new ApiError(400, "validation_error", SEARCH_QUERY_REQUIRED);
  }

  const rawLimit = ownValue(record, "limit");
  if (rawLimit === undefined) {
    return { q: rawQ };
  }
  if (typeof rawLimit !== "string" || !LIMIT_PATTERN.test(rawLimit)) {
    throw new ApiError(400, "validation_error", SEARCH_LIMIT_INVALID);
  }
  const limit = Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    throw new ApiError(400, "validation_error", SEARCH_LIMIT_INVALID);
  }
  return { q: rawQ, limit };
}

/**
 * Registers the authenticated internal `GET /api/search` route. Workspace
 * identity comes only from the resolved session actor; permissions stay in core.
 */
export function registerSearchRoutes(app: FastifyInstance, database: Database): void {
  app.get("/api/search", async (request) => {
    const { actor } = requireAuth(request);
    const parsed = parseSearchQuery(request.query);
    const results = await withSearchErrors(() => {
      if (parsed.limit === undefined) {
        return searchWorkspace(database, actor, parsed.q);
      }
      return searchWorkspace(database, actor, parsed.q, { limit: parsed.limit });
    });
    return { results };
  });
}
