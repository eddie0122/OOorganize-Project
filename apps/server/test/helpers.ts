import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseHandle } from "@ooorganize/db";
import { createDatabase } from "@ooorganize/db";
import type { LogLevel, ServerConfig } from "@ooorganize/server";
import { buildApp } from "@ooorganize/server";
import type { FastifyInstance } from "fastify";

export const INDEX_HTML = "<!doctype html><html><body>INDEX_HTML_MARKER</body></html>";
export const THEME_INIT = "globalThis.__theme = 'light';";
export const ASSET_JS = "console.log('asset');";
export const OUTSIDE_SECRET = "TOP_SECRET_OUTSIDE_WEB";

export const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; font-src 'self' data:; connect-src 'self'; frame-src https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

export interface AppFixtureOptions {
  readonly version?: string;
  /** Set to false to leave the web build directory missing. */
  readonly webBuild?: boolean;
  readonly ping?: () => Promise<void>;
  readonly logLevel?: LogLevel;
  readonly prototype?: boolean;
}

export interface AppFixture {
  readonly app: FastifyInstance;
  readonly database: DatabaseHandle;
  readonly config: ServerConfig;
  readonly root: string;
  readonly webDir: string;
  cleanup(): Promise<void>;
}

export async function createAppFixture(options: AppFixtureOptions = {}): Promise<AppFixture> {
  const root = await mkdtemp(join(tmpdir(), "ooorganize-server-test-"));
  const webDir = join(root, "web");
  if (options.webBuild !== false) {
    await mkdir(join(webDir, "assets"), { recursive: true });
    await writeFile(join(webDir, "index.html"), INDEX_HTML);
    await writeFile(join(webDir, "theme-init.js"), THEME_INIT);
    await writeFile(join(webDir, "assets", "app-abc123.js"), ASSET_JS);
  }
  await writeFile(join(root, "secret.txt"), OUTSIDE_SECRET);

  const baseDatabase = await createDatabase("pglite::memory:");
  const database: DatabaseHandle =
    options.ping === undefined ? baseDatabase : { ...baseDatabase, ping: options.ping };

  const config: ServerConfig = Object.freeze({
    host: "127.0.0.1",
    port: 0,
    dataDir: root,
    databaseUrl: "pglite::memory:",
    webDir,
    logLevel: options.logLevel ?? "silent",
    prototype: options.prototype ?? false,
  });

  const app = await buildApp({
    config,
    database,
    version: options.version ?? "0.0.0",
  });

  let closed = false;
  return {
    app,
    database,
    config,
    root,
    webDir,
    async cleanup() {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await app.close();
      } finally {
        await baseDatabase.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}
