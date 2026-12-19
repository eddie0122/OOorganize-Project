import { readFileSync } from "node:fs";
import type { DatabaseHandle } from "@ooorganize/db";
import { createDatabase } from "@ooorganize/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

/** How long a signal-triggered shutdown may take before the process forces exit. */
const FORCE_EXIT_TIMEOUT_MS = 10_000;

function readVersion(): string {
  const packageJson = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version?: string };
  return packageJson.version ?? "0.0.0";
}

/**
 * Shuts the server down on SIGINT and SIGTERM: stop accepting requests,
 * close the app, close the database, exit 0. A second signal during the
 * shutdown does not run the cleanup twice. A shutdown that takes longer than
 * {@link FORCE_EXIT_TIMEOUT_MS} forces exit 1.
 */
function registerShutdown(app: FastifyInstance, database: DatabaseHandle): void {
  let cleanup: Promise<void> | undefined;
  const shutdown = (): void => {
    if (cleanup === undefined) {
      cleanup = runCleanup(app, database);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function runCleanup(app: FastifyInstance, database: DatabaseHandle): Promise<void> {
  const forceExit = setTimeout(() => {
    console.error("ooorganize: shutdown timed out, forcing exit");
    process.exit(1);
  }, FORCE_EXIT_TIMEOUT_MS);
  try {
    await app.close();
    await database.close();
    clearTimeout(forceExit);
    process.exit(0);
  } catch (error) {
    clearTimeout(forceExit);
    const message = error instanceof Error ? errorMessage(error) : String(error);
    console.error(`ooorganize: shutdown failed: ${message.replace(/\s+/g, " ").trim()}`);
    process.exit(1);
  }
}

async function closeQuietly(
  app: FastifyInstance | undefined,
  database: DatabaseHandle | undefined,
): Promise<void> {
  try {
    await app?.close();
  } catch {
    // The process is leaving anyway.
  }
  try {
    await database?.close();
  } catch {
    // The process is leaving anyway.
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0) {
      return message;
    }
    if (error instanceof AggregateError && error.errors.length > 0) {
      const parts = [
        ...new Set(
          error.errors
            .map(errorMessage)
            .filter((part) => part.length > 0 && part !== "Unknown error"),
        ),
      ];
      if (parts.length > 0) {
        return parts.join("; ");
      }
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
    return error.name || "Unknown error";
  }
  const text = String(error).trim();
  return text.length > 0 ? text : "Unknown error";
}

function oneLine(error: unknown): string {
  const message = errorMessage(error);
  return message.replace(/\s+/g, " ").trim();
}

async function main(): Promise<void> {
  let app: FastifyInstance | undefined;
  let database: DatabaseHandle | undefined;
  try {
    const config = loadConfig();
    database = await createDatabase(config.databaseUrl);
    await database.migrate();
    app = await buildApp({ config, database, version: readVersion() });
    await app.listen({ host: config.host, port: config.port });
    registerShutdown(app, database);
  } catch (error) {
    // One clear line; the message must not contain the database password.
    console.error(`ooorganize: startup failed: ${oneLine(error)}`);
    await closeQuietly(app, database);
    process.exitCode = 1;
  }
}

await main();
