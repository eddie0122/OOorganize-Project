import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "@ooorganize/server";
import { describe, expect, it } from "vitest";

const DEFAULT_WEB_DIR = fileURLToPath(new URL("../../web/dist", import.meta.url));

describe("loadConfig", () => {
  it("fills in defaults", () => {
    const config = loadConfig({});
    const dataDir = resolve("data");
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(7788);
    expect(config.dataDir).toBe(dataDir);
    expect(config.databaseUrl).toBe(`pglite:${dataDir}/db`);
    expect(config.webDir).toBe(DEFAULT_WEB_DIR);
    expect(config.logLevel).toBe("info");
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("applies overrides and resolves relative paths", () => {
    const config = loadConfig({
      OO_HOST: "0.0.0.0",
      OO_PORT: "8080",
      OO_DATA_DIR: "relative-data",
      DATABASE_URL: "postgres://user:pass@db.example.com:5432/app",
      OO_WEB_DIR: "custom-web",
      OO_LOG_LEVEL: "debug",
    });
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(8080);
    expect(config.dataDir).toBe(resolve("relative-data"));
    expect(config.databaseUrl).toBe("postgres://user:pass@db.example.com:5432/app");
    expect(config.webDir).toBe(resolve("custom-web"));
    expect(config.logLevel).toBe("debug");
  });

  it("derives the database URL from an overridden data directory", () => {
    const config = loadConfig({ OO_DATA_DIR: "other-data" });
    expect(config.databaseUrl).toBe(`pglite:${resolve("other-data")}/db`);
  });

  it("accepts all supported database URL forms and port bounds", () => {
    expect(loadConfig({ DATABASE_URL: "postgresql://u:p@h:5432/d" }).databaseUrl).toBe(
      "postgresql://u:p@h:5432/d",
    );
    expect(loadConfig({ DATABASE_URL: "pglite::memory:" }).databaseUrl).toBe("pglite::memory:");
    expect(loadConfig({ DATABASE_URL: "pglite:./local/db" }).databaseUrl).toBe("pglite:./local/db");
    expect(loadConfig({ OO_PORT: "0" }).port).toBe(0);
    expect(loadConfig({ OO_PORT: "65535" }).port).toBe(65535);
  });

  it("treats empty values as unset", () => {
    const config = loadConfig({
      OO_HOST: "",
      OO_PORT: "",
      OO_DATA_DIR: "",
      OO_WEB_DIR: "",
      OO_LOG_LEVEL: "",
    });
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(7788);
    expect(config.dataDir).toBe(resolve("data"));
    expect(config.webDir).toBe(DEFAULT_WEB_DIR);
    expect(config.logLevel).toBe("info");
  });

  it("lists every bad variable in one error without printing values", () => {
    const env = {
      OO_PORT: "70000-supersecret",
      OO_LOG_LEVEL: "verbose-supersecret",
      DATABASE_URL: "mysql://user:supersecret@example.com/db",
    };
    let thrown: unknown;
    try {
      loadConfig(env);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = thrown instanceof Error ? thrown.message : "";
    expect(message).toContain("OO_PORT");
    expect(message).toContain("OO_LOG_LEVEL");
    expect(message).toContain("DATABASE_URL");
    expect(message).not.toContain("70000");
    expect(message).not.toContain("supersecret");
    expect(message).not.toContain("verbose");
    expect(message).not.toContain("mysql");
  });

  it("rejects out-of-range and non-integer ports", () => {
    expect(() => loadConfig({ OO_PORT: "-1" })).toThrow(/OO_PORT/);
    expect(() => loadConfig({ OO_PORT: "65536" })).toThrow(/OO_PORT/);
    expect(() => loadConfig({ OO_PORT: "12.5" })).toThrow(/OO_PORT/);
    expect(() => loadConfig({ OO_PORT: "not-a-number" })).toThrow(/OO_PORT/);
  });
});
