import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * The error body every endpoint answers with. It deliberately matches the
 * shape Notion API clients expect.
 */
export interface ErrorBody {
  readonly object: "error";
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly request_id: string;
}

/**
 * An error with a status, an API error code and a user-safe message. Routes
 * throw this; the error handler turns it into an {@link ErrorBody}.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

const INTERNAL_SERVER_MESSAGE = "Something went wrong.";

interface NormalizedError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/**
 * Maps any thrown value to a status, an API error code and a message.
 *
 * - `ApiError` passes through unchanged.
 * - Malformed or empty JSON bodies become `invalid_json` (400).
 * - Schema validation and other 4xx errors become `validation_error`, keeping
 *   the original status (for example 413 or 415).
 * - Everything else becomes a 500 with a fixed message; the details stay in
 *   the log only.
 */
export function normalizeError(error: unknown): NormalizedError {
  if (error instanceof ApiError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  const fastifyError: FastifyError | undefined =
    typeof error === "object" && error !== null ? (error as FastifyError) : undefined;
  const code = typeof fastifyError?.code === "string" ? fastifyError.code : "";
  const statusCode = typeof fastifyError?.statusCode === "number" ? fastifyError.statusCode : 500;
  if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
    return { status: 400, code: "invalid_json", message: "The request body is not valid JSON." };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return {
      status: statusCode,
      code: "validation_error",
      message: fastifyError?.message ?? "Request validation failed.",
    };
  }
  return { status: 500, code: "internal_server_error", message: INTERNAL_SERVER_MESSAGE };
}

export function errorBody(
  status: number,
  code: string,
  message: string,
  requestId: string,
): ErrorBody {
  return { object: "error", status, code, message, request_id: requestId };
}

/**
 * Logs an error and answers with the standard error body. Used by the route
 * error handler and by Fastify's `frameworkErrors` handler, which covers
 * requests rejected before the normal hook lifecycle runs.
 */
export function sendApiError(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const { status, code, message } = normalizeError(error);
  if (status >= 500) {
    request.log.error({ err: error }, "Request failed");
  } else {
    request.log.warn({ err: error, status, code }, "Request failed");
  }
  void reply.status(status).send(errorBody(status, code, message, request.id));
}

/**
 * Registers the one Fastify error handler. Every error the server answers
 * with, whatever route or plugin raised it, goes through here and gets the
 * same body shape.
 */
export function registerApiErrors(app: FastifyInstance): void {
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    sendApiError(error, request, reply);
  });
}
