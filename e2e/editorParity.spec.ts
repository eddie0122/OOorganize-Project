// biome-ignore-all lint/style/noNonNullAssertion: tests assert lengths before indexing
import { expect, type Page, test } from "@playwright/test";

interface InlineNode {
  type?: string;
  text?: string;
  href?: string;
  styles?: Record<string, unknown>;
  content?: InlineNode[];
}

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
  __pwned?: number;
}

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const UNDO = `${MOD}+z`;
const REDO = `${MOD}+Shift+z`;
const COPY = `${MOD}+c`;
const PASTE = `${MOD}+v`;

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

function inlineTextNodes(block: BlockNode): InlineNode[] {
  if (!Array.isArray(block.content)) {
    return [];
  }
  const nodes: InlineNode[] = [];
  const visit = (item: InlineNode): void => {
    if (Array.isArray(item.content) && item.content.length > 0) {
      for (const child of item.content) {
        visit(child);
      }
      return;
    }
    nodes.push(item);
  };
  for (const item of block.content as InlineNode[]) {
    visit(item);
  }
  return nodes;
}

function allBlocks(blocks: BlockNode[]): BlockNode[] {
  return blocks.flatMap((block) => [block, ...allBlocks(block.children)]);
}

function blockTexts(blocks: BlockNode[]): string[] {
  return blocks.map(inlineText);
}

async function selectLine(page: Page): Promise<void> {
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+Home");
}

/** Place the editor caret inside the first link so the link toolbar opens. */
async function placeCaretInLink(page: Page): Promise<void> {
  await page.evaluate(() => {
    interface ProseMirrorNode {
      isText?: boolean;
      text?: string;
      marks?: Array<{ type: { name: string } }>;
    }
    interface ProseMirrorState {
      doc: {
        descendants: (
          callback: (node: ProseMirrorNode, pos: number) => boolean | undefined,
        ) => void;
      };
      selection: {
        constructor: { create: (doc: unknown, pos: number) => unknown };
      };
      tr: { setSelection: (selection: unknown) => unknown };
    }
    const editor = (window as unknown as EditorWindow).__ooEditor?.editor as
      | (TestEditor & {
          focus: () => void;
          prosemirrorView: {
            dispatch: (transaction: unknown) => void;
            state: ProseMirrorState;
          };
        })
      | undefined;
    if (!editor) {
      throw new Error("window.__ooEditor.editor is missing");
    }
    const view = editor.prosemirrorView;
    let linkPos: number | null = null;
    view.state.doc.descendants((node, pos) => {
      if (!node.isText || !node.marks?.some((mark) => mark.type.name === "link")) {
        return true;
      }
      linkPos = pos + Math.min(2, node.text?.length ?? 1);
      return false;
    });
    if (linkPos === null) {
      throw new Error("link is missing");
    }
    const Selection = view.state.selection.constructor;
    // Move away first so re-entering the same link still emits a selection
    // change and remounts a fresh link toolbar.
    view.dispatch(view.state.tr.setSelection(Selection.create(view.state.doc, 1)));
    view.dispatch(view.state.tr.setSelection(Selection.create(view.state.doc, linkPos)));
    editor.focus();
  });
}

async function openColor(page: Page): Promise<void> {
  const toolbar = page.locator(".bn-formatting-toolbar");
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Colors" }).click();
}

async function insertSlashItem(page: Page, query: string, optionTitle: string): Promise<void> {
  await page.keyboard.type(`/${query}`);
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  const option = menu.getByRole("option", { name: new RegExp(optionTitle) });
  await expect(option).toBeVisible();
  await option.click();
}

async function pasteMarkdown(page: Page, markdown: string): Promise<void> {
  await page.evaluate(async (text) => {
    await navigator.clipboard.writeText(text);
  }, markdown);
  await page.keyboard.press(PASTE);
}

