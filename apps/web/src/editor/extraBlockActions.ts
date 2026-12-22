import {
  type EditorBlock,
  type EditorPartialBlock,
  type editorSchema,
  safeHttpsUrl,
  safeHttpUrl,
} from "@ooorganize/editor";
import type { MentionPage } from "./slashMenu.js";

type Editor = typeof editorSchema.BlockNoteEditor;

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Extracts plain text from a block's inline content defensively. */
function inlineText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map(inlineText).join("");
  }
  if (typeof content !== "object" || content === null) {
    return "";
  }
  const record = content as Record<string, unknown>;
  if (record.type === "inlineEquation") {
    return stringValue(recordValue(record.props).formula);
  }
  if (record.type === "pageMention") {
    return stringValue(recordValue(record.props).title);
  }
  if (record.type === "dateMention") {
    const props = recordValue(record.props);
    const label = stringValue(props.label);
    return label.length > 0 ? label : stringValue(props.date);
  }
  if (typeof record.text === "string") {
    return record.text + (record.content !== undefined ? inlineText(record.content) : "");
  }
  if (record.content !== undefined) {
    return inlineText(record.content);
  }
  return "";
}

/** Collects non-empty heading labels recursively in document order. */
export function collectTableOfContents(blocks: readonly EditorBlock[]): string[] {
  const labels: string[] = [];
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const entry of list) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const block = entry as { type?: unknown; content?: unknown; children?: unknown };
      if (block.type === "heading") {
        const text = inlineText(block.content).trim();
        if (text.length > 0) {
          labels.push(text);
        }
      }
      if (Array.isArray(block.children)) {
        visit(block.children);
      }
    }
  };
  visit(blocks);
  return labels;
}

const syncingEditors = new WeakSet<object>();

/**
 * Synchronizes every table-of-contents block with the current headings. Only
 * mismatched blocks are updated and a reentrancy guard prevents update loops.
 */
export function syncTableOfContents(editor: Editor): void {
  if (syncingEditors.has(editor)) {
    return;
  }
  const blocks = editor.document as unknown as readonly EditorBlock[];
  const items = collectTableOfContents(blocks).join("\n");
  const mismatched: Array<{ id: string; items: unknown }> = [];
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const entry of list) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const block = entry as {
        id?: unknown;
        type?: unknown;
        props?: unknown;
        children?: unknown;
      };
      if (block.type === "tableOfContents") {
        const currentItems = recordValue(block.props).items;
        if (typeof currentItems !== "string" || currentItems !== items) {
          if (typeof block.id === "string" && block.id.length > 0) {
            mismatched.push({ id: block.id, items: currentItems });
          }
        }
      }
      if (Array.isArray(block.children)) {
        visit(block.children);
      }
    }
  };
  visit(blocks);
  if (mismatched.length === 0) {
    return;
  }
  syncingEditors.add(editor);
  try {
    for (const block of mismatched) {
      try {
        editor.updateBlock(block.id, {
          props: { items },
        } as unknown as EditorPartialBlock);
      } catch {
        // Malformed blocks are skipped; valid ones still stay in sync.
      }
    }
  } finally {
    syncingEditors.delete(editor);
  }
}

function isEmptyParagraph(block: EditorBlock): boolean {
  if (block.type !== "paragraph") {
    return false;
  }
  const children = Array.isArray(block.children) ? block.children : [];
  if (children.length > 0) {
    return false;
  }
  return inlineText(block.content).trim().length === 0;
}

function focusSafely(editor: Editor, blockId?: string): void {
  try {
    editor.focus();
  } catch {
    // The editor may be unmounted or detached.
  }
  if (blockId !== undefined) {
    try {
      editor.setTextCursorPosition(blockId, "start");
    } catch {
      // Content-only blocks have no inline text cursor to place.
    }
  }
}

export interface ExtraBlockInput {
  type: string;
  props?: Record<string, string>;
}

/**
 * Inserts an extra block at the cursor, converting an empty slash paragraph in
 * place and falling back to the first/last document block without a cursor.
 */
export function insertExtraBlock(editor: Editor, block: ExtraBlockInput): string | undefined {
  const partial = {
    type: block.type,
    ...(block.props ? { props: { ...block.props } } : {}),
  } as unknown as EditorPartialBlock;

  let cursor: EditorBlock | undefined;
  try {
    cursor = editor.getTextCursorPosition().block as EditorBlock;
  } catch {
    cursor = undefined;
  }

  if (cursor !== undefined) {
    if (isEmptyParagraph(cursor)) {
      try {
        const updated = editor.updateBlock(cursor.id, partial);
        focusSafely(editor, updated.id);
        return updated.id;
      } catch {
        // Fall through to insertion after the cursor block.
      }
    }
    try {
      const inserted = editor.insertBlocks([partial], cursor.id, "after");
      const id = inserted[0]?.id;
      focusSafely(editor, id);
      return id;
    } catch {
      // Fall through to the document-edge fallbacks.
    }
  }

  const documentBlocks = editor.document as unknown as readonly EditorBlock[];
  const first = documentBlocks[0];
  const last = documentBlocks[documentBlocks.length - 1];
  const references: EditorBlock[] = [];
  if (first) {
    references.push(first);
  }
  if (last && last !== first) {
    references.push(last);
  }
  for (const reference of references) {
    try {
      const inserted = editor.insertBlocks([partial], reference.id, "after");
      const id = inserted[0]?.id;
      focusSafely(editor, id);
      return id;
    } catch {
      // Try the next available reference block.
    }
  }
  return undefined;
}

/**
 * Inserts a page link (inline page mention, or a child-page block fallback) or
 * a child-page block for a validated page summary.
 */
export function insertPageSelection(
  editor: Editor,
  mode: "link" | "child",
  page: MentionPage,
): void {
  if (typeof page !== "object" || page === null) {
    return;
  }
  const rawId = (page as { id?: unknown }).id;
  const rawTitle = (page as { title?: unknown }).title;
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    return;
  }
  if (typeof rawTitle !== "string" || rawTitle.trim().length === 0) {
    return;
  }
  const pageId = rawId.trim();
  const title = rawTitle;

  if (mode === "child") {
    insertExtraBlock(editor, { type: "childPage", props: { pageId, title } });
    return;
  }

  const inlineEditor = editor as unknown as {
    insertInlineContent?: (content: unknown, options?: { updateSelection?: boolean }) => void;
  };
  if (typeof inlineEditor.insertInlineContent === "function") {
    try {
      inlineEditor.insertInlineContent([{ type: "pageMention", props: { pageId, title } }], {
        updateSelection: true,
      });
      focusSafely(editor);
      return;
    } catch {
      // No text cursor (or inline insertion unavailable): fall back safely.
    }
  }
  insertExtraBlock(editor, { type: "childPage", props: { pageId, title } });
}

/** Inserts a bookmark or embed block after validating its URL. */
export function insertUrlBlock(
  editor: Editor,
  kind: "bookmark" | "embed",
  input: { url: string; title?: string },
): boolean {
  if (typeof input !== "object" || input === null) {
    return false;
  }
  const url = kind === "bookmark" ? safeHttpUrl(input.url) : safeHttpsUrl(input.url);
  if (url === null) {
    return false;
  }
  if (kind === "bookmark") {
    const title = typeof input.title === "string" ? input.title : "";
    return insertExtraBlock(editor, { type: "bookmark", props: { url, title } }) !== undefined;
  }
  return insertExtraBlock(editor, { type: "embed", props: { url } }) !== undefined;
}
