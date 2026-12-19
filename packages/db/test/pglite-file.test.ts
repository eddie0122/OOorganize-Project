import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, users } from "@ooorganize/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

describe("pglite file persistence", () => {
  it("keeps rows across close and reopen", async () => {
    const directory = join(tmpdir(), `ooorganize-db-test-${randomUUID()}`);
    const email = `persist-${randomUUID()}@example.com`;

    const first = await createDatabase(`pglite:${directory}`);
    await first.migrate();
    await first.db.insert(users).values({ email, name: "Persisted" });
    await first.close();

    const second = await createDatabase(`pglite:${directory}`);
    const rows = await second.db.select().from(users).where(eq(users.email, email));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe("Persisted");
    expect(rows[0]?.createdAt).toBeInstanceOf(Date);
    await second.close();

    await rm(directory, { recursive: true, force: true });
  }, 60_000);
});