async function pasteHtml(page: Page, html: string, plain: string): Promise<void> {
  await page.evaluate(
    async ({ htmlText, plainText }) => {
      const item = new ClipboardItem({
        "text/html": new Blob([htmlText], { type: "text/html" }),
        "text/plain": new Blob([plainText], { type: "text/plain" }),
      });
      await navigator.clipboard.write([item]);
    },
    { htmlText: html, plainText: plain },
  );
  await page.keyboard.press(PASTE);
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

test("formatting toolbar applies and toggles bold, italic, underline and strike", async ({
  page,
}) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("Format me");
  await selectLine(page);
  const toolbar = page.locator(".bn-formatting-toolbar");
  await expect(toolbar).toBeVisible();

  for (const [name, style] of [
    ["Bold", "bold"],
    ["Italic", "italic"],
    ["Underline", "underline"],
    ["Strike", "strike"],
  ] as const) {
    await selectLine(page);
    await toolbar.getByRole("button", { name }).click();
    await expect
      .poll(async () => {
        const node = inlineTextNodes((await getDocument(page))[0]!)[0];
        return Boolean(node?.styles?.[style]);
      })
      .toBe(true);
  }

  const styled = inlineTextNodes((await getDocument(page))[0]!)[0];
  expect(styled?.styles).toMatchObject({
    bold: true,
    italic: true,
    underline: true,
    strike: true,
  });

  // Toggling a style off removes only that style.
  await selectLine(page);
  await toolbar.getByRole("button", { name: "Bold" }).click();
  await expect
    .poll(async () => {
      const node = inlineTextNodes((await getDocument(page))[0]!)[0];
      return node?.styles?.bold ?? false;
    })
    .toBe(false);
  const afterToggle = inlineTextNodes((await getDocument(page))[0]!)[0];
  expect(afterToggle?.styles).toMatchObject({ italic: true, underline: true, strike: true });
  expect(inlineText((await getDocument(page))[0]!)).toBe("Format me");
});

test("text and background colors apply, persist and remain usable in dark theme", async ({
  page,
}) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("Color me");
  await selectLine(page);
  await openColor(page);
  await page.locator('[data-test="text-color-red"]').click();
  await expect
    .poll(async () => {
      const node = inlineTextNodes((await getDocument(page))[0]!)[0];
      return node?.styles?.textColor;
    })
    .toBe("red");

  await selectLine(page);
  await openColor(page);
  await page.locator('[data-test="background-color-blue"]').click();
  await expect
    .poll(async () => {
      const node = inlineTextNodes((await getDocument(page))[0]!)[0];
      return node?.styles?.backgroundColor;
    })
    .toBe("blue");

  // Deselect, reselect and verify the rendered inline styles persist in the DOM.
  await page.keyboard.press("ArrowRight");
  await selectLine(page);
  await expect(
    page.locator('.bn-editor [data-style-type="textColor"][data-value="red"]').first(),
  ).toBeVisible();
  await expect(
    page.locator('.bn-editor [data-style-type="backgroundColor"][data-value="blue"]').first(),
  ).toBeVisible();

  // Existing callout token styling remains intact alongside color styles.
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await insertSlashItem(page, "callout", "Callout");
  await page.keyboard.type("Callout text");
  const callout = page.locator(".oo-callout").first();
  await expect(callout).toBeVisible();
  await expect(callout).toContainText("Callout text");
  const calloutStyle = await callout.evaluate((element) => {
    const computed = getComputedStyle(element);
    return { borderRadius: computed.borderRadius, backgroundColor: computed.backgroundColor };
  });
  expect(calloutStyle.borderRadius).not.toBe("0px");
  expect(calloutStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");

  // Dark theme keeps the color picker operable.
  const themeBefore = await page.locator("html").getAttribute("data-theme");
  await page.getByRole("button", { name: "Dark theme" }).click();
  if (themeBefore !== "dark") {
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  }
  await page.locator(".bn-editor").click();
  await page.keyboard.press(`${MOD}+End`);
  await page.keyboard.press("Enter");
  await page.keyboard.type("Dark color");
  await selectLine(page);
  await openColor(page);
  await page.locator('[data-test="text-color-blue"]').click();
  await expect
    .poll(async () => {
      const blocks = await getDocument(page);
      const darkBlock = blocks.find((block) => inlineText(block) === "Dark color");
      return inlineTextNodes(darkBlock!)[0]?.styles?.textColor;
    })
    .toBe("blue");
});

