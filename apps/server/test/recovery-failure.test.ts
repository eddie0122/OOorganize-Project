import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider, WebSocketStatus } from "@hocuspocus/provider";
import { createDatabase } from "@ooorganize/db";
import { applyUpdateWithRecovery, updateBlock } from "@ooorganize/editor";
import type { ServerConfig } from "@ooorganize/server";
import { buildApp } from "@ooorganize/server";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { INDEX_HTML } from "./helpers.js";

vi.mock("@ooorganize/editor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ooorganize/editor")>();
  return {
    ...actual,
    applyUpdateWithRecovery: vi.fn((...args: Parameters<typeof actual.applyUpdateWithRecovery>) =>
      actual.applyUpdateWithRecovery(...args),
    ),
  };
});

interface HttpBlock {
  id: string;
  plainText: string;
  children?: HttpBlock[];
}

function flatten(blocks: HttpBlock[] | undefined): HttpBlock[] {
  const result: HttpBlock[] = [];
  const visit = (list: HttpBlock[] | undefined): void => {
    for (const block of list ?? []) {
      result.push(block);
      visit(block.children);
    }
  };
  visit(blocks);
  return result;
}

async function waitFor<T>(
  check: () => T | undefined | Promise<T | undefined>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe("recovery failure", () => {
  it("25. catches a recovery error, still applies the update, keeps the connection and logs no page content", async () => {
    const root = await mkdtemp(join(tmpdir(), "ooorganize-recovery-failure-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const webDir = join(root, "web");
    await mkdir(webDir, { recursive: true });
    await writeFile(join(webDir, "index.html"), INDEX_HTML);
    const dataDir = join(root, "data");
    const database = await createDatabase(`pglite:${dataDir}`);
    await database.migrate();
    cleanups.push(() => database.close());
    const config: ServerConfig = Object.freeze({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      databaseUrl: `pglite:${dataDir}`,
      webDir,
      logLevel: "silent" as const,
      prototype: true,
    });
    const app = (await buildApp({ config, database, version: "test" })) as FastifyInstance;
    cleanups.push(() => app.close());
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected a TCP address");
    }
    const baseURL = `http://127.0.0.1:${address.port}`;

    const created = await fetch(`${baseURL}/api/prototype/pages`, { method: "POST" });
    expect(created.status).toBe(201);
    const { id: pageId } = (await created.json()) as { id: string };
    const inserted = await fetch(`${baseURL}/api/prototype/pages/${pageId}/blocks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        children: [{ type: "paragraph", content: "SECRET-PAGE-TEXT" }],
      }),
    });
    expect(inserted.status).toBe(200);
    const treeResponse = await fetch(`${baseURL}/api/prototype/pages/${pageId}/blocks`);
    const tree = (await treeResponse.json()) as { blocks: HttpBlock[] };
    const blockId = flatten(tree.blocks).find(
      (block) => block.plainText === "SECRET-PAGE-TEXT",
    )?.id;
    expect(blockId).toBeDefined();

    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${address.port}/collab`,
      name: pageId,
      document: doc,
    });
    cleanups.push(async () => {
      provider.destroy();
      doc.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for sync")), 8000);
      provider.on("synced", ({ state }: { state: boolean }) => {
        if (!state) return;
        clearTimeout(timer);
        resolve();
      });
      provider.on("authenticationFailed", ({ reason }: { reason: string }) => {
        clearTimeout(timer);
        reject(new Error(`Authentication failed: ${reason}`));
      });
    });
    const closeEvents: unknown[] = [];
    provider.on("close", (event: unknown) => {
      closeEvents.push(event);
    });
    await waitFor(
      () => (provider.unsyncedChanges === 0 ? true : undefined),
      5000,
      "the initial sync handshake to finish",
    );

    const warnSpy = vi.spyOn(app.log, "warn").mockImplementation(() => {});
    const mocked = vi.mocked(applyUpdateWithRecovery);
    mocked.mockReset();
    mocked.mockImplementation(() => {
      const inner = new Error("recovery exploded");
      throw Object.assign(new Error("SECRET-PAGE-TEXT outer failure"), { cause: inner });
    });

    updateBlock(doc, blockId ?? "", { content: "SECRET-PAGE-TEXT updated" }, "client");
    await waitFor(
      async () => {
        const response = await fetch(`${baseURL}/api/prototype/pages/${pageId}/blocks`);
        const body = (await response.json()) as { blocks: HttpBlock[] };
        return flatten(body.blocks).some((block) => block.plainText.includes("updated"))
          ? true
          : undefined;
      },
      8000,
      "the update to arrive after recovery threw",
    );

    const matching = warnSpy.mock.calls.filter(([entry]) => {
      if (typeof entry !== "object" || entry === null) return false;
      return (entry as Record<string, unknown>).pageId === pageId;
    });
    expect(matching).toHaveLength(1);
    const logText = JSON.stringify(matching);
    expect(logText).toContain("recovery exploded");
    expect(logText).not.toContain("SECRET-PAGE-TEXT");
    expect(logText).not.toContain("outer failure");
    expect(Object.keys(matching[0]?.[0] as Record<string, unknown>).sort()).toEqual([
      "message",
      "pageId",
    ]);
    expect(provider.configuration.websocketProvider.status).toBe(WebSocketStatus.Connected);
    expect(closeEvents).toHaveLength(0);

    updateBlock(doc, blockId ?? "", { content: "connection still open" }, "client");
    await waitFor(
      async () => {
        const response = await fetch(`${baseURL}/api/prototype/pages/${pageId}/blocks`);
        const body = (await response.json()) as { blocks: HttpBlock[] };
        return flatten(body.blocks).some((block) => block.plainText === "connection still open")
          ? true
          : undefined;
      },
      8000,
      "a second update on the same connection",
    );
    expect(provider.configuration.websocketProvider.status).toBe(WebSocketStatus.Connected);
    expect(closeEvents).toHaveLength(0);
    warnSpy.mockRestore();
  }, 40_000);
});
