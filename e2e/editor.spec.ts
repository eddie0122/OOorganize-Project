// biome-ignore-all lint/style/noNonNullAssertion: tests assert lengths before indexing
import { expect, type Page, test } from "@playwright/test";

interface BlockNode {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children: BlockNode[];
}

interface TestEditor {
  document: BlockNode[];
}

interface EditorWindow extends Window {
  __ooEditor?: { editor: TestEditor; doc: unknown };
}

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const SELECT_ALL = `${MOD}+a`;
const COPY = `${MOD}+c`;
const PASTE = `${MOD}+v`;
const UNDO = `${MOD}+z`;
const REDO = `${MOD}+Shift+z`;

let runtimeErrors: string[] = [];

test.beforeEach(async ({ page }) => {
  runtimeErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      runtimeErrors.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => {
    runtimeErrors.push(`pageerror: ${error.message}`);
  });
});

test.afterEach(() => {
  expect(runtimeErrors).toEqual([]);
});

async function waitForEditor(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as unknown as EditorWindow).__ooEditor));
  await expect(page.locator(".bn-editor")).toBeVisible();
}

async function gotoEditor(
  page: Page,
  viewport: { width: number; height: number } = { width: 1280, height: 800 },
): Promise<void> {
  await page.setViewportSize(viewport);
  await page.goto("/prototype/editor");
  await waitForEditor(page);
}

async function getDocument(page: Page): Promise<BlockNode[]> {
  return page.evaluate(() => {
    const editor = (window as unknown as EditorWindow).__ooEditor?.editor;
    if (!editor) {
      throw new Error("window.__ooEditor.editor is missing");
    }
    return editor.document;
  });
}

function inlineText(block: BlockNode): string {
  if (!Array.isArray(block.content)) {
    return "";
  }
  return block.content
    .map((item) => {
      if (typeof item === "string") {
        return item;
      }
      if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
        return item.text;
      }
      return "";
    })
    .join("");
}

function allBlocks(blocks: BlockNode[]): BlockNode[] {
  return blocks.flatMap((block) => [block, ...allBlocks(block.children)]);
}

async function typeSlashCommand(page: Page, query: string, optionTitle: string): Promise<void> {
  await page.keyboard.type(`/${query}`);
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  const option = menu.getByRole("option", { name: new RegExp(optionTitle) });
  await expect(option).toBeVisible();
  await option.click();
}

async function insertColumns(page: Page, count: 2 | 3 = 2): Promise<void> {
  await typeSlashCommand(page, "column", `${count} columns`);
  await expect(page.locator(".oo-column-list")).toBeVisible();
  await expect(page.locator(".oo-column")).toHaveCount(count);
}

async function editAsIme(
  page: Page,
  steps: string[],
  commit?: string,
  pressEnterWhileComposing = false,
): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const mid = Math.floor(steps.length / 2);
    for (const [index, text] of steps.entries()) {
      await cdp.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
      if (pressEnterWhileComposing && index === mid - 1) {
        await cdp.send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
        await cdp.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
      }
    }
    await cdp.send("Input.insertText", {
      text: commit ?? steps[steps.length - 1] ?? "",
    });
  } finally {
    await cdp.detach();
  }
}

async function typeMultilingualParagraph(
  page: Page,
  withEnterWhileComposing: boolean,
): Promise<void> {
  await editAsIme(page, ["ㅎ", "하", "한"]);
  await editAsIme(page, ["ㄱ", "그", "글"]);
  if (withEnterWhileComposing) {
    await editAsIme(page, ["に", "にほ", "にほん"], "日本", true);
  } else {
    await editAsIme(page, ["に", "にほん"], "日本");
  }
  await editAsIme(page, ["ni", "nihao"], "你好");
}