test("links can be created, edited, removed and reject unsafe schemes", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("Example link");
  await selectLine(page);
  const toolbar = page.locator(".bn-formatting-toolbar");
  await expect(toolbar).toBeVisible();

  await toolbar.getByRole("button", { name: "Create link" }).click();
  await page.getByPlaceholder("Edit URL").fill("https://example.com/");
  await page.getByRole("button", { name: "OK" }).click();
  await expect(page.getByPlaceholder("Edit URL")).toHaveCount(0);

  await expect
    .poll(async () => {
      const content = (await getDocument(page))[0]!.content as InlineNode[];
      return content[0]?.href;
    })
    .toBe("https://example.com/");
  await expect(page.locator(".bn-editor a")).toHaveAttribute("href", "https://example.com/");

  // The link toolbar is shown while the cursor is inside the link; edit the target.
  const linkToolbar = page.locator(".bn-link-toolbar");
  await placeCaretInLink(page);
  await expect(linkToolbar).toBeVisible();
  await linkToolbar.getByRole("button", { name: "Edit link" }).click();
  await expect(page.getByLabel("Edit URL")).toBeVisible();
  await page.getByLabel("Edit URL").fill("https://example.org/updated");
  await page.getByRole("button", { name: "OK" }).click();
  await expect
    .poll(async () => {
      const content = (await getDocument(page))[0]!.content as InlineNode[];
      return content[0]?.href;
    })
    .toBe("https://example.org/updated");
  await expect(page.locator(".bn-editor a")).toHaveAttribute("href", "https://example.org/updated");
  await expect(page.getByLabel("Edit URL")).toHaveCount(0);
  await expect(linkToolbar).toBeHidden();

  // Editing to unsafe schemes is rejected with a visible message and no link change.
  // Editing leaves the cursor at the end of the link, so wait for the toolbar to
  // close and then move back inside it to mount a fresh toolbar.
  for (const unsafe of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>"]) {
    await placeCaretInLink(page);
    await expect(linkToolbar).toBeVisible();
    await linkToolbar.getByRole("button", { name: "Edit link" }).click();
    await expect(page.getByLabel("Edit URL")).toBeVisible();
    await page.getByLabel("Edit URL").fill(unsafe);
    await page.getByRole("button", { name: "OK" }).click();
    await expect(page.getByRole("alert")).toContainText("safe");
    await expect(page.locator(".bn-editor a")).toHaveAttribute(
      "href",
      "https://example.org/updated",
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByLabel("Edit URL")).toHaveCount(0);
  }

  // Remove the link.
  await placeCaretInLink(page);
  await expect(linkToolbar).toBeVisible();
  await linkToolbar.getByRole("button", { name: "Remove link" }).click();
  await expect(page.locator(".bn-editor a")).toHaveCount(0);
  await expect
    .poll(async () => {
      const content = (await getDocument(page))[0]!.content as InlineNode[];
      return content.some((node) => node.type === "link");
    })
    .toBe(false);
  expect(inlineText((await getDocument(page))[0]!)).toBe("Example link");

  // Creating a link with an unsafe scheme on plain text is rejected too.
  await page.locator(".bn-editor").click();
  await selectLine(page);
  for (const unsafe of ["javascript:alert(1)", "data:text/html,hi"]) {
    await toolbar.getByRole("button", { name: "Create link" }).click();
    await expect(page.getByPlaceholder("Edit URL")).toBeVisible();
    await page.getByPlaceholder("Edit URL").fill(unsafe);
    await page.getByRole("button", { name: "OK" }).click();
    await expect(page.getByRole("alert")).toContainText("safe");
    await expect(page.locator(".bn-editor a")).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByPlaceholder("Edit URL")).toHaveCount(0);
    await page.locator(".bn-editor").click();
    await selectLine(page);
  }
  expect(inlineText((await getDocument(page))[0]!)).toBe("Example link");
});

