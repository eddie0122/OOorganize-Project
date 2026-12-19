import { ApiError } from "@ooorganize/server";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ErrorBody } from "../src/errors.js";
import type { AppFixture } from "./helpers.js";
import { createAppFixture, UUID_V4_PATTERN } from "./helpers.js";

function parseError(response: LightMyRequestResponse): ErrorBody {
  expect(response.headers["content-type"]).toContain("application/json");
  const body = JSON.parse(response.body) as ErrorBody;
  expect(body.object).toBe("error");
  expect(body.status).toBe(response.statusCode);
  expect(body.request_id).toMatch(UUID_V4_PATTERN);
  expect(response.headers["x-request-id"]).toBe(body.request_id);
  expect(Object.keys(body).sort()).toEqual(["code", "message", "object", "request_id", "status"]);
  return body;
}

describe("error handling", () => {
  let fixture: AppFixture;

  beforeAll(async () => {
    fixture = await createAppFixture({ version: "1.2.3" });
    fixture.app.post("/test/echo", async () => ({ ok: true }));
    fixture.app.get("/test/request-id", async (request) => ({ request_id: request.id }));
    fixture.app.post(
      "/test/validate",
      {
        schema: {
          body: {
            type: "object",
            required: ["name"],
            properties: { name: { type: "string" } },
          },
        },
      },
      async () => ({ ok: true }),
    );
    fixture.app.get<{ Params: { status: string; code: string } }>(
      "/test/api-error/:status/:code",
      async (request) => {
        throw new ApiError(Number(request.params.status), request.params.code, "Test API error.");
      },
    );
    fixture.app.get("/test/unknown", async () => {
      throw new Error("secret internal detail at db-internal-host");
    });
  });

  afterAll(async () => {
    await fixture.cleanup();
  });

  it("maps malformed JSON to invalid_json", async () => {
    const response = await fixture.app.inject({
      method: "POST",
      url: "/test/echo",
      headers: { "content-type": "application/json" },
      payload: '{"name":',
    });
    expect(response.statusCode).toBe(400);
    const body = parseError(response);
    expect(body.code).toBe("invalid_json");
    expect(body.message).not.toBe("");
  });

  it("maps an empty JSON body to invalid_json", async () => {
    const response = await fixture.app.inject({
      method: "POST",
      url: "/test/echo",
      headers: { "content-type": "application/json" },
      payload: "",
    });
    expect(response.statusCode).toBe(400);
    expect(parseError(response).code).toBe("invalid_json");
  });

  it("maps schema validation failures to validation_error", async () => {
    const response = await fixture.app.inject({
      method: "POST",
      url: "/test/validate",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({}),
    });
    expect(response.statusCode).toBe(400);
    const body = parseError(response);
    expect(body.code).toBe("validation_error");
    expect(body.message).toContain("name");
  });

  it("keeps 413 and 415 statuses with validation_error", async () => {
    const tooLarge = await fixture.app.inject({
      method: "POST",
      url: "/test/echo",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ data: "x".repeat(1_100_000) }),
    });
    expect(tooLarge.statusCode).toBe(413);
    expect(parseError(tooLarge).code).toBe("validation_error");

    const wrongMediaType = await fixture.app.inject({
      method: "POST",
      url: "/test/echo",
      headers: { "content-type": "application/xml" },
      payload: "<x/>",
    });
    expect(wrongMediaType.statusCode).toBe(415);
    expect(parseError(wrongMediaType).code).toBe("validation_error");
  });

  it("passes ApiError status, code and message through", async () => {
    const cases = [
      [401, "unauthorized"],
      [403, "restricted_resource"],
      [404, "object_not_found"],
      [409, "conflict_error"],
      [429, "rate_limited"],
    ] as const;
    for (const [status, code] of cases) {
      const response = await fixture.app.inject({
        method: "GET",
        url: `/test/api-error/${status}/${code}`,
      });
      expect(response.statusCode).toBe(status);
      const body = parseError(response);
      expect(body.code).toBe(code);
      expect(body.message).toBe("Test API error.");
    }
  });

  it("hides unknown error details behind a fixed 500 message", async () => {
    const response = await fixture.app.inject({ method: "GET", url: "/test/unknown" });
    expect(response.statusCode).toBe(500);
    const body = parseError(response);
    expect(body.code).toBe("internal_server_error");
    expect(body.message).toBe("Something went wrong.");
    expect(response.body).not.toContain("secret internal detail");
    expect(response.body).not.toContain("db-internal-host");
  });

  it("generates a UUID request id, ignores the client header and returns it on success", async () => {
    const response = await fixture.app.inject({
      method: "GET",
      url: "/test/request-id",
      headers: { "x-request-id": "client-supplied-id" },
    });
    expect(response.statusCode).toBe(200);
    const header = response.headers["x-request-id"];
    expect(typeof header).toBe("string");
    expect(header).toMatch(UUID_V4_PATTERN);
    expect(header).not.toBe("client-supplied-id");
    const body = JSON.parse(response.body) as { request_id: string };
    expect(body.request_id).toBe(header);
  });
});