test("typing creates two blocks with stable UUID v4 ids", async ({ page }) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();

  await page.keyboard.type("First");
  const afterFirstWord = await getDocument(page);
  expect(afterFirstWord).toHaveLength(1);
  const firstId = afterFirstWord[0]!.id;

  await page.keyboard.type(" block");
  expect((await getDocument(page))[0]!.id).toBe(firstId);

  await page.keyboard.press("Enter");
  await page.keyboard.type("Second");
  const blocks = await getDocument(page);

  expect(blocks).toHaveLength(2);
  expect(inlineText(blocks[0]!)).toBe("First block");
  expect(inlineText(blocks[1]!)).toBe("Second");
  expect(blocks[0]!.id).toBe(firstId);
  expect(blocks[0]!.id).not.toBe(blocks[1]!.id);
  for (const block of blocks) {
    expect(block.id).toMatch(UUID_V4_PATTERN);
  }
});

test("copy and paste a block gives the pasted block a new id", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("Copy me");

  const before = await getDocument(page);
  expect(before).toHaveLength(1);
  const originalId = before[0]!.id;

  await page.keyboard.press(SELECT_ALL);
  await page.keyboard.press(SELECT_ALL);
  await page.keyboard.press(COPY);
  await page.keyboard.press("End");
  await page.keyboard.press(PASTE);

  await expect.poll(async () => (await getDocument(page)).length).toBe(2);
  const after = await getDocument(page);
  expect(inlineText(after[0]!)).toBe("Copy me");
  expect(inlineText(after[1]!)).toBe("Copy me");
  expect(after[0]!.id).toBe(originalId);
  expect(after[1]!.id).not.toBe(originalId);
  expect(after[1]!.id).toMatch(UUID_V4_PATTERN);
});

test("slash menu inserts two columns and they are side by side then stacked", async ({ page }) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("before");
  await page.keyboard.press("Enter");

  await page.keyboard.type("/단");
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /2 columns/ })).toBeVisible();
  await expect(menu.getByRole("option", { name: /3 columns/ })).toBeVisible();
  await menu.getByRole("option", { name: /2 columns/ }).click();

  await expect(page.locator(".oo-column-list")).toBeVisible();
  const columns = page.locator(".oo-column");
  await expect(columns).toHaveCount(2);

  await page.keyboard.type("Left");
  await columns.nth(1).locator(".bn-inline-content").click();
  await page.keyboard.type("Right");

  const columnTexts = await page.evaluate(() =>
    [...document.querySelectorAll(".oo-column")].map(
      (column) => column.querySelector(".bn-inline-content")?.textContent ?? "",
    ),
  );
  expect(columnTexts).toEqual(["Left", "Right"]);

  const sideBySide = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll(".oo-column")].map((column) =>
      column.getBoundingClientRect(),
    );
    return boxes.map((box) => ({ x: box.x, y: box.y, width: box.width, height: box.height }));
  });
  expect(sideBySide).toHaveLength(2);
  expect(Math.abs(sideBySide[0]!.y - sideBySide[1]!.y)).toBeLessThan(2);
  expect(sideBySide[1]!.x).toBeGreaterThan(sideBySide[0]!.x + sideBySide[0]!.width / 2);

  await page.setViewportSize({ width: 375, height: 800 });
  await expect
    .poll(async () => {
      const boxes = await page.evaluate(() =>
        [...document.querySelectorAll(".oo-column")].map((column) => {
          const box = column.getBoundingClientRect();
          return { y: box.y, height: box.height };
        }),
      );
      if (boxes.length !== 2) {
        return false;
      }
      return boxes[1]!.y >= boxes[0]!.y + boxes[0]!.height - 1;
    })
    .toBe(true);
});