test("multi-block selection applies styles, copies and deletes across blocks", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("First");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Second");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Third");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Fourth");

  await page.getByText("Second", { exact: true }).click();
  await page.keyboard.press("Home");
  await page.keyboard.down("Shift");
  await page.keyboard.press("ArrowDown");
  for (let index = 0; index < "Third".length; index += 1) {
    await page.keyboard.press("ArrowRight");
  }
  await page.keyboard.up("Shift");
  await expect
    .poll(async () => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toContain("Second");
  const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
  expect(selected).toContain("Third");
  expect(selected).not.toContain("Fourth");

  const toolbar = page.locator(".bn-formatting-toolbar");
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Bold" }).click();
  await expect
    .poll(async () => {
      const blocks = await getDocument(page);
      const boldByText = Object.fromEntries(
        blocks.map((block) => [
          inlineText(block),
          Boolean(inlineTextNodes(block)[0]?.styles?.bold),
        ]),
      );
      return {
        first: boldByText.First,
        second: boldByText.Second,
        third: boldByText.Third,
      };
    })
    .toEqual({ first: false, second: true, third: true });

  // Copy keeps the selected text in the clipboard.
  await page.keyboard.press(COPY);
  await expect
    .poll(async () => page.evaluate(async () => navigator.clipboard.readText()))
    .toContain("Second");
  const clipboard = await page.evaluate(async () => navigator.clipboard.readText());
  expect(clipboard).toContain("Third");

  // Delete removes the selected middle content and keeps surrounding blocks valid.
  await page.keyboard.press("Backspace");
  await expect
    .poll(async () => blockTexts(await getDocument(page)).filter((text) => text !== ""))
    .toEqual(["First", "Fourth"]);
  const remaining = await getDocument(page);
  expect(remaining.every((block) => block.type === "paragraph")).toBe(true);
  expect(blockTexts(remaining).some((text) => text === "Second" || text === "Third")).toBe(false);

  // Single-block selection still applies styles to just that block.
  await page.getByText("First", { exact: true }).click();
  await selectLine(page);
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Bold" }).click();
  await expect
    .poll(async () => {
      const blocks = await getDocument(page);
      return blocks
        .filter((block) => inlineText(block) !== "")
        .map((block) => Boolean(inlineTextNodes(block)[0]?.styles?.bold));
    })
    .toEqual([true, false]);
});

test("turn into converts blocks through the accessible control and is undoable", async ({
  page,
}) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("Parent");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Child");
  expect(allBlocks(await getDocument(page))[0]!.children[0]!.children.length).toBe(0);

  const turnInto = page.getByRole("combobox", { name: "Turn into" });
  await expect(turnInto).toBeVisible();

  const conversions: Array<{
    option: string;
    type: string;
    props?: Record<string, unknown>;
  }> = [
    { option: "Heading 2", type: "heading", props: { level: 2 } },
    { option: "Quote", type: "quote" },
    { option: "To-do List", type: "checkListItem", props: { checked: false } },
    { option: "Callout", type: "callout", props: { icon: "💡" } },
    { option: "Bullet List", type: "bulletListItem" },
  ];

  for (const conversion of conversions) {
    await page.getByText("Parent", { exact: true }).click();
    await turnInto.selectOption({ label: conversion.option });
    await expect
      .poll(async () => {
        const block = (await getDocument(page)).find(
          (candidate) => inlineText(candidate) === "Parent",
        );
        return block?.type;
      })
      .toBe(conversion.type);
    const block = (await getDocument(page)).find(
      (candidate) => inlineText(candidate) === "Parent",
    )!;
    if (conversion.props) {
      expect(block.props).toMatchObject(conversion.props);
    }
    expect(block.children.map(inlineText)).toContain("Child");
  }

  // Undo and redo of a turn-into conversion on a fresh document.
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("Undo parent");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Undo child");
  // Close the Yjs undo capture group started by typing so the conversion is its own step.
  await page.keyboard.press(UNDO);
  await page.keyboard.press(REDO);
  await expect
    .poll(async () => {
      const blocks = await getDocument(page);
      return {
        text: inlineText(blocks[0]!),
        child: blocks[0]!.children.map(inlineText),
      };
    })
    .toEqual({ text: "Undo parent", child: ["Undo child"] });
  await page.getByText("Undo parent", { exact: true }).click();
  await page.getByRole("combobox", { name: "Turn into" }).selectOption({ label: "Heading 2" });
  await expect.poll(async () => (await getDocument(page))[0]!.type).toBe("heading");
  await page.locator(".bn-editor").click();
  await page.keyboard.press(UNDO);
  await expect.poll(async () => (await getDocument(page))[0]!.type).toBe("paragraph");
  const undone = (await getDocument(page))[0]!;
  expect(inlineText(undone)).toBe("Undo parent");
  expect(undone.children.map(inlineText)).toContain("Undo child");
  await page.keyboard.press(REDO);
  await expect.poll(async () => (await getDocument(page))[0]!.type).toBe("heading");
  const redone = (await getDocument(page))[0]!;
  expect(redone.props).toMatchObject({ level: 2 });
  expect(inlineText(redone)).toBe("Undo parent");
  expect(redone.children.map(inlineText)).toContain("Undo child");
});

