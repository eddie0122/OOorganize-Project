import * as Y from "yjs";
import { newUuid } from "./ids.js";
import { repairStructure } from "./mergeRepair.js";
import { sanitizeText, sanitizeValue } from "./sanitize.js";
import type { EditorBlock } from "./schema.js";
import { blocksToYDoc, DOCUMENT_FRAGMENT, yDocToBlocks } from "./yjs.js";

export interface ProjectedBlockData {
  props: Record<string, unknown>;
  content: unknown;
}

export interface ProjectedBlock {
  id: string;
  parentBlockId: string | null;
  position: number;
  type: string;
  data: ProjectedBlockData;
  plainText: string;
  hasChildren: boolean;
}

function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map(contentText).join("");
  }
  if (typeof content !== "object" || content === null) {
    return "";
  }
  const record = content as Record<string, unknown>;
  if (typeof record.text === "string") {
    return record.text + (record.content !== undefined ? contentText(record.content) : "");
  }
  if (record.type === "inlineEquation") {
    const props = record.props;
    if (typeof props === "object" && props !== null) {
      const formula = (props as Record<string, unknown>).formula;
      if (typeof formula === "string") {
        return formula;
      }
    }
    return "";
  }
  if (record.type === "pageMention") {
    const props = record.props;
    if (typeof props === "object" && props !== null) {
      const title = (props as Record<string, unknown>).title;
      if (typeof title === "string") {
        return title;
      }
    }
    return "";
  }
  if (record.type === "dateMention") {
    const props = record.props;
    if (typeof props === "object" && props !== null) {
      const recordProps = props as Record<string, unknown>;
      const label = recordProps.label;
      if (typeof label === "string" && label.length > 0) {
        return label;
      }
      const date = recordProps.date;
      if (typeof date === "string") {
        return date;
      }
    }
    return "";
  }
  if (Array.isArray(record.rows)) {
    return record.rows
      .map((row) => {
        if (typeof row !== "object" || row === null) return "";
        const cells = (row as Record<string, unknown>).cells;
        if (!Array.isArray(cells)) return "";
        return cells.map(contentText).join("\t");
      })
      .join("\n");
  }
  if (record.content !== undefined) {
    return contentText(record.content);
  }
  return "";
}

function propsText(type: string, props: unknown): string {
  if (typeof props !== "object" || props === null || Array.isArray(props)) {
    return "";
  }
  const record = props as Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const labels = (value: unknown): string[] => {
    const raw = text(value);
    if (raw.length === 0) {
      return [];
    }
    return raw
      .split(/\r?\n/)
      .map((label) => label.trim())
      .filter((label) => label.length > 0);
  };
  switch (type) {
    case "childPage": {
      const title = text(record.title);
      return title.trim().length > 0 ? title : "";
    }
    case "breadcrumb":
      return labels(record.items).join(" / ");
    case "tableOfContents":
      return labels(record.items).join(" ");
    case "bookmark": {
      const title = text(record.title).trim();
      const url = text(record.url).trim();
      return [title, url].filter((part) => part.length > 0).join(" ");
    }
    case "embed":
      return text(record.url);
    default:
      return "";
  }
}

function flatten(blocks: EditorBlock[]): ProjectedBlock[] {
  const result: ProjectedBlock[] = [];
  const walk = (list: EditorBlock[], parentId: string | null): void => {
    for (let position = 0; position < list.length; position += 1) {
      const block = list[position];
      if (!block) continue;
      const children = block.children ?? [];
      const props = sanitizeValue(block.props as Record<string, unknown>);
      const content = sanitizeValue(block.content);
      result.push({
        id: block.id,
        parentBlockId: parentId,
        position,
        type: block.type,
        data: {
          props,
          content,
        },
        plainText: sanitizeText(contentText(content) + propsText(block.type, block.props)),
        hasChildren: children.length > 0,
      });
      walk(children as EditorBlock[], block.id);
    }
  };
  walk(blocks, null);
  return result;
}

/**
 * Projects the Y.Doc into blocks-table rows. Reads a clone so y-prosemirror's
 * conversion cannot modify the live document.
 */
export function projectBlocks(doc: Y.Doc): ProjectedBlock[] {
  const clone = new Y.Doc();
  try {
    Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc));
    // yDocToBlocks uses the headless editor's schema; reading can remove
    // schema-invalid elements and merge text, which is why the clone exists.
    repairStructure(clone, "merge-repair");
    void clone.getXmlFragment(DOCUMENT_FRAGMENT);
    return flatten(yDocToBlocks(clone));
  } finally {
    clone.destroy();
  }
}

/** A new document with one empty paragraph with a generated UUID. */
export function createInitialDocument(): Uint8Array {
  const doc = blocksToYDoc([
    {
      id: newUuid(),
      type: "paragraph",
      props: {},
      content: [],
      children: [],
    },
  ]);
  try {
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/** The encoded Yjs state for a new page together with its blocks projection. */
export interface InitialPageContent {
  state: Uint8Array;
  blocks: ProjectedBlock[];
}

/**
 * Creates the initial Yjs state for a new page (one empty paragraph) and the
 * matching projection rows for the same document. The state and its blocks
 * always describe the same generated block id.
 */
export function createInitialPageContent(): InitialPageContent {
  const state = createInitialDocument();
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return { state, blocks: projectBlocks(doc) };
  } finally {
    doc.destroy();
  }
}

/** Returns the block ids currently in the document, in document order. */
export function blockIds(doc: Y.Doc): string[] {
  return projectBlocks(doc).map((block) => block.id);
}
