import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { type CollabServer, removeServerDir, startCollabServer } from "./collabServer.js";

interface InlineItem {
  type?: unknown;
  text?: unknown;
  props?: Record<string, unknown>;
}

interface BlockNode {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children?: BlockNode[];
}

interface TestEditor {
  document: BlockNode[];
  insertBlocks: (
    blocks: Array<Record<string, unknown>>,
    referenceBlock: string,
    placement?: "before" | "after",
  ) => BlockNode[];
  setTextCursorPosition?: (blockId: string, position?: string) => void;
  focus?: () => void;
}

interface EditorWindow extends Window {
  __ooEditor?: { editor: TestEditor; doc: unknown };
}

const OWNER_EMAIL = "daily-notes-owner@example.com";
const OWNER_NAME = "Daily Notes Owner";
const OWNER_PASSWORD = "daily-notes-password-123";
const WORKSPACE_NAME = "Daily Notes Workspace";
const PARENT_TITLE = "Notes root";
const PAGE_TITLE = "Daily note";
const BOOKMARK_URL = "https://example.com/daily-note";
const EMBED_URL = "https://embed.example.test/daily";
const UUID_PATTERN = /^[0-9a-f-]+$/;
const MOD = process.platform === "darwin" ? "Meta" : "Control";

let server: CollabServer | undefined;

function currentServer(): CollabServer {
  if (!server) {
    throw new Error("daily notes server was not started");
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

function inlineItems(block: BlockNode): InlineItem[] {
  if (!Array.isArray(block.content)) return [];
  return block.content.filter(
    (item): item is InlineItem => typeof item === "object" && item !== null,
  );
}

function inlineText(block: BlockNode): string {
  if (!Array.isArray(block.content)) return "";
  return block.content
    .map((raw) => {
      if (typeof raw === "string") return raw;
      if (!raw || typeof raw !== "object") return "";
      const item = raw as InlineItem;
      if (item.type === "dateMention") {
        const label = item.props?.label;
        const date = item.props?.date;
        return typeof label === "string" && label.length > 0
          ? label
          : typeof date === "string"
            ? date
            : "";
      }
      if (item.type === "pageMention") {
        const title = item.props?.title;
        return typeof title === "string" ? title : "";
      }
      return typeof item.text === "string" ? item.text : "";
    })
    .join("");
}

function allBlocks(blocks: BlockNode[]): BlockNode[] {
  return blocks.flatMap((block) => [block, ...allBlocks(block.children ?? [])]);
}

function hasMentions(block: BlockNode): boolean {
  const items = inlineItems(block);
  const date = items.find((item) => item.type === "dateMention");
  const page = items.find((item) => item.type === "pageMention");
  return date !== undefined && page !== undefined;
}

async function getDocument(page: Page): Promise<BlockNode[]> {
  return page.evaluate(() => {
    const editor = (window as unknown as EditorWindow).__ooEditor?.editor;
    if (!editor) throw new Error("window.__ooEditor.editor is missing");
    return editor.document;
  });
}

async function waitForEditor(page: Page): Promise<void> {
  await expect(page.locator(".bn-editor")).toBeVisible({ timeout: 20_000 });
  await page.waitForFunction(() => Boolean((window as unknown as EditorWindow).__ooEditor));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible({ timeout: 20_000 });
}

async function appendParagraphAndFocus(page: Page): Promise<void> {
  await page.evaluate(() => {
    const editor = (window as unknown as EditorWindow).__ooEditor?.editor;
    if (!editor) throw new Error("window.__ooEditor.editor is missing");
    const reference = editor.document.at(-1);
    if (!reference) throw new Error("document has no blocks");
    const inserted = editor.insertBlocks([{ type: "paragraph" }], reference.id, "after");
    const blockId = inserted[0]?.id;
    if (!blockId) throw new Error("paragraph block was not inserted");
    editor.setTextCursorPosition?.(blockId, "start");
    editor.focus?.();
  });
}

async function chooseSlashItem(page: Page, query: string, optionPattern: RegExp): Promise<void> {
  await page.keyboard.type(`/${query}`);
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  const option = menu.getByRole("option", { name: optionPattern });
  await expect(option).toBeVisible();
  await option.click();
  await expect(menu).toBeHidden();
}

async function chooseMentionOption(page: Page, optionPattern: RegExp): Promise<void> {
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible({ timeout: 10_000 });
  const option = menu.getByRole("option", { name: optionPattern });
  await expect(option).toBeVisible();
  await option.click();
  await expect(menu).toBeHidden();
}

async function waitForBlock(
  page: Page,
  predicate: (blocks: BlockNode[]) => boolean,
): Promise<void> {
  await expect.poll(async () => predicate(await getDocument(page)), { timeout: 20_000 }).toBe(true);
}

async function waitForPersistedContent(
  page: Page,
  pageId: string,
  parentId: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const blocks = allBlocks(await getDocument(page));
        const heading = blocks.find(
          (block) =>
            block.type === "heading" &&
            block.props.level === 1 &&
            inlineText(block) === "Daily heading",
        );
        const paragraph = blocks.find(
          (block) => block.type === "paragraph" && inlineText(block) === "Daily paragraph capture.",
        );
        const todo = blocks.find(
          (block) =>
            block.type === "checkListItem" &&
            block.props.checked === false &&
            inlineText(block) === "Todo item",
        );
        const bullet = blocks.find(
          (block) => block.type === "bulletListItem" && inlineText(block) === "Bullet item",
        );
        const callout = blocks.find(
          (block) =>
            block.type === "callout" &&
            block.props.icon === "💡" &&
            inlineText(block) === "Callout note",
        );
        const toggle = blocks.find(
          (block) => block.type === "toggleListItem" && inlineText(block) === "Toggle title",
        );
        const mentionBlock = blocks.find((block) => {
          if (!hasMentions(block)) return false;
          const items = inlineItems(block);
          const date = items.find((item) => item.type === "dateMention");
          const pageMention = items.find((item) => item.type === "pageMention");
          return (
            date?.props?.label === "Today" &&
            typeof date.props.date === "string" &&
            /^\d{4}-\d{2}-\d{2}$/.test(date.props.date) &&
            pageMention?.props?.pageId === pageId &&
            pageMention?.props?.title === PAGE_TITLE
          );
        });
        const toc = blocks.find(
          (block) => block.type === "tableOfContents" && block.props.items === "Daily heading",
        );
        const breadcrumb = blocks.find(
          (block) =>
            block.type === "breadcrumb" && block.props.items === `${PARENT_TITLE}\n${PAGE_TITLE}`,
        );
        const bookmark = blocks.find(
          (block) =>
            block.type === "bookmark" &&
            block.props.url === BOOKMARK_URL &&
            block.props.title === "Daily bookmark",
        );
        const childPage = blocks.find(
          (block) =>
            block.type === "childPage" &&
            block.props.pageId === parentId &&
            block.props.title === PARENT_TITLE,
        );
        const embed = blocks.find(
          (block) => block.type === "embed" && block.props.url === EMBED_URL,
        );
        return Boolean(
          heading &&
            paragraph &&
            todo &&
            bullet &&
            callout &&
            toggle &&
            mentionBlock &&
            toc &&
            breadcrumb &&
            bookmark &&
            childPage &&
            embed,
        );
      },
      { timeout: 20_000 },
    )
    .toBe(true);
}