test("markdown shortcuts and inline markdown create the expected block types and styles", async ({
  page,
}) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();

  const shortcuts: Array<{
    input: string;
    type: string;
    text: string;
    props?: Record<string, unknown>;
  }> = [
    { input: "# Heading", type: "heading", text: "Heading", props: { level: 1 } },
    { input: "- Bullet", type: "bulletListItem", text: "Bullet" },
    { input: "1. Numbered", type: "numberedListItem", text: "Numbered" },
    { input: "> Quote", type: "quote", text: "Quote" },
    { input: "[] Todo", type: "checkListItem", text: "Todo", props: { checked: false } },
  ];
  for (const [index, shortcut] of shortcuts.entries()) {
    if (index > 0) {
      await page.keyboard.press("Enter");
    }
    await page.keyboard.type(shortcut.input);
    await expect
      .poll(async () => {
        const blocks = await getDocument(page);
        return blocks[index]?.type;
      })
      .toBe(shortcut.type);
    const block = (await getDocument(page))[index]!;
    expect(inlineText(block)).toBe(shortcut.text);
    if (shortcut.props) {
      expect(block.props).toMatchObject(shortcut.props);
    }
  }

  await page.keyboard.press("Enter");
  await page.keyboard.type("``` ");
  await expect
    .poll(async () => {
      const blocks = await getDocument(page);
      return blocks[blocks.length - 1]?.type;
    })
    .toBe("codeBlock");
  await page.keyboard.type("code sample");
  const codeBlock = (await getDocument(page)).at(-1)!;
  expect(codeBlock.type).toBe("codeBlock");
  expect(inlineText(codeBlock)).toContain("code sample");

  // Inline markdown shortcuts produce bold/italic/code styles and leave slash menu working.
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("**bold** and *italic* and `code`");
  await expect
    .poll(async () => {
      const nodes = inlineTextNodes((await getDocument(page))[0]!);
      return nodes.map((node) => node.styles ?? {});
    })
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ bold: true }),
        expect.objectContaining({ italic: true }),
        expect.objectContaining({ code: true }),
      ]),
    );
  const inlineNodes = inlineTextNodes((await getDocument(page))[0]!);
  expect(inlineNodes.find((node) => node.styles?.bold)?.text).toBe("bold");
  expect(inlineNodes.find((node) => node.styles?.italic)?.text).toBe("italic");
  expect(inlineNodes.find((node) => node.styles?.code)?.text).toBe("code");

  await page.keyboard.press("Enter");
  await page.keyboard.type("/column");
  const menu = page.locator("#bn-suggestion-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /2 columns/ })).toBeVisible();
});

test("undo and redo restore text and block conversions", async ({ page }) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("undo text");
  expect(inlineText((await getDocument(page))[0]!)).toBe("undo text");

  await page.keyboard.press(UNDO);
  await expect.poll(async () => inlineText((await getDocument(page))[0]!)).toBe("");
  await page.keyboard.press(REDO);
  await expect.poll(async () => inlineText((await getDocument(page))[0]!)).toBe("undo text");

  const turnInto = page.getByRole("combobox", { name: "Turn into" });
  await page.getByText("undo text", { exact: true }).click();
  await turnInto.selectOption({ label: "Heading 2" });
  await expect.poll(async () => (await getDocument(page))[0]!.type).toBe("heading");
  await page.locator(".bn-editor").click();
  await page.keyboard.press(UNDO);
  await expect.poll(async () => (await getDocument(page))[0]!.type).toBe("paragraph");
  expect(inlineText((await getDocument(page))[0]!)).toBe("undo text");
  await page.keyboard.press(REDO);
  await expect.poll(async () => (await getDocument(page))[0]!.type).toBe("heading");
  expect((await getDocument(page))[0]!.props).toMatchObject({ level: 2 });
});

