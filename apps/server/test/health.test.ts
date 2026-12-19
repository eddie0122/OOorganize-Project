import { afterEach, describe, expect, it } from "vitest";
import type { AppFixture } from "./helpers.js";
import { createAppFixture, UUID_V4_PATTERN } from "./helpers.js";

describe("GET /api/health", () => {
  let fixture: AppFixture | undefined;

  afterEach(async () => {
    await fixture?.cleanup();
    fixture = undefined;
  });

  it("reports ok when the database ping succeeds", async () => {
    fixture = await createAppFixture({ version: "1.2.3" });
    const response = await fixture.app.inject({ method: "GET", url: "/api/health" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body)).toEqual({
      status: "ok",
      database: "ok",
      version: "1.2.3",
    });
    expect(response.headers["x-request-id"]).toMatch(UUID_V4_PATTERN);
  }, 15_000);

  it("reports 503 when the database ping rejects", async () => {
    fixture = await createAppFixture({
      version: "1.2.3",
      ping: async () => {
        throw new Error("database is down");
      },
    });
    const started = Date.now();
    const response = await fixture.app.inject({ method: "GET", url: "/api/health" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(response.statusCode).toBe(503);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(response.body)).toEqual({
      status: "error",
      database: "unreachable",
      version: "1.2.3",
    });
  }, 15_000);

  it("reports 503 after about two seconds when the ping hangs, and handles a late rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    let rejectPing: ((error: Error) => void) | undefined;
    try {
      fixture = await createAppFixture({
        version: "1.2.3",
        ping: () =>
          new Promise<void>((_resolve, reject) => {
            rejectPing = reject;
          }),
      });
      const started = Date.now();
      const response = await fixture.app.inject({ method: "GET", url: "/api/health" });
      const elapsed = Date.now() - started;
      expect(response.statusCode).toBe(503);
      expect(elapsed).toBeGreaterThanOrEqual(1900);
      expect(elapsed).toBeLessThan(8000);
      expect(JSON.parse(response.body)).toEqual({
        status: "error",
        database: "unreachable",
        version: "1.2.3",
      });
      rejectPing?.(new Error("late ping failure"));
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  }, 15_000);

  it("ignores a client-supplied request id", async () => {
    fixture = await createAppFixture();
    const response = await fixture.app.inject({
      method: "GET",
      url: "/api/health",
      headers: { "x-request-id": "client-supplied-id" },
    });
    const header = response.headers["x-request-id"];
    expect(typeof header).toBe("string");
    expect(header).toMatch(UUID_V4_PATTERN);
    expect(header).not.toBe("client-supplied-id");
  }, 15_000);
});
