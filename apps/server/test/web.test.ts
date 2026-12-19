import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppFixture } from "./helpers.js";
import {
  ASSET_JS,
  createAppFixture,
  EXPECTED_CSP,
  INDEX_HTML,
  OUTSIDE_SECRET,
  THEME_INIT,
  UUID_V4_PATTERN,
} from "./helpers.js";

function expectSecurityHeaders(response: LightMyRequestResponse): void {
  expect(response.headers["content-security-policy"]).toBe(EXPECTED_CSP);
  expect(response.headers["x-content-type-options"]).toBe("nosniff");
  expect(response.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(response.headers["strict-transport-security"]).toBeUndefined();
  expect(response.headers["x-request-id"]).toMatch(UUID_V4_PATTERN);
}

function parseJsonObject(response: LightMyRequestResponse): Record<string, unknown> {
  expect(response.headers["content-type"]).toContain("application/json");
  return JSON.parse(response.body) as Record<string, unknown>;
}

describe("web app serving", () => {
  let fixture: AppFixture;

  beforeAll(async () => {
    fixture = await createAppFixture({ version: "1.2.3" });
  });

  afterAll(async () => {
    await fixture.cleanup();
  });

  it("serves index.html and other root files with no-cache", async () => {
    const index = await fixture.app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["content-type"]).toContain("text/html");
    expect(index.headers["cache-control"]).toBe("no-cache");
    expect(index.body).toBe(INDEX_HTML);

    const script = await fixture.app.inject({ method: "GET", url: "/theme-init.js" });
    expect(script.statusCode).toBe(200);
    expect(script.headers["cache-control"]).toBe("no-cache");
    expect(script.body).toBe(THEME_INIT);
  });

  it("serves /assets files with immutable caching", async () => {
    const response = await fixture.app.inject({
      method: "GET",
      url: "/assets/app-abc123.js",
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(response.body).toBe(ASSET_JS);
  });

  it("falls back to index.html for unknown web paths and keeps /apiary as a web path", async () => {
    for (const url of ["/p/abc", "/p/abc?tab=blocks", "/apiary", "/apiary/x"]) {
      const response = await fixture.app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.headers["cache-control"]).toBe("no-cache");
      expect(response.body).toBe(INDEX_HTML);
    }
  });

  it("answers HEAD for a web path with headers and no body", async () => {
    const response = await fixture.app.inject({ method: "HEAD", url: "/p/abc" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers["cache-control"]).toBe("no-cache");
    expect(response.body).toBe("");
  });

  it("answers JSON 404 for API prefixes, missing assets and non-GET/HEAD methods", async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["GET", "/api"],
      ["GET", "/api/"],
      ["GET", "/api/x"],
      ["GET", "/api?x=1"],
      ["GET", "/v1"],
      ["GET", "/v1/nope"],
      ["GET", "/mcp"],
      ["GET", "/mcp/x"],
      ["GET", "/collab"],
      ["GET", "/collab/x"],
      ["GET", "/assets/missing.js"],
      ["GET", "/assets/missing"],
      ["GET", "/assets/"],
      ["GET", "//api/x"],
      ["POST", "/some-page"],
      ["PUT", "/p/abc"],
      ["DELETE", "/api/health"],
      ["PATCH", "/"],
    ];
    for (const [method, url] of cases) {
      const response = await fixture.app.inject({ method: method as "GET", url });
      expect(response.statusCode, `${method} ${url}`).toBe(404);
      const body = parseJsonObject(response);
      expect(body.object).toBe("error");
      expect(body.status).toBe(404);
      expect(body.code).toBe("object_not_found");
      expect(response.headers["x-request-id"]).toBe(body.request_id);
      expect(response.body).not.toContain("INDEX_HTML_MARKER");
    }
  });

  it("answers a POST to a web path with malformed JSON as JSON 404", async () => {
    const response = await fixture.app.inject({
      method: "POST",
      url: "/some-page",
      headers: { "content-type": "application/json" },
      payload: '{"broken":',
    });
    expect(response.statusCode).toBe(404);
    const body = parseJsonObject(response);
    expect(body.code).toBe("object_not_found");
  });

  it("answers malformed URLs with the standard error body and headers", async () => {
    for (const url of ["/%", "/p/%zz", "/api/%E0%A4%A"]) {
      const response = await fixture.app.inject({ method: "GET", url });
      expect(response.statusCode, url).toBe(400);
      expectSecurityHeaders(response);
      const body = parseJsonObject(response);
      expect(body.object, url).toBe("error");
      expect(body.status, url).toBe(400);
      expect(body.code, url).toBe("validation_error");
      expect(response.headers["x-request-id"], url).toBe(body.request_id);
      expect(body.request_id, url).toMatch(UUID_V4_PATTERN);
    }
  });

  it("never reads a traversal path outside the web directory", async () => {
    const attempts = [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/../../secret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/.%2e/secret.txt",
      "/%2e%2e%2fsecret.txt",
      "/assets/..%5c..%5csecret.txt",
      "/p/..%2f..%2fsecret.txt",
    ];
    for (const url of attempts) {
      const response = await fixture.app.inject({ method: "GET", url });
      expect(response.body, url).not.toContain(OUTSIDE_SECRET);
      // The test client normalizes some dot segments before the request
      // arrives; those become ordinary web paths. Anything that still looks
      // like traversal must answer a JSON 404.
      if (response.statusCode === 200) {
        expect(response.body, url).toBe(INDEX_HTML);
      } else {
        expect(response.statusCode, url).toBe(404);
        const body = parseJsonObject(response);
        expect(body.code, url).toBe("object_not_found");
      }
    }
  }, 15_000);

  it("sends security headers and a fresh request id on every response", async () => {
    const requests: ReadonlyArray<{ method: "GET" | "HEAD" | "POST"; url: string }> = [
      { method: "GET", url: "/" },
      { method: "GET", url: "/assets/app-abc123.js" },
      { method: "GET", url: "/p/abc" },
      { method: "GET", url: "/api/nope" },
      { method: "POST", url: "/some-page" },
      { method: "HEAD", url: "/p/abc" },
      { method: "GET", url: "/api/health" },
    ];
    for (const request of requests) {
      const response = await fixture.app.inject(request);
      expectSecurityHeaders(response);
    }

    const ignored = await fixture.app.inject({
      method: "GET",
      url: "/",
      headers: { "x-request-id": "client-supplied-id" },
    });
    expect(ignored.headers["x-request-id"]).toMatch(UUID_V4_PATTERN);
    expect(ignored.headers["x-request-id"]).not.toBe("client-supplied-id");
  }, 15_000);

  it("starts and answers 503 for web paths when the web build is missing", async () => {
    const missing = await createAppFixture({ webBuild: false, version: "1.2.3" });
    try {
      for (const url of ["/", "/p/abc", "/apiary"]) {
        const response = await missing.app.inject({ method: "GET", url });
        expect(response.statusCode, url).toBe(503);
        const body = parseJsonObject(response);
        expect(body.object).toBe("error");
        expect(body.status).toBe(503);
        expect(body.code).toBe("service_unavailable");
        expect(String(body.message)).toMatch(/not built/i);
        expectSecurityHeaders(response);
      }

      const health = await missing.app.inject({ method: "GET", url: "/api/health" });
      expect(health.statusCode).toBe(200);
      const missingApi = await missing.app.inject({ method: "GET", url: "/api/nope" });
      expect(missingApi.statusCode).toBe(404);
      expect(parseJsonObject(missingApi).code).toBe("object_not_found");
      const missingAsset = await missing.app.inject({
        method: "GET",
        url: "/assets/missing.js",
      });
      expect(missingAsset.statusCode).toBe(404);
    } finally {
      await missing.cleanup();
    }
  }, 15_000);
});