test("column slash items insert after the enclosing column list from inside a column", async ({
  page,
}) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await insertColumns(page, 2);

  // Empty paragraph inside a column.
  await page.keyboard.type("/column");
  let menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /2 columns/ })).toBeVisible();
  await menu.getByRole("option", { name: /2 columns/ }).click();
  await expect(page.locator(".oo-column-list")).toHaveCount(2);

  // Typed text inside a column.
  await page.keyboard.type("abc /column");
  menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /3 columns/ })).toBeVisible();
  await menu.getByRole("option", { name: /3 columns/ }).click();
  await expect(page.locator(".oo-column-list")).toHaveCount(3);

  const blocks = await getDocument(page);
  expect(blocks).toHaveLength(3);
  expect(blocks.every((block) => block.type === "columnList")).toBe(true);
  expect(blocks[0]!.children).toHaveLength(2);
  expect(blocks[1]!.children).toHaveLength(2);
  expect(blocks[2]!.children).toHaveLength(3);
  const typed = blocks[1]!.children[0]!.children[0]!;
  expect(inlineText(typed)).toBe("abc ");

  await page.keyboard.type("in new column");
  await expect
    .poll(async () => {
      const current = await getDocument(page);
      return inlineText(current[2]!.children[0]!.children[0]!);
    })
    .toBe("in new column");
});

test("column slash item keeps the children of an empty block", async ({ page }) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("x");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("precious child");

  await page.getByText("x", { exact: true }).click();
  await page.keyboard.press(SELECT_ALL);
  await page.keyboard.press("Backspace");
  await page.keyboard.type("/column");
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  await menu.getByRole("option", { name: /2 columns/ }).click();

  await expect(page.locator(".oo-column-list")).toBeVisible();
  const blocks = await getDocument(page);
  expect(blocks).toHaveLength(2);
  expect(blocks[0]!.type).toBe("paragraph");
  expect(inlineText(blocks[0]!)).toBe("");
  expect(blocks[0]!.children).toHaveLength(1);
  expect(inlineText(blocks[0]!.children[0]!)).toBe("precious child");
  expect(blocks[1]!.type).toBe("columnList");
  expect(blocks[1]!.children).toHaveLength(2);
});

test("deleting one column leaves the other column's text as normal blocks", async ({ page }) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await insertColumns(page, 2);
  await page.keyboard.type("left");
  await page.locator(".oo-column").nth(1).locator(".bn-inline-content").click();
  await page.keyboard.type("right");

  const columns = page.locator(".oo-column");
  await columns.first().locator(".bn-inline-content").click();
  await page.keyboard.press(SELECT_ALL);
  await page.keyboard.press("Backspace");
  await expect(page.locator(".oo-column-list")).toBeVisible();
  expect((await getDocument(page))[0]!.children[0]!.children[0]!.content).toEqual([]);

  await page.keyboard.press("Backspace");
  await expect(page.locator(".oo-column-list")).toHaveCount(0);

  const after = await getDocument(page);
  expect(
    allBlocks(after).some((block) => block.type === "columnList" || block.type === "column"),
  ).toBe(false);
  const rightBlock = after.find((block) => inlineText(block) === "right");
  expect(rightBlock?.type).toBe("paragraph");
  expect(allBlocks(after).some((block) => inlineText(block) === "left")).toBe(false);
  expect(after.map(inlineText).join("")).toContain("right");
});

test("a toggle inside a column can add, hide and show a child", async ({ page }) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await insertColumns(page, 2);
  await typeSlashCommand(page, "toggle", "Toggle List");
  await page.keyboard.type("Toggle title");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("child");

  const firstColumnToggle = page.locator(".oo-column").first().locator(".bn-toggle-button").first();
  const childText = page.getByText("child", { exact: true });
  await expect(childText).toBeVisible();
  await expect(firstColumnToggle).toHaveAttribute("aria-expanded", "true");

  const beforeCollapse = await getDocument(page);
  const toggleBlock = allBlocks(beforeCollapse).find((block) => block.type === "toggleListItem");
  expect(toggleBlock?.children).toHaveLength(1);
  expect(inlineText(toggleBlock!.children[0]!)).toBe("child");

  await firstColumnToggle.click();
  await expect(firstColumnToggle).toHaveAttribute("aria-expanded", "false");
  await expect(childText).toBeHidden();

  await firstColumnToggle.click();
  await expect(firstColumnToggle).toHaveAttribute("aria-expanded", "true");
  await expect(childText).toBeVisible();
});

