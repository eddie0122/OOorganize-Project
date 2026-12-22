import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { type CollabServer, removeServerDir, startCollabServer } from "./collabServer.js";

interface BlockNode {
  id: string;
  type: string;
  content?: unknown;
  children?: BlockNode[];
}

interface EditorWindow extends Window {
  __ooEditor?: {
    editor: { document: BlockNode[] };
    doc: unknown;
  };
}

const OWNER_EMAIL = "e2e-owner@example.com";
const OWNER_NAME = "E2E Owner";
const OWNER_PASSWORD = "e2e-owner-password-123";
const WORKSPACE_NAME = "E2E Workspace";
const MEMBER_EMAIL = "e2e-member@example.com";
const MEMBER_NAME = "E2E Member";
const MEMBER_PASSWORD = "e2e-member-password-123";

let server: CollabServer | undefined;

function currentServer(): CollabServer {
  if (!server) {
    throw new Error("production collaboration server was not started");
  }
  return server;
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

function unexpectedErrors(errors: string[]): string[] {
  return errors.filter((message) => {
    if (message.startsWith("pageerror:")) return true;
    return !/^console: Failed to load resource: .*\b(401|403)\b/.test(message);
  });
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

async function waitForEditor(page: Page): Promise<void> {
  await expect(page.locator(".bn-editor")).toBeVisible({ timeout: 20_000 });
  await page.waitForFunction(() => Boolean((window as unknown as EditorWindow).__ooEditor));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible({ timeout: 20_000 });
}

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/sign-in");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
}

async function openPage(
  browser: Browser,
  baseURL: string | undefined,
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ baseURL: baseURL ?? "" });
  const page = await context.newPage();
  const errors = trackErrors(page);
  return { context, page, errors };
}