test("paste parses plain Markdown and prefers HTML while stripping unsafe markup", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await gotoEditor(page);
  await page.locator(".bn-editor").click();

  await pasteMarkdown(page, "# Pasted heading\n\n- one\n\n- two\n\n**bold** text");
  await expect
    .poll(async () => blockTexts(await getDocument(page)))
    .toEqual(["Pasted heading", "one", "two", "bold text"]);
  const markdownBlocks = await getDocument(page);
  expect(markdownBlocks[0]!.type).toBe("heading");
  expect(markdownBlocks[0]!.props).toMatchObject({ level: 1 });
  expect(markdownBlocks[1]!.type).toBe("bulletListItem");
  expect(markdownBlocks[2]!.type).toBe("bulletListItem");
  expect(
    inlineTextNodes(markdownBlocks[3]!).find((node) => node.text === "bold")?.styles?.bold,
  ).toBe(true);

  // HTML is preferred when both representations are present.
  await page.keyboard.press(`${MOD}+End`);
  await page.keyboard.press("Enter");
  await pasteHtml(
    page,
    "<h1>HTML heading</h1><p><strong>strong</strong> and <em>em</em></p><ul><li>item</li></ul>",
    "# Markdown heading",
  );
  await expect
    .poll(async () => {
      const texts = blockTexts(await getDocument(page));
      return {
        hasHtmlHeading: texts.includes("HTML heading"),
        hasMarkdownHeading: texts.includes("Markdown heading"),
      };
    })
    .toEqual({ hasHtmlHeading: true, hasMarkdownHeading: false });
  const htmlBlocks = await getDocument(page);
  const htmlHeading = htmlBlocks.find((block) => inlineText(block) === "HTML heading")!;
  expect(htmlHeading.type).toBe("heading");
  const strongBlock = htmlBlocks.find((block) => inlineText(block) === "strong and em")!;
  expect(strongBlock.type).toBe("paragraph");
  const strongNodes = inlineTextNodes(strongBlock);
  expect(strongNodes.find((node) => node.text === "strong")?.styles?.bold).toBe(true);
  expect(strongNodes.find((node) => node.text === "em")?.styles?.italic).toBe(true);
  expect(
    htmlBlocks.some((block) => block.type === "bulletListItem" && inlineText(block) === "item"),
  ).toBe(true);

  // Unsafe markup is never rendered or executed.
  await page.keyboard.press(`${MOD}+End`);
  await page.keyboard.press("Enter");
  await pasteHtml(
    page,
    '<div><p>safe<script>window.__pwned=1</script><img src="x" onerror="window.__pwned=2"> text</p></div>',
    "safe text",
  );
  await expect
    .poll(async () => blockTexts(await getDocument(page)).join(" "))
    .toMatch(/\bsafe\b.*\btext\b/);
  const unsafeState = await page.evaluate(() => ({
    pwned: (window as unknown as EditorWindow).__pwned,
    scripts: document.querySelectorAll(".bn-editor script").length,
    handlers: [...document.querySelectorAll(".bn-editor *")].filter((element) =>
      [...element.attributes].some((attribute) => attribute.name.startsWith("on")),
    ).length,
    rawOnError: document.querySelector(".bn-editor")?.innerHTML.includes("onerror") ?? false,
  }));
  expect(unsafeState).toEqual({ pwned: undefined, scripts: 0, handlers: 0, rawOnError: false });
  const unsafeDoc = JSON.stringify(await getDocument(page));
  expect(unsafeDoc).not.toContain("script");
  expect(unsafeDoc).not.toContain("onerror");
});

test("IME input still works after toolbar formatting and inside a column", async ({ page }) => {
  await gotoEditor(page);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("before");
  await selectLine(page);
  const toolbar = page.locator(".bn-formatting-toolbar");
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Bold" }).click();
  await expect
    .poll(async () => Boolean(inlineTextNodes((await getDocument(page))[0]!)[0]?.styles?.bold))
    .toBe(true);

  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await editAsIme(page, ["ㅎ", "하", "한"]);
  await editAsIme(page, ["ㄱ", "그", "글"]);
  await editAsIme(page, ["に", "にほん"], "日本", true);
  await editAsIme(page, ["ni", "nihao"], "你好");
  await expect
    .poll(async () => {
      const blocks = await getDocument(page);
      return { count: blocks.length, text: inlineText(blocks[1]!) };
    })
    .toEqual({ count: 2, text: "한글日本你好" });

  await page.keyboard.press("Enter");
  await insertSlashItem(page, "column", "2 columns");
  await expect(page.locator(".oo-column-list")).toBeVisible();
  await expect(page.locator(".oo-column")).toHaveCount(2);

  await editAsIme(page, ["ㄱ", "그", "글"], undefined, true);
  await editAsIme(page, ["ni", "nihao"], "你好");
  const firstColumnText = page.locator(".oo-column").first().locator(".bn-inline-content").first();
  await expect(firstColumnText).toHaveText("글你好");
  const blocks = await getDocument(page);
  expect(inlineText(blocks[0]!)).toBe("before");
  expect(blocks[1]!.type).toBe("paragraph");
  expect(inlineText(blocks[1]!)).toBe("한글日本你好");
  const columnList = blocks[2]!;
  expect(columnList.type).toBe("columnList");
  expect(inlineText(columnList.children[0]!.children[0]!)).toBe("글你好");
});
