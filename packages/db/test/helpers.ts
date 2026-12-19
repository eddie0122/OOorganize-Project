import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "@ooorganize/db";
import { createDatabase } from "@ooorganize/db";
import { Client } from "pg";

export interface TestDatabase {
  handle: DatabaseHandle;
  cleanup: () => Promise<void>;
}

/**
 * Creates a migrated test database. By default an in-memory PGlite is used.
 * When TEST_DATABASE_URL is set, a fresh database with a unique random name
 * is created on that server, migrated, and dropped again on cleanup.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl === undefined || serverUrl === "") {
    const handle = await createDatabase("pglite::memory:");
    await handle.migrate();
    return { handle, cleanup: () => handle.close() };
  }
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const creator = new Client({ connectionString: serverUrl });
  await creator.connect();
  try {
    await creator.query(`create database "${name}"`);
  } finally {
    await creator.end();
  }
  const databaseUrl = new URL(serverUrl);
  databaseUrl.pathname = `/${name}`;
  const handle = await createDatabase(databaseUrl.toString());
  try {
    await handle.migrate();
  } catch (error) {
    await handle.close();
    throw error;
  }
  return {
    handle,
    cleanup: async () => {
      await handle.close();
      const dropper = new Client({ connectionString: serverUrl });
      await dropper.connect();
      try {
        await dropper.query(`drop database if exists "${name}"`);
      } finally {
        await dropper.end();
      }
    },
  };
}