test("a block can be moved into a column with the side-menu drag handle", async ({ page }) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("Move me");
  await page.keyboard.press("Enter");
  await insertColumns(page, 2);
  await page.keyboard.type("left");
  await page.locator(".oo-column").nth(1).locator(".bn-inline-content").click();
  await page.keyboard.type("right");

  const movingBlock = page.locator(".bn-block-outer").filter({ hasText: "Move me" }).first();
  await movingBlock.hover();
  const handle = page.locator(".bn-side-menu [draggable='true']");
  await expect(handle).toBeVisible();
  const target = page.locator(".oo-column").first().locator(".bn-inline-content").first();
  const handleBox = await handle.boundingBox();
  const targetBox = await target.boundingBox();
  expect(handleBox).not.toBeNull();
  expect(targetBox).not.toBeNull();
  if (!handleBox || !targetBox) {
    throw new Error("could not measure the drag handle or target column");
  }

  const startX = handleBox.x + handleBox.width / 2;
  const startY = handleBox.y + handleBox.height / 2;
  const endX = targetBox.x + 30;
  const endY = targetBox.y + targetBox.height - 3;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 10 });
  await page.mouse.move(endX + 5, endY + 2, { steps: 3 });
  await page.mouse.up();

  await expect
    .poll(async () => {
      const blocks = await getDocument(page);
      const stillTopLevel = blocks.some((block) => inlineText(block) === "Move me");
      if (stillTopLevel) {
        return false;
      }
      const firstColumn = blocks.find((block) => block.type === "columnList")?.children[0];
      return Boolean(firstColumn?.children.some((block) => inlineText(block) === "Move me"));
    })
    .toBe(true);

  const after = await getDocument(page);
  const columnList = after.find((block) => block.type === "columnList")!;
  expect(columnList.children[0]!.children.map(inlineText)).toContain("Move me");
  expect(allBlocks(after).some((block) => inlineText(block) === "right")).toBe(true);
});

test("IME input works in a paragraph and in a column without duplicating or splitting", async ({
  page,
}) => {
  await gotoEditor(page);
  const editor = page.locator(".bn-editor");
  await editor.click();

  await typeMultilingualParagraph(page, true);
  const paragraphText = page
    .locator(".bn-block-outer")
    .first()
    .locator(".bn-inline-content")
    .first();
  await expect(paragraphText).toHaveText("한글日本你好");

  let blocks = await getDocument(page);
  expect(blocks).toHaveLength(1);
  expect(inlineText(blocks[0]!)).toBe("한글日本你好");

  await page.keyboard.press("Enter");
  await insertColumns(page, 2);
  await typeMultilingualParagraph(page, true);

  const firstColumnText = page.locator(".oo-column").first().locator(".bn-inline-content").first();
  await expect(firstColumnText).toHaveText("한글日本你好");

  blocks = await getDocument(page);
  expect(blocks).toHaveLength(2);
  expect(inlineText(blocks[0]!)).toBe("한글日本你好");
  const columnList = blocks[1]!;
  expect(columnList.type).toBe("columnList");
  expect(columnList.children[0]!.children).toHaveLength(1);
  expect(inlineText(columnList.children[0]!.children[0]!)).toBe("한글日本你好");
});

test("undo after inserting columns restores the previous document and redo brings them back", async ({
  page,
}) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("/column");
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  await menu.getByRole("option", { name: /2 columns/ }).click();
  await expect(page.locator(".oo-column-list")).toBeVisible();

  const inserted = await getDocument(page);
  const columnListId = inserted.find((block) => block.type === "columnList")?.id;
  expect(columnListId).toBeDefined();

  await page.keyboard.press(UNDO);
  await expect(page.locator(".oo-column-list")).toHaveCount(0);
  const undone = await getDocument(page);
  expect(undone).toHaveLength(1);
  expect(undone[0]!.type).toBe("paragraph");
  expect(inlineText(undone[0]!)).toBe("");

  await page.keyboard.press(REDO);
  await expect(page.locator(".oo-column-list")).toBeVisible();
  const redone = await getDocument(page);
  expect(redone.find((block) => block.type === "columnList")?.id).toBe(columnListId);
  expect(redone.find((block) => block.type === "columnList")?.children).toHaveLength(2);
});