test.describe("authenticated daily-notes workflow", () => {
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

  test("setup, daily note blocks, mentions, 6.2B blocks, persistence, favorites, search and trash/restore", async ({
    browser,
  }) => {
    const active = currentServer();
    const baseURL = active.baseURL;
    const contexts: BrowserContext[] = [];
    try {
      const context = await browser.newContext({ baseURL });
      contexts.push(context);
      const page = await context.newPage();
      const errors = trackErrors(page);

      // 1. First-run setup through the production UI.
      await page.goto(`${baseURL}/`);
      await page.waitForURL((url) => url.pathname === "/setup");
      await expect(
        page.getByRole("heading", { name: "Set up your workspace", level: 1 }),
      ).toBeVisible();
      await page.getByLabel("Email", { exact: true }).fill(OWNER_EMAIL);
      await page.getByLabel("Name", { exact: true }).fill(OWNER_NAME);
      await page.getByLabel("Password", { exact: true }).fill(OWNER_PASSWORD);
      await page.getByLabel("Workspace name", { exact: true }).fill(WORKSPACE_NAME);
      await page.getByRole("button", { name: "Create owner account", exact: true }).click();
      await page.waitForURL((url) => url.pathname === "/");
      await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();

      // 2. Create the parent page and a child "Daily note" through the sidebar.
      await page.getByRole("button", { name: "New page", exact: true }).click();
      await page.waitForURL((url) => /^\/p\/[0-9a-f-]+$/.test(url.pathname));
      const parentId = new URL(page.url()).pathname.split("/").pop() ?? "";
      expect(parentId).toMatch(UUID_PATTERN);
      await expect(page.getByLabel("Page title")).toBeVisible();
      await page.getByLabel("Page title").fill(PARENT_TITLE);
      await page.getByLabel("Page title").press("Enter");
      await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      await expect(page).toHaveTitle(PARENT_TITLE);
      await waitForEditor(page);
      const sidebar = page.locator("#sidebar");
      const pages = sidebar.locator('section[aria-label="Pages"]');
      await expect(pages.getByRole("link", { name: PARENT_TITLE, exact: true })).toBeVisible();

      await page.getByRole("button", { name: `Add subpage to ${PARENT_TITLE}` }).click();
      await page.waitForURL(
        (url) => /^\/p\/[0-9a-f-]+$/.test(url.pathname) && url.pathname !== `/p/${parentId}`,
      );
      const pageId = new URL(page.url()).pathname.split("/").pop() ?? "";
      expect(pageId).toMatch(UUID_PATTERN);
      expect(pageId).not.toBe(parentId);
      await expect(page.getByLabel("Page title")).toBeVisible();
      await page.getByLabel("Page title").fill(PAGE_TITLE);
      await page.getByLabel("Page title").press("Enter");
      await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      await expect(page).toHaveTitle(PAGE_TITLE);
      await expect(pages.getByRole("link", { name: PAGE_TITLE, exact: true })).toBeVisible();
      await waitForEditor(page);

      // Reload so the mention-page candidates and breadcrumbs reflect the saved title.
      await page.reload();
      await expect(page.getByLabel("Page title")).toHaveValue(PAGE_TITLE);
      await expect(page).toHaveTitle(PAGE_TITLE);
      await waitForEditor(page);
      const breadcrumbs = page.getByRole("navigation", { name: "Breadcrumbs" });
      await expect(breadcrumbs).toBeVisible();
      await expect(breadcrumbs.getByRole("link", { name: PARENT_TITLE })).toBeVisible();
      await expect(breadcrumbs.getByText(PAGE_TITLE, { exact: true })).toBeVisible();

      // 3. Representative blocks typed through the real editor UI.
      await page.locator(".bn-editor").click();
      await page.keyboard.type("# Daily heading");
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) =>
            block.type === "heading" &&
            block.props.level === 1 &&
            inlineText(block) === "Daily heading",
        ),
      );

      await page.keyboard.press("Enter");
      await page.keyboard.type("Daily paragraph capture.");
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) => block.type === "paragraph" && inlineText(block) === "Daily paragraph capture.",
        ),
      );

      await page.keyboard.press("Enter");
      await page.keyboard.type("[] Todo item");
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) =>
            block.type === "checkListItem" &&
            block.props.checked === false &&
            inlineText(block) === "Todo item",
        ),
      );

      await page.keyboard.press("Enter");
      await page.keyboard.type("- Bullet item");
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) => block.type === "bulletListItem" && inlineText(block) === "Bullet item",
        ),
      );

      await appendParagraphAndFocus(page);
      await chooseSlashItem(page, "callout", /Callout/);
      await page.keyboard.type("Callout note");
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) =>
            block.type === "callout" &&
            block.props.icon === "💡" &&
            inlineText(block) === "Callout note",
        ),
      );

      await appendParagraphAndFocus(page);
      await chooseSlashItem(page, "toggle", /Toggle List/);
      await page.keyboard.type("Toggle title");
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) => block.type === "toggleListItem" && inlineText(block) === "Toggle title",
        ),
      );

      // 4. Date and page mentions through the real `@` mention menu.
      await appendParagraphAndFocus(page);
      await page.keyboard.type("See @");
      await chooseMentionOption(page, /Today/);
      await page.keyboard.type(" and @");
      await chooseMentionOption(page, new RegExp(PAGE_TITLE));
      await page.keyboard.type(" done");
      await waitForBlock(page, (blocks) =>
        blocks.some((block) => {
          if (!hasMentions(block)) return false;
          const items = inlineItems(block);
          const date = items.find((item) => item.type === "dateMention");
          const pageMention = items.find((item) => item.type === "pageMention");
          return (
            date?.props?.label === "Today" &&
            pageMention?.props?.pageId === pageId &&
            pageMention?.props?.title === PAGE_TITLE
          );
        }),
      );
      await expect(page.locator(".oo-date-mention")).toHaveCount(1);
      await expect(page.locator(".oo-date-mention")).toHaveText("Today");
      await expect(page.locator(".oo-date-mention")).toHaveAttribute(
        "datetime",
        /^\d{4}-\d{2}-\d{2}$/,
      );
      await expect(page.locator(".oo-page-mention")).toHaveCount(1);
      await expect(page.locator(".oo-page-mention")).toHaveText(`@${PAGE_TITLE}`);
      await expect(page.locator(".oo-page-mention")).toHaveAttribute("data-page-id", pageId);

      // 5. 6.2B blocks through slash menu and dialogs.
      await appendParagraphAndFocus(page);
      await chooseSlashItem(page, "toc", /Table of contents/);
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) => block.type === "tableOfContents" && block.props.items === "Daily heading",
        ),
      );
      await expect(page.locator(".oo-toc")).toContainText("Daily heading");

      await appendParagraphAndFocus(page);
      await chooseSlashItem(page, "breadcrumb", /Breadcrumb/);
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) =>
            block.type === "breadcrumb" && block.props.items === `${PARENT_TITLE}\n${PAGE_TITLE}`,
        ),
      );
      await expect(page.locator(".oo-breadcrumb")).toHaveText(`${PARENT_TITLE} / ${PAGE_TITLE}`);

      await appendParagraphAndFocus(page);
      await chooseSlashItem(page, "bookmark", /Bookmark/);
      const bookmarkDialog = page.getByRole("dialog", { name: "Bookmark" });
      await expect(bookmarkDialog).toBeVisible();
      await bookmarkDialog.getByLabel("URL").fill(BOOKMARK_URL);
      await bookmarkDialog.getByLabel("Title").fill("Daily bookmark");
      await bookmarkDialog.getByRole("button", { name: "Insert" }).click();
      await expect(bookmarkDialog).toBeHidden();
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) =>
            block.type === "bookmark" &&
            block.props.url === BOOKMARK_URL &&
            block.props.title === "Daily bookmark",
        ),
      );
      await expect(page.locator(".oo-bookmark a")).toHaveAttribute("href", BOOKMARK_URL);
      await expect(page.locator(".oo-bookmark a")).toHaveText("Daily bookmark");

      await appendParagraphAndFocus(page);
      await chooseSlashItem(page, "child", /Child page/);
      const childPageDialog = page.getByRole("dialog", { name: "Child page" });
      await expect(childPageDialog).toBeVisible();
      await childPageDialog.getByRole("button", { name: PARENT_TITLE, exact: true }).click();
      await expect(childPageDialog).toBeHidden();
      await waitForBlock(page, (blocks) =>
        blocks.some(
          (block) =>
            block.type === "childPage" &&
            block.props.pageId === parentId &&
            block.props.title === PARENT_TITLE,
        ),
      );
      await expect(page.locator(".oo-child-page a")).toHaveAttribute("href", `/p/${parentId}`);

      await page.route("https://embed.example.test/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<!doctype html><title>Embedded daily note</title><p>Embedded</p>",
        });
      });
      await appendParagraphAndFocus(page);
      await chooseSlashItem(page, "embed", /^Embed/);
      const embedDialog = page.getByRole("dialog", { name: "Embed" });
      await expect(embedDialog).toBeVisible();
      await embedDialog.getByLabel("URL").fill(EMBED_URL);
      await embedDialog.getByRole("button", { name: "Insert" }).click();
      await expect(embedDialog).toBeHidden();
      await waitForBlock(page, (blocks) =>
        blocks.some((block) => block.type === "embed" && block.props.url === EMBED_URL),
      );
      await expect(page.locator(".oo-embed iframe")).toHaveAttribute("src", EMBED_URL);

      // 6. Full reload verifies title, blocks, mentions and 6.2B blocks persist.
      await page.reload();
      await expect(page.getByLabel("Page title")).toHaveValue(PAGE_TITLE);
      await expect(page).toHaveTitle(PAGE_TITLE);
      await waitForEditor(page);
      await waitForPersistedContent(page, pageId, parentId);
      await expect(page.locator(".oo-date-mention")).toHaveText("Today");
      await expect(page.locator(".oo-page-mention")).toHaveText(`@${PAGE_TITLE}`);
      await expect(page.locator(".oo-toc")).toContainText("Daily heading");
      await expect(page.locator(".oo-breadcrumb")).toHaveText(`${PARENT_TITLE} / ${PAGE_TITLE}`);
      await expect(page.locator(".oo-bookmark a")).toHaveAttribute("href", BOOKMARK_URL);
      await expect(page.locator(".oo-child-page a")).toHaveAttribute("href", `/p/${parentId}`);
      await expect(page.locator(".oo-embed iframe")).toHaveAttribute("src", EMBED_URL);

      // 7. Favorite the page and navigate to it from the Favorites sidebar section.
      const favoriteButton = page.getByRole("button", { name: "Add to favorites" });
      await expect(favoriteButton).toBeEnabled();
      await favoriteButton.click();
      await expect(page.getByRole("button", { name: "Remove from favorites" })).toBeVisible();
      const favorites = page.locator('section[aria-label="Favorites"]');
      await expect(favorites).toBeVisible();
      await expect(favorites.getByRole("link", { name: PAGE_TITLE, exact: true })).toBeVisible();

      await sidebar.getByRole("link", { name: "Home", exact: true }).click();
      await page.waitForURL((url) => url.pathname === "/");
      await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
      await favorites.getByRole("link", { name: PAGE_TITLE, exact: true }).click();
      await page.waitForURL((url) => url.pathname === `/p/${pageId}`);
      await waitForEditor(page);
      await expect(page.getByLabel("Page title")).toHaveValue(PAGE_TITLE);
      await waitForPersistedContent(page, pageId, parentId);

      // 8. Search with the platform shortcut, select the result and verify breadcrumbs.
      await sidebar.getByRole("link", { name: "Home", exact: true }).click();
      await page.waitForURL((url) => url.pathname === "/");
      await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
      await page.keyboard.press(`${MOD}+k`);
      const searchDialog = page.getByRole("dialog", { name: "Search pages" });
      await expect(searchDialog).toBeVisible();
      const searchInput = searchDialog.getByRole("textbox", { name: "Search pages" });
      await expect(searchInput).toBeFocused();
      await searchInput.fill(PAGE_TITLE);
      const searchResult = searchDialog.getByRole("option", { name: new RegExp(PAGE_TITLE) });
      await expect(searchResult).toBeVisible({ timeout: 10_000 });
      await searchResult.click();
      await expect(searchDialog).toBeHidden();
      await page.waitForURL((url) => url.pathname === `/p/${pageId}`);
      await waitForEditor(page);
      await expect(page.getByLabel("Page title")).toHaveValue(PAGE_TITLE);
      const pageBreadcrumbs = page.getByRole("navigation", { name: "Breadcrumbs" });
      await expect(pageBreadcrumbs).toBeVisible();
      await expect(
        pageBreadcrumbs.getByRole("link", { name: PARENT_TITLE, exact: true }),
      ).toBeVisible();
      await expect(pageBreadcrumbs.getByText(PAGE_TITLE, { exact: true })).toBeVisible();
      await expect(page.locator(".oo-breadcrumb")).toHaveText(`${PARENT_TITLE} / ${PAGE_TITLE}`);

      // 9. Move to Trash, restore from the Trash view and verify content persists.
      // The production UI currently exposes restore/delete on trashed pages but
      // no active-page trash control, so this uses the app's own trash endpoint
      // and then exercises the real trash/restore UI and SSE updates.
      const trashResult = await page.evaluate(async (id) => {
        const response = await fetch(`/api/pages/${encodeURIComponent(id)}/trash`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({}),
        });
        const body = (await response.json()) as { page?: { inTrash?: unknown } };
        return { status: response.status, inTrash: body.page?.inTrash };
      }, pageId);
      expect(trashResult).toEqual({ status: 200, inTrash: true });
      await expect(page.getByText("This page is in Trash")).toBeVisible();
      await expect(page.getByLabel("Page title")).toBeDisabled();
      await expect(page.locator(".bn-editor")).toHaveCount(0);
      await expect(sidebar.getByRole("link", { name: PAGE_TITLE, exact: true })).toHaveCount(0);

      await sidebar.getByRole("link", { name: "Trash", exact: true }).click();
      await page.waitForURL((url) => url.pathname === "/trash");
      await expect(page.getByRole("heading", { name: "Trash", level: 1 })).toBeVisible();
      const trashRow = page.locator("main").locator(`li[data-page-id="${pageId}"]`);
      await expect(trashRow).toBeVisible();
      await expect(trashRow.getByRole("link", { name: PAGE_TITLE, exact: true })).toBeVisible();
      await trashRow.getByRole("button", { name: `Restore ${PAGE_TITLE}` }).click();
      await expect(page.getByText(`Restored ${PAGE_TITLE}.`)).toBeVisible();
      await expect(trashRow).toHaveCount(0);
      await expect(pages.getByRole("link", { name: PAGE_TITLE, exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await pages.getByRole("link", { name: PAGE_TITLE, exact: true }).click();
      await page.waitForURL((url) => url.pathname === `/p/${pageId}`);
      await waitForEditor(page);
      await expect(page.getByLabel("Page title")).toHaveValue(PAGE_TITLE);
      await expect(page.getByText("This page is in Trash")).toHaveCount(0);
      await waitForPersistedContent(page, pageId, parentId);

      // 10. No unexpected console errors or page errors occurred.
      expect(errors).toEqual([]);
    } finally {
      for (const context of contexts) {
        await context.close();
      }
    }
  });
});
