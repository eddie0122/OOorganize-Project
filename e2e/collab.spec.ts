import { type BrowserContext, chromium, expect, type Page, test } from "@playwright/test";
import { removeServerDir, startCollabServer } from "./collabServer.js";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const END = `${MOD}+End`;
const MOVE_BLOCK_DOWN = `Shift+${MOD}+ArrowDown`;

interface BlockNode {
  id: string;
  type: string;
  content?: unknown;
  children?: BlockNode[];
}

interface EditorWindow extends Window {
  __ooEditor?: { editor: { document: BlockNode[] }; doc: unknown };
}

function documentText(blocks: BlockNode[]): string {
  const contentText = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const record = item as { text?: unknown; content?: unknown };
          return (
            (typeof record.text === "string" ? record.text : "") +
            (Array.isArray(record.content) ? contentText(record.content) : "")
          );
        }
        return "";
      })
      .join("");
  };
  return blocks
    .map((block) => `${contentText(block.content)}${documentText(block.children ?? [])}`)
    .join("\n");
}

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => {
    errors.push(`pageerror: ${error.message}`);
  });
  return errors;
}

const CONNECTION_ERROR =
  /WebSocket|websocket|ERR_CONNECTION_REFUSED|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|Failed to fetch|net::ERR|Connection closed/i;

function unexpectedErrors(errors: string[], allowConnectionErrors: boolean): string[] {
  return allowConnectionErrors
    ? errors.filter((message) => !CONNECTION_ERROR.test(message))
    : errors;
}

async function waitForEditor(page: Page): Promise<void> {
  await expect(page.locator(".bn-editor")).toBeVisible({ timeout: 15_000 });
  await page.waitForFunction(() => Boolean((window as unknown as EditorWindow).__ooEditor));
}

async function getDocument(page: Page): Promise<BlockNode[]> {
  return page.evaluate(() => {
    const editor = (window as unknown as EditorWindow).__ooEditor?.editor;
    if (!editor) throw new Error("window.__ooEditor.editor is missing");
    return editor.document;
  });
}

async function waitForText(page: Page, text: string, timeout = 15_000): Promise<void> {
  await expect.poll(async () => documentText(await getDocument(page)), { timeout }).toContain(text);
}

function flattenText(blocks: Array<{ plainText?: string; children?: unknown }>): string {
  const parts: string[] = [];
  const visit = (list: Array<{ plainText?: string; children?: unknown }>): void => {
    for (const block of list) {
      parts.push(block.plainText ?? "");
      if (Array.isArray(block.children)) visit(block.children);
    }
  };
  visit(blocks);
  return parts.join("\n");
}

