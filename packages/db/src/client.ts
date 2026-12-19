import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/node-postgres";
import { migrate as migratePostgres } from "drizzle-orm/node-postgres/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { Client, Pool } from "pg";
import * as schema from "./schema.js";

/**
 * The widened Drizzle database type used by every caller. Both the
 * node-postgres and PGlite driver instances are widened to this type once,
 * inside {@link createDatabase}.
 */
export type Database = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface DatabaseHandle {
  db: Database;
  kind: "postgres" | "pglite";
  /** Applies packages/db/migrations; safe to call repeatedly. */
  migrate(): Promise<void>;
  /** Runs `select 1`; rejects when the database is unreachable. */
  ping(): Promise<void>;
  /** Closes the underlying connection; safe to call twice. */
  close(): Promise<void>;
}

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../migrations", import.meta.url));

/** Session-level advisory lock key guarding concurrent `migrate()` runs. */
const MIGRATION_LOCK_KEY = 74003;

const SUPPORTED_FORMS_MESSAGE =
  "Unsupported database URL. Supported forms: postgres://<user>:<password>@<host>:<port>/<database> (or postgresql://), pglite:<directory>, pglite::memory:";

function once(close: () => Promise<void>): () => Promise<void> {
  let closing: Promise<void> | undefined;
  return () => {
    closing ??= close();
    return closing;
  };
}

async function createPostgresDatabase(url: string): Promise<DatabaseHandle> {
  const pool = new Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 5000,
  });
  // Without an error listener, an idle connection dropped by the server
  // crashes the process.
  pool.on("error", () => {});
  const db = drizzlePostgres(pool, { schema });
  return {
    db: db as unknown as Database,
    kind: "postgres",
    async migrate() {
      // Hold a session advisory lock on one dedicated client for the whole
      // run, so two servers starting together do not race. The pool-bound
      // drizzle instance checks out its own clients, so the lock must live on
      // a separate dedicated client.
      const lockClient = new Client({
        connectionString: url,
        connectionTimeoutMillis: 5000,
      });
      // Without an error listener, an idle lock connection dropped by the
      // server crashes the process.
      lockClient.on("error", () => {});
      await lockClient.connect();
      try {
        await lockClient.query("select pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
        await migratePostgres(db, { migrationsFolder: MIGRATIONS_FOLDER });
      } finally {
        try {
          await lockClient.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
        } catch {
          // Ending the session releases the lock; a failed unlock (for example
          // because the lock connection dropped) must not hide the migration's
          // own result or error.
        }
        try {
          await lockClient.end();
        } catch {
          // The connection may already be gone.
        }
      }
    },
    async ping() {
      await pool.query("select 1");
    },
    close: once(() => pool.end()),
  };
}

async function createPgliteDatabase(dataDir: string | undefined): Promise<DatabaseHandle> {
  if (dataDir !== undefined) {
    // PGlite's NodeFS only creates the root directory itself, so create any
    // missing parents first.
    await mkdir(dataDir, { recursive: true });
  }
  const pglite = dataDir === undefined ? new PGlite() : new PGlite(dataDir);
  const db = drizzlePglite(pglite, { schema });
  return {
    db: db as unknown as Database,
    kind: "pglite",
    async migrate() {
      // PGlite is single-process; no advisory lock needed.
      await migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER });
    },
    async ping() {
      await pglite.query("select 1");
    },
    close: once(() => pglite.close()),
  };
}

/**
 * Creates a database handle from a URL:
 * - `postgres://` or `postgresql://` — a node-postgres Pool against a server.
 * - `pglite:<directory>` — an embedded PGlite storing its data in `<directory>`
 *   (missing parent directories are created).
 * - `pglite::memory:` — an in-memory PGlite.
 *
 * The thrown error for anything else deliberately does not include the URL,
 * because it can contain a password.
 */
export async function createDatabase(url: string): Promise<DatabaseHandle> {
  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
    return createPostgresDatabase(url);
  }
  if (url === "pglite::memory:") {
    return createPgliteDatabase(undefined);
  }
  if (url.startsWith("pglite:")) {
    const dataDir = url.slice("pglite:".length);
    // Reject empty paths and `:memory` typos that would otherwise create a
    // directory on disk instead of using an in-memory database.
    if (dataDir.length > 0 && !dataDir.startsWith(":")) {
      return createPgliteDatabase(dataDir);
    }
  }
  throw new Error(SUPPORTED_FORMS_MESSAGE);
}