test.describe("production authenticated collaboration", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    server = await startCollabServer();
  });

  test.afterAll(async () => {
    const active = server;
    server = undefined;
    if (active) {
      await active.stop();
      await removeServerDir(active.root);
    }
  });

  test("first-run setup, owner creates member, guards and permissions", async ({ browser }) => {
    const baseURL = currentServer().baseURL;
    const contexts: BrowserContext[] = [];
    const tracked: Array<{ page: Page; errors: string[] }> = [];
    try {
      const owner = await openPage(browser, baseURL);
      contexts.push(owner.context);
      tracked.push(owner);

      await owner.page.goto("/");
      await owner.page.waitForURL((url) => url.pathname === "/setup");
      await expect(
        owner.page.getByRole("heading", { name: "Set up your workspace" }),
      ).toBeVisible();
      await owner.page.getByLabel("Email", { exact: true }).fill(OWNER_EMAIL);
      await owner.page.getByLabel("Name", { exact: true }).fill(OWNER_NAME);
      await owner.page.getByLabel("Password", { exact: true }).fill(OWNER_PASSWORD);
      await owner.page.getByLabel("Workspace name", { exact: true }).fill(WORKSPACE_NAME);
      await owner.page.getByRole("button", { name: "Create owner account", exact: true }).click();
      await owner.page.waitForURL((url) => url.pathname === "/");
      await expect(owner.page.getByRole("heading", { name: "Home" })).toBeVisible();
      await expect(owner.page.getByRole("heading", { name: "Pages" })).toBeVisible();
      await expect(owner.page.getByRole("button", { name: "New page", exact: true })).toBeVisible();
      await expect(owner.page.getByText(WORKSPACE_NAME).first()).toBeVisible();

      const ownerRegion = owner.page.getByRole("region", { name: "Create member account" });
      await expect(ownerRegion).toBeVisible();
      await ownerRegion.getByLabel("Email", { exact: true }).fill(MEMBER_EMAIL);
      await ownerRegion.getByLabel("Name", { exact: true }).fill(MEMBER_NAME);
      await ownerRegion.getByLabel("Password", { exact: true }).fill(MEMBER_PASSWORD);
      await ownerRegion.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(ownerRegion.getByRole("status")).toHaveText(
        `Account created for ${MEMBER_EMAIL}`,
      );

      await expect(owner.page.locator("[data-drop-root]")).toBeVisible();
      await owner.page.getByRole("button", { name: "New page", exact: true }).click();
      await owner.page.waitForURL(/\/p\/[0-9a-f-]+$/);
      const pageId = new URL(owner.page.url()).pathname.split("/").pop() ?? "";
      expect(pageId).toMatch(/^[0-9a-f-]+$/);
      await expect(owner.page.getByLabel("Page title")).toBeVisible();
      await waitForEditor(owner.page);
      await expect(owner.page.locator(`[data-page-id="${pageId}"]`)).toBeVisible();
      await expect(owner.page.locator(`[data-page-id="${pageId}"] a`)).toBeVisible();

      const anonymous = await openPage(browser, baseURL);
      contexts.push(anonymous.context);
      tracked.push(anonymous);
      await anonymous.page.goto(`/p/${pageId}`);
      await anonymous.page.waitForURL((url) => url.pathname === "/sign-in");
      await expect(anonymous.page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await expect(anonymous.page.locator(".bn-editor")).toHaveCount(0);
      const anonymousTree = await anonymous.page.evaluate(async () => {
        const response = await fetch("/api/pages/tree", { credentials: "same-origin" });
        return {
          status: response.status,
          body: (await response.json()) as { code?: unknown; object?: unknown },
        };
      });
      expect(anonymousTree.status).toBe(401);
      expect(anonymousTree.body.code).toBe("unauthorized");
      expect(anonymousTree.body.object).toBe("error");

      const member = await openPage(browser, baseURL);
      contexts.push(member.context);
      tracked.push(member);
      await signIn(member.page, MEMBER_EMAIL, MEMBER_PASSWORD);
      await expect(member.page.getByRole("heading", { name: "Create member account" })).toHaveCount(
        0,
      );
      await expect(member.page.getByRole("region", { name: "Create member account" })).toHaveCount(
        0,
      );
      await expect(member.page.locator("[data-drop-root]")).toBeVisible();
      await expect(member.page.locator(`[data-page-id="${pageId}"]`)).toBeVisible();
      await member.page.goto(`/p/${pageId}`);
      await expect(member.page.getByLabel("Page title")).toBeVisible();
      await waitForEditor(member.page);
      const memberCreate = await member.page.evaluate(async () => {
        const response = await fetch("/api/auth/accounts", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "blocked-member@example.com",
            name: "Blocked",
            password: "blocked-password-123",
          }),
        });
        return {
          status: response.status,
          body: (await response.json()) as { code?: unknown; object?: unknown },
        };
      });
      expect(memberCreate.status).toBe(403);
      expect(memberCreate.body.code).toBe("restricted_resource");
      expect(memberCreate.body.object).toBe("error");

      await member.page.getByRole("button", { name: "Sign out", exact: true }).click();
      await member.page.waitForURL((url) => url.pathname === "/sign-in");
      await expect(member.page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await member.page.goto(`/p/${pageId}`);
      await member.page.waitForURL((url) => url.pathname === "/sign-in");
      const signedOutTree = await member.page.evaluate(async () => {
        const response = await fetch("/api/pages/tree", { credentials: "same-origin" });
        return {
          status: response.status,
          body: (await response.json()) as { code?: unknown; object?: unknown },
        };
      });
      expect(signedOutTree.status).toBe(401);
      expect(signedOutTree.body.code).toBe("unauthorized");
      expect(signedOutTree.body.object).toBe("error");

      for (const entry of tracked) {
        expect(unexpectedErrors(entry.errors)).toEqual([]);
      }
    } finally {
      for (const context of contexts) {
        await context.close();
      }
    }
  });

  test("two authenticated browsers edit one page live, title broadcasts and content survives reload", async ({
    browser,
  }) => {
    const baseURL = currentServer().baseURL;
    const contexts: BrowserContext[] = [];
    try {
      const owner = await openPage(browser, baseURL);
      contexts.push(owner.context);
      const member = await openPage(browser, baseURL);
      contexts.push(member.context);

      await signIn(owner.page, OWNER_EMAIL, OWNER_PASSWORD);
      await signIn(member.page, MEMBER_EMAIL, MEMBER_PASSWORD);
      await expect(owner.page.locator("[data-drop-root]")).toBeVisible();
      await expect(member.page.locator("[data-drop-root]")).toBeVisible();

      await owner.page.getByRole("button", { name: "New page", exact: true }).click();
      await owner.page.waitForURL(/\/p\/[0-9a-f-]+$/);
      const pageId = new URL(owner.page.url()).pathname.split("/").pop() ?? "";
      expect(pageId).toMatch(/^[0-9a-f-]+$/);
      await expect(owner.page.getByLabel("Page title")).toBeVisible();
      await waitForEditor(owner.page);

      await member.page.goto(`/p/${pageId}`);
      await expect(member.page.getByLabel("Page title")).toBeVisible();
      await waitForEditor(member.page);

      const ownerInitial = await getDocument(owner.page);
      const memberInitial = await getDocument(member.page);
      expect(ownerInitial).toHaveLength(1);
      expect(memberInitial).toHaveLength(1);
      expect(ownerInitial[0]?.type).toBe("paragraph");
      expect(memberInitial[0]?.type).toBe("paragraph");
      expect(memberInitial[0]?.id).toBe(ownerInitial[0]?.id);
      expect(documentText(ownerInitial)).toBe("");
      expect(documentText(memberInitial)).toBe("");

      await owner.page.locator(".bn-editor").click();
      await owner.page.keyboard.type("Owner live");
      await waitForText(member.page, "Owner live");

      await member.page.locator(".bn-editor").click();
      await member.page.keyboard.press("Control+End");
      await member.page.keyboard.press("Enter");
      await member.page.keyboard.type("Member live");
      await waitForText(owner.page, "Member live");

      await Promise.all([
        (async () => {
          await owner.page.getByText("Owner live", { exact: true }).click();
          await owner.page.keyboard.press("End");
          await owner.page.keyboard.type(" plus owner");
        })(),
        (async () => {
          await member.page.getByText("Member live", { exact: true }).click();
          await member.page.keyboard.press("End");
          await member.page.keyboard.type(" plus member");
        })(),
      ]);
      await waitForText(owner.page, "Owner live plus owner");
      await waitForText(owner.page, "Member live plus member");
      await waitForText(member.page, "Owner live plus owner");
      await waitForText(member.page, "Member live plus member");

      await owner.page.getByLabel("Page title").fill("Live Notes");
      await owner.page.getByLabel("Page title").press("Enter");
      await expect(owner.page.getByText("Saved", { exact: true })).toBeVisible();
      await expect(
        owner.page
          .getByRole("region", { name: "Pages" })
          .getByRole("link", { name: "Live Notes", exact: true }),
      ).toBeVisible();
      await expect(owner.page).toHaveTitle("Live Notes");
      await expect(
        member.page
          .getByRole("region", { name: "Pages" })
          .getByRole("link", { name: "Live Notes", exact: true }),
      ).toBeVisible({
        timeout: 10_000,
      });

      await Promise.all([owner.page.reload(), member.page.reload()]);
      for (const page of [owner.page, member.page]) {
        await expect(page.getByLabel("Page title")).toBeVisible();
        await waitForEditor(page);
        await waitForText(page, "Owner live plus owner");
        await waitForText(page, "Member live plus member");
        await expect(page.getByLabel("Page title")).toHaveValue("Live Notes");
        await expect(
          page
            .getByRole("region", { name: "Pages" })
            .getByRole("link", { name: "Live Notes", exact: true }),
        ).toBeVisible();
      }

      expect(unexpectedErrors(owner.errors)).toEqual([]);
      expect(unexpectedErrors(member.errors)).toEqual([]);
    } finally {
      for (const context of contexts) {
        await context.close();
      }
    }
  });
});