async function api<T>(
  baseURL: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const response = await fetch(`${baseURL}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: (text ? JSON.parse(text) : undefined) as T };
}

async function createPage(baseURL: string): Promise<string> {
  const result = await api<{ id: string }>(baseURL, "POST", "/api/prototype/pages");
  expect(result.status).toBe(201);
  return result.json.id;
}

async function waitForAllText(baseURL: string, pageId: string, expected: string[]): Promise<void> {
  await expect
    .poll(
      async () => {
        const result = await api<{ blocks: Array<{ plainText?: string; children?: unknown }> }>(
          baseURL,
          "GET",
          `/api/prototype/pages/${pageId}/blocks`,
        );
        const text = result.status === 200 ? flattenText(result.json.blocks) : "";
        return expected.every((part) => text.includes(part));
      },
      { timeout: 20_000 },
    )
    .toBe(true);
}

interface TreeBlock {
  id: string;
  type: string;
  plainText: string;
  children?: TreeBlock[];
}

async function getTree(baseURL: string, pageId: string): Promise<TreeBlock[]> {
  const result = await api<{ blocks: TreeBlock[] }>(
    baseURL,
    "GET",
    `/api/prototype/pages/${pageId}/blocks`,
  );
  expect(result.status).toBe(200);
  return result.json.blocks;
}

function collectTree(blocks: TreeBlock[]): TreeBlock[] {
  const result: TreeBlock[] = [];
  const visit = (list: TreeBlock[]): void => {
    for (const block of list) {
      result.push(block);
      if (block.children) visit(block.children);
    }
  };
  visit(blocks);
  return result;
}

test.describe("live prototype collab", () => {
  test("1. two browsers and an HTTP insert survive a server restart", async ({ browser }) => {
    const root = await startCollabServer();
    const server = root;
    const contexts: BrowserContext[] = [];
    try {
      const pageId = await createPage(server.baseURL);
      const open = async (url: string) => {
        const context = await browser.newContext();
        contexts.push(context);
        const page = await context.newPage();
        const pageErrors = trackErrors(page);
        await page.goto(`${url}/prototype/page/${pageId}`);
        await waitForEditor(page);
        return { page, pageErrors };
      };
      const a = await open(server.baseURL);
      const b = await open(server.baseURL);

      await a.page.locator(".bn-editor").click();
      await a.page.keyboard.type("Alpha");
      await waitForText(b.page, "Alpha");

      await b.page.locator(".bn-editor").click();
      await b.page.keyboard.press(END);
      await b.page.keyboard.press("Enter");

      const httpInsert = api(server.baseURL, "POST", `/api/prototype/pages/${pageId}/blocks`, {
        children: [{ type: "paragraph", content: "From HTTP" }],
      });
      await Promise.all([
        a.page.keyboard.type(" more"),
        b.page.keyboard.type("Beta"),
        httpInsert.then((result) => expect(result.status).toBe(200)),
      ]);

      for (const page of [a.page, b.page]) {
        for (const text of ["Alpha", "Beta", "From HTTP"]) {
          await waitForText(page, text);
        }
      }
      await waitForAllText(server.baseURL, pageId, ["Alpha", "Beta", "From HTTP"]);

      await server.stop();
      for (const page of [a.page, b.page]) {
        await expect(page.getByText("Reconnecting")).toBeVisible({ timeout: 10_000 });
      }
      const restarted = await startCollabServer({
        port: server.port,
        dataDir: server.dataDir,
        root: server.root,
      });
      try {
        for (const page of [a.page, b.page]) {
          await expect(page.getByText("Connected")).toBeVisible({ timeout: 20_000 });
        }
        await a.page.locator(".bn-editor").click();
        await a.page.keyboard.press(END);
        await a.page.keyboard.type(" After restart");
        await b.page.locator(".bn-editor").click();
        await b.page.keyboard.press(END);
        await b.page.keyboard.type(" Again");
        for (const page of [a.page, b.page]) {
          for (const text of ["Alpha", "Beta", "From HTTP", "After restart", "Again"]) {
            await waitForText(page, text);
          }
        }
        await waitForAllText(server.baseURL, pageId, [
          "Alpha",
          "Beta",
          "From HTTP",
          "After restart",
          "Again",
        ]);
        expect(unexpectedErrors([...a.pageErrors, ...b.pageErrors], true)).toEqual([]);
      } finally {
        await restarted.stop();
      }
    } finally {
      for (const context of contexts) {
        await context.close();
      }
      await server.stop();
      await removeServerDir(server.root);
    }
  });

  test("2. opening a new page in two browsers leaves one empty paragraph", async ({
    browser,
    baseURL,
  }) => {
    const url = baseURL ?? "";
    const pageId = await createPage(url);
    const contexts = [await browser.newContext(), await browser.newContext()];
    try {
      const pages = await Promise.all(
        contexts.map(async (context) => {
          const page = await context.newPage();
          const errors = trackErrors(page);
          await page.goto(`${url}/prototype/page/${pageId}`);
          await waitForEditor(page);
          return { page, errors };
        }),
      );
      for (const item of pages) {
        const blocks = await getDocument(item.page);
        expect(blocks).toHaveLength(1);
        expect(blocks[0]?.type).toBe("paragraph");
        expect(documentText(blocks)).toBe("");
      }
      const [first, second] = await Promise.all(pages.map((item) => getDocument(item.page)));
      expect(first?.[0]?.id).toBe(second?.[0]?.id);
      const blocks = await api<{ blocks: unknown[] }>(
        url,
        "GET",
        `/api/prototype/pages/${pageId}/blocks`,
      );
      expect(blocks.json.blocks).toHaveLength(1);
      for (const item of pages) {
        expect(unexpectedErrors(item.errors, false)).toEqual([]);
      }
    } finally {
      for (const context of contexts) await context.close();
    }
  });

  test("3. offline typing syncs after coming back online", async ({ browser, baseURL }) => {
    const url = baseURL ?? "";
    const pageId = await createPage(url);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const errors = trackErrors(page);
      await page.goto(`${url}/prototype/page/${pageId}`);
      await waitForEditor(page);

      await context.setOffline(true);
      await page.locator(".bn-editor").click();
      await page.keyboard.type("offline typing");
      await waitForText(page, "offline typing");
      await context.setOffline(false);

      await waitForAllText(url, pageId, ["offline typing"]);
      await expect(page.getByText("Connected")).toBeVisible({ timeout: 20_000 });
      expect(unexpectedErrors(errors, true)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("4. works on a plain-HTTP non-localhost address", async ({ baseURL }) => {
    const port = new URL(baseURL ?? "http://127.0.0.1").port;
    const launchEnv = { ...process.env };
    for (const key of [
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
    ]) {
      delete launchEnv[key];
    }
    const browser = await chromium.launch({
      headless: true,
      args: ["--host-resolver-rules=MAP oo.test 127.0.0.1", "--no-proxy-server"],
      env: {
        ...launchEnv,
        LD_LIBRARY_PATH: process.env.OO_CHROMIUM_LIBS ?? process.env.LD_LIBRARY_PATH ?? "",
      },
    });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const errors = trackErrors(page);
      await page.goto(`http://oo.test:${port}/prototype/editor`);
      const secure = await page.evaluate(() => window.isSecureContext);
      expect(secure).toBe(false);
      await page.getByRole("button", { name: "New prototype page" }).click();
      await page.waitForURL(/\/prototype\/page\/[0-9a-f-]+$/);
      await waitForEditor(page);
      await expect(page.getByText("Connected")).toBeVisible({ timeout: 15_000 });
      const pageId = page.url().split("/").pop() ?? "";
      await page.locator(".bn-editor").click();
      await page.keyboard.type("insecure works");
      await waitForAllText(baseURL ?? "", pageId, ["insecure works"]);
      expect(unexpectedErrors(errors, false)).toEqual([]);
    } finally {
      await context.close();
      await browser.close();
    }
  });

  test("5. shows no console errors during a normal live edit", async ({ browser, baseURL }) => {
    const url = baseURL ?? "";
    const pageId = await createPage(url);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const errors = trackErrors(page);
      await page.goto(`${url}/prototype/page/${pageId}`);
      await waitForEditor(page);
      await page.locator(".bn-editor").click();
      await page.keyboard.type("clean console");
      await waitForAllText(url, pageId, ["clean console"]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("6. offline Tab nesting and concurrent heading changes merge without loss", async ({
    browser,
    baseURL,
  }) => {
    const url = baseURL ?? "";
    const pageId = await createPage(url);
    const setup = await api(url, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [
        { type: "paragraph", content: "Parent" },
        { type: "paragraph", content: "Heading candidate" },
      ],
    });
    expect(setup.status).toBe(200);
    const contexts = [await browser.newContext(), await browser.newContext()];
    try {
      const pages = await Promise.all(
        contexts.map(async (context) => {
          const page = await context.newPage();
          const errors = trackErrors(page);
          await page.goto(`${url}/prototype/page/${pageId}`);
          await waitForEditor(page);
          await waitForText(page, "Parent");
          await waitForText(page, "Heading candidate");
          return { page, errors };
        }),
      );
      const [a, b] = pages;
      if (!a || !b) throw new Error("missing pages");

      const turnIntoHeading = async (page: Page) => {
        await page.getByText("Heading candidate", { exact: true }).click();
        await page.keyboard.press("Home");
        await page.keyboard.type("/heading");
        const menu = page.locator("#bn-suggestion-menu");
        await expect(menu).toBeVisible();
        await menu.getByRole("option", { name: /^Heading 1/ }).click();
      };
      const addNestedChild = async (page: Page, text: string) => {
        await page.getByText("Parent", { exact: true }).click();
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        await page.keyboard.press("Tab");
        await page.keyboard.type(text);
      };

      await contexts[0]?.setOffline(true);
      await addNestedChild(a.page, "Nested A");
      await turnIntoHeading(a.page);
      await waitForText(a.page, "Nested A");
      await waitForText(a.page, "Heading candidate");

      await addNestedChild(b.page, "Nested B");
      await turnIntoHeading(b.page);
      await waitForText(b.page, "Nested B");

      await contexts[0]?.setOffline(false);
      for (const page of [a.page, b.page]) {
        for (const text of ["Parent", "Nested A", "Nested B", "Heading candidate"]) {
          await waitForText(page, text, 20_000);
        }
        await expect(page.getByText("Connected")).toBeVisible({ timeout: 20_000 });
      }
      await waitForAllText(url, pageId, ["Parent", "Nested A", "Nested B", "Heading candidate"]);

      for (const page of [a.page, b.page]) {
        const blocks = await getDocument(page);
        const ownText = (block: BlockNode) => documentText([{ ...block, children: [] }]);
        const parent = blocks.find((block) => ownText(block) === "Parent");
        expect(parent).toBeDefined();
        const childTexts = (parent?.children ?? []).map(ownText).filter((text) => text.length > 0);
        expect(childTexts.sort()).toEqual(["Nested A", "Nested B"]);
        const heading = blocks.find((block) => ownText(block).startsWith("Heading candidate"));
        expect(heading?.type).toBe("heading");
      }

      interface TreeBlock {
        type: string;
        plainText: string;
        children: TreeBlock[];
      }
      const tree = await api<{ blocks: TreeBlock[] }>(
        url,
        "GET",
        `/api/prototype/pages/${pageId}/blocks`,
      );
      const all: TreeBlock[] = [];
      const visit = (list: TreeBlock[]) => {
        for (const block of list) {
          all.push(block);
          visit(block.children);
        }
      };
      visit(tree.json.blocks);
      const parentNode = all.find((block) => block.plainText === "Parent");
      const tableChildTexts = (parentNode?.children ?? [])
        .map((child) => child.plainText)
        .filter((text) => text.length > 0);
      expect(tableChildTexts.sort()).toEqual(["Nested A", "Nested B"]);
      expect(all.find((block) => block.plainText === "Heading candidate")?.type).toBe("heading");

      for (const item of pages) {
        expect(unexpectedErrors(item.errors, true)).toEqual([]);
      }
    } finally {
      for (const context of contexts) await context.close();
    }
  });

  test("7. offline typing and a nested child survive a block moved meanwhile", async ({
    browser,
    baseURL,
  }) => {
    const url = baseURL ?? "";
    const pageId = await createPage(url);
    const setup = await api(url, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [
        { type: "paragraph", content: "Parent" },
        { type: "paragraph", content: "Moved" },
      ],
    });
    expect(setup.status).toBe(200);
    const contexts = [await browser.newContext(), await browser.newContext()];
    try {
      const pages = await Promise.all(
        contexts.map(async (context) => {
          const page = await context.newPage();
          const errors = trackErrors(page);
          await page.goto(`${url}/prototype/page/${pageId}`);
          await waitForEditor(page);
          await waitForText(page, "Parent");
          await waitForText(page, "Moved");
          return { page, errors };
        }),
      );
      const [a, b] = pages;
      if (!a || !b) throw new Error("missing pages");

      await contexts[0]?.setOffline(true);
      await a.page.getByText("Moved", { exact: true }).click();
      await a.page.keyboard.press("End");
      await a.page.keyboard.type(" cat cat");
      await a.page.keyboard.press("Enter");
      await a.page.keyboard.press("Tab");
      await a.page.keyboard.type("child child");
      await waitForText(a.page, "Moved cat cat");
      await waitForText(a.page, "child child");

      await b.page.getByText("Moved", { exact: true }).click();
      await b.page.keyboard.press("Tab");
      await expect
        .poll(
          async () => {
            const tree = await getTree(url, pageId);
            const parent = tree.find((block) => block.plainText === "Parent");
            return (parent?.children ?? []).some((child) => child.plainText === "Moved");
          },
          { timeout: 20_000 },
        )
        .toBe(true);

      await contexts[0]?.setOffline(false);
      const ownText = (block: BlockNode) => documentText([{ ...block, children: [] }]);
      for (const item of pages) {
        await expect(item.page.getByText("Connected")).toBeVisible({ timeout: 20_000 });
        for (const text of ["Moved cat cat", "child child"]) {
          await waitForText(item.page, text, 20_000);
        }
        await expect
          .poll(
            async () => {
              const blocks = await getDocument(item.page);
              const parent = blocks.find((block) => ownText(block) === "Parent");
              const moved = (parent?.children ?? []).find(
                (block) => ownText(block) === "Moved cat cat",
              );
              const childTexts = (moved?.children ?? [])
                .map(ownText)
                .filter((text) => text.length > 0);
              return childTexts.length === 1 && childTexts[0] === "child child";
            },
            { timeout: 20_000 },
          )
          .toBe(true);
        const blocks = await getDocument(item.page);
        const parent = blocks.find((block) => ownText(block) === "Parent");
        const moved = (parent?.children ?? []).find((block) => ownText(block) === "Moved cat cat");
        expect(moved).toBeDefined();
        const childTexts = (moved?.children ?? []).map(ownText).filter((text) => text.length > 0);
        expect(childTexts).toEqual(["child child"]);
        const text = documentText(blocks);
        expect(text.split("cat cat").length - 1).toBe(1);
        expect(text.split("Moved").length - 1).toBe(1);
        expect(text.split("child child").length - 1).toBe(1);
      }
      await expect
        .poll(
          async () => {
            const all = collectTree(await getTree(url, pageId));
            const parent = all.find((block) => block.plainText === "Parent");
            const moved = (parent?.children ?? []).find(
              (block) => block.plainText === "Moved cat cat",
            );
            const childTexts = (moved?.children ?? [])
              .map((child) => child.plainText)
              .filter((text) => text.length > 0);
            const text = all.map((block) => block.plainText).join("\n");
            return (
              childTexts.length === 1 &&
              childTexts[0] === "child child" &&
              text.split("cat cat").length - 1 === 1 &&
              text.split("child child").length - 1 === 1 &&
              all.filter((block) => block.plainText.includes("Moved")).length === 1
            );
          },
          { timeout: 20_000 },
        )
        .toBe(true);
      for (const item of pages) {
        expect(unexpectedErrors(item.errors, true)).toEqual([]);
      }
    } finally {
      for (const context of contexts) await context.close();
    }
  });

  test("8. an offline move of a block typed in online recovers with roles swapped", async ({
    browser,
    baseURL,
  }) => {
    const url = baseURL ?? "";
    const pageId = await createPage(url);
    const setup = await api(url, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [
        { type: "paragraph", content: "Parent" },
        { type: "paragraph", content: "Moved" },
      ],
    });
    expect(setup.status).toBe(200);
    const contexts = [await browser.newContext(), await browser.newContext()];
    try {
      const pages = await Promise.all(
        contexts.map(async (context) => {
          const page = await context.newPage();
          const errors = trackErrors(page);
          await page.goto(`${url}/prototype/page/${pageId}`);
          await waitForEditor(page);
          await waitForText(page, "Parent");
          await waitForText(page, "Moved");
          return { page, errors };
        }),
      );
      const [a, b] = pages;
      if (!a || !b) throw new Error("missing pages");
      const ownText = (block: BlockNode) => documentText([{ ...block, children: [] }]);

      await contexts[1]?.setOffline(true);
      await b.page.getByText("Moved", { exact: true }).click();
      await b.page.keyboard.press("Tab");
      await expect
        .poll(
          async () => {
            const blocks = await getDocument(b.page);
            const parent = blocks.find((block) => ownText(block) === "Parent");
            return (parent?.children ?? []).some((child) => ownText(child) === "Moved");
          },
          { timeout: 10_000 },
        )
        .toBe(true);

      await a.page.getByText("Moved", { exact: true }).click();
      await a.page.keyboard.press("End");
      await a.page.keyboard.type(" cat cat");
      await waitForAllText(url, pageId, ["Moved cat cat"]);

      await contexts[1]?.setOffline(false);
      for (const item of pages) {
        await expect(item.page.getByText("Connected")).toBeVisible({ timeout: 20_000 });
        for (const text of ["Moved cat cat"]) {
          await waitForText(item.page, text, 20_000);
        }
        await expect
          .poll(
            async () => {
              const blocks = await getDocument(item.page);
              const parent = blocks.find((block) => ownText(block) === "Parent");
              return (parent?.children ?? []).some((block) => ownText(block) === "Moved cat cat");
            },
            { timeout: 20_000 },
          )
          .toBe(true);
        const blocks = await getDocument(item.page);
        const parent = blocks.find((block) => ownText(block) === "Parent");
        const moved = (parent?.children ?? []).find((block) => ownText(block) === "Moved cat cat");
        expect(moved).toBeDefined();
        const text = documentText(blocks);
        expect(text.split("cat cat").length - 1).toBe(1);
        expect(text.split("Moved").length - 1).toBe(1);
      }
      await expect
        .poll(
          async () => {
            const all = collectTree(await getTree(url, pageId));
            const parent = all.find((block) => block.plainText === "Parent");
            const moved = (parent?.children ?? []).find(
              (block) => block.plainText === "Moved cat cat",
            );
            const text = all.map((block) => block.plainText).join("\n");
            return (
              moved !== undefined &&
              text.split("cat cat").length - 1 === 1 &&
              all.filter((block) => block.plainText.includes("Moved")).length === 1
            );
          },
          { timeout: 20_000 },
        )
        .toBe(true);
      for (const item of pages) {
        expect(unexpectedErrors(item.errors, true)).toEqual([]);
      }
    } finally {
      for (const context of contexts) await context.close();
    }
  });

  test("9. two browsers typing in the same empty block show each letter once", async ({
    browser,
    baseURL,
  }) => {
    const url = baseURL ?? "";
    const pageId = await createPage(url);
    const contexts = [await browser.newContext(), await browser.newContext()];
    try {
      const pages = await Promise.all(
        contexts.map(async (context) => {
          const page = await context.newPage();
          const errors = trackErrors(page);
          await page.goto(`${url}/prototype/page/${pageId}`);
          await waitForEditor(page);
          return { page, errors };
        }),
      );
      const [a, b] = pages;
      if (!a || !b) throw new Error("missing pages");
      const sortedText = (text: string): string => [...text.replace(/\s/g, "")].sort().join("");
      const expected = sortedText("annaben");

      await Promise.all([
        a.page.locator(".bn-editor").click(),
        b.page.locator(".bn-editor").click(),
      ]);
      await Promise.all([
        a.page.keyboard.type("anna", { delay: 40 }),
        b.page.keyboard.type("ben", { delay: 40 }),
      ]);

      for (const item of pages) {
        await expect
          .poll(async () => sortedText(documentText(await getDocument(item.page))), {
            timeout: 20_000,
          })
          .toBe(expected);
      }
      await expect
        .poll(
          async () => {
            const result = await api<{ blocks: Array<{ plainText?: string; children?: unknown }> }>(
              url,
              "GET",
              `/api/prototype/pages/${pageId}/blocks`,
            );
            return result.status === 200 ? sortedText(flattenText(result.json.blocks)) : "";
          },
          { timeout: 20_000 },
        )
        .toBe(expected);
      await expect
        .poll(
          async () => {
            const texts = await Promise.all(
              pages.map(async (item) => documentText(await getDocument(item.page))),
            );
            const result = await api<{ blocks: Array<{ plainText?: string; children?: unknown }> }>(
              url,
              "GET",
              `/api/prototype/pages/${pageId}/blocks`,
            );
            const httpText = result.status === 200 ? flattenText(result.json.blocks) : null;
            const first = texts[0];
            return first !== undefined &&
              texts.every((text) => text === first) &&
              httpText === first
              ? first
              : null;
          },
          { timeout: 20_000 },
        )
        .not.toBeNull();
      const finalText = documentText(await getDocument(a.page));
      expect(sortedText(finalText)).toBe(expected);
      expect(finalText.length).toBe("annaben".length);
      for (const item of pages) {
        expect(unexpectedErrors(item.errors, true)).toEqual([]);
      }
    } finally {
      for (const context of contexts) await context.close();
    }
  });

  test("10. typing offline in a passed block stays in that block after a move", async ({
    browser,
    baseURL,
  }) => {
    const url = baseURL ?? "";
    const pageId = await createPage(url);
    const setup = await api(url, "POST", `/api/prototype/pages/${pageId}/blocks`, {
      children: [
        { type: "paragraph", content: "First" },
        { type: "paragraph", content: "Second" },
        { type: "paragraph", content: "Third" },
      ],
    });
    expect(setup.status).toBe(200);
    const contexts = [await browser.newContext(), await browser.newContext()];
    try {
      const pages = await Promise.all(
        contexts.map(async (context) => {
          const page = await context.newPage();
          const errors = trackErrors(page);
          await page.goto(`${url}/prototype/page/${pageId}`);
          await waitForEditor(page);
          await waitForText(page, "First");
          await waitForText(page, "Second");
          await waitForText(page, "Third");
          return { page, errors };
        }),
      );
      const [a, b] = pages;
      if (!a || !b) throw new Error("missing pages");
      const ownText = (block: BlockNode) => documentText([{ ...block, children: [] }]);
      const nonEmptyTexts = async (page: Page): Promise<string[]> =>
        (await getDocument(page)).map(ownText).filter((text) => text.length > 0);
      const secondId = (await getDocument(a.page)).find((block) => ownText(block) === "Second")?.id;
      expect(secondId).toBeDefined();

      await contexts[1]?.setOffline(true);
      await b.page.getByText("Second", { exact: true }).click();
      await b.page.keyboard.press("End");
      await b.page.keyboard.type(" cat cat");
      await waitForText(b.page, "Second cat cat");

      await a.page.getByText("First", { exact: true }).click();
      await a.page.keyboard.press(MOVE_BLOCK_DOWN);
      await a.page.keyboard.press(MOVE_BLOCK_DOWN);
      await expect
        .poll(async () => nonEmptyTexts(a.page), { timeout: 10_000 })
        .toEqual(["Second", "Third", "First"]);

      await contexts[1]?.setOffline(false);
      for (const item of pages) {
        await expect(item.page.getByText("Connected")).toBeVisible({ timeout: 20_000 });
        await expect
          .poll(
            async () => {
              const blocks = await getDocument(item.page);
              const second = blocks.find((block) => block.id === secondId);
              const text = documentText(blocks);
              return (
                second !== undefined &&
                ownText(second) === "Second cat cat" &&
                text.split("cat cat").length - 1 === 1
              );
            },
            { timeout: 20_000 },
          )
          .toBe(true);
        await expect
          .poll(async () => nonEmptyTexts(item.page), { timeout: 20_000 })
          .toEqual(["Second cat cat", "Third", "First"]);
      }
      await expect
        .poll(
          async () => {
            const all = collectTree(await getTree(url, pageId));
            const second = all.find((block) => block.id === secondId);
            const text = all.map((block) => block.plainText).join("\n");
            const texts = all.map((block) => block.plainText).filter((value) => value.length > 0);
            return (
              second?.plainText === "Second cat cat" &&
              text.split("cat cat").length - 1 === 1 &&
              JSON.stringify(texts) === JSON.stringify(["Second cat cat", "Third", "First"])
            );
          },
          { timeout: 20_000 },
        )
        .toBe(true);
      for (const item of pages) {
        expect(unexpectedErrors(item.errors, true)).toEqual([]);
      }
    } finally {
      for (const context of contexts) await context.close();
    }
  });
});
