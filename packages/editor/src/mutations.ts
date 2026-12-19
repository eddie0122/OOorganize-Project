import { _blocksToProsemirrorNode, _prosemirrorJSONToBlocks } from "@blocknote/core/yjs";
import { initProseMirrorDoc, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { getHeadlessEditor } from "./editor.js";
import { canonicalUuid, deterministicUuid, newUuid } from "./ids.js";
import { repairStructure } from "./mergeRepair.js";
import { sanitizeValue } from "./sanitize.js";
import type { EditorBlock, EditorPartialBlock } from "./schema.js";
import { DOCUMENT_FRAGMENT, yDocToBlocks } from "./yjs.js";

export class BlockNotFoundError extends Error {
  readonly blockId: string;

  constructor(blockId: string) {
    super(`Block not found: ${blockId}`);
    this.name = "BlockNotFoundError";
    this.blockId = blockId;
  }
}

export class InvalidBlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidBlockError";
  }
}

export interface InsertOptions {
  parentId?: string;
  afterId?: string;
}

export interface BlockUpdate {
  type?: string;
  props?: Record<string, unknown>;
  content?: unknown;
}

type AnyBlock = {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: AnyBlock[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneDoc(doc: Y.Doc): Y.Doc {
  const clone = new Y.Doc();
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc));
  return clone;
}

const CLONE_REPAIR_ORIGIN = "merge-repair";

function editorBlocksFromDoc(doc: Y.Doc): EditorBlock[] {
  const clone = cloneDoc(doc);
  try {
    // Reading through y-prosemirror can edit the document it reads. The clone
    // protects the live document, and the repair fixes merged structure first.
    repairStructure(clone, CLONE_REPAIR_ORIGIN);
    return yDocToBlocks(clone);
  } finally {
    clone.destroy();
  }
}

function changedIds(block: unknown): AnyBlock {
  if (!isRecord(block)) {
    throw new InvalidBlockError("A block must be an object.");
  }
  if (Array.isArray(block.children)) {
    return {
      ...(block as AnyBlock),
      id: newUuid(),
      children: block.children.map(changedIds),
    };
  }
  if (block.children !== undefined) {
    throw new InvalidBlockError("Block children must be an array.");
  }
  return { ...(block as AnyBlock), id: newUuid() };
}

function validatePropValue(
  type: string,
  key: string,
  value: unknown,
  propSchema: Record<string, { default?: unknown; values?: readonly unknown[] }>,
): void {
  const spec = propSchema[key];
  if (!spec) {
    throw new InvalidBlockError(`Unknown prop "${key}" for block type "${type}".`);
  }
  if (spec.values && !spec.values.includes(value)) {
    throw new InvalidBlockError(`Invalid value for prop "${key}" on block type "${type}".`);
  }
  if (spec.default !== undefined && spec.default !== null && value !== undefined) {
    const expected = typeof spec.default;
    if (
      expected === "number" &&
      (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    ) {
      throw new InvalidBlockError(`Invalid value for prop "${key}" on block type "${type}".`);
    }
    if (expected === "boolean" && typeof value !== "boolean") {
      throw new InvalidBlockError(`Invalid value for prop "${key}" on block type "${type}".`);
    }
    if (expected === "string" && typeof value !== "string") {
      throw new InvalidBlockError(`Invalid value for prop "${key}" on block type "${type}".`);
    }
  }
}

function validateBlockTree(blocks: unknown, parentType?: string): AnyBlock[] {
  if (!Array.isArray(blocks)) {
    throw new InvalidBlockError("Blocks must be an array.");
  }
  const editor = getHeadlessEditor();
  const specs = editor.schema.blockSpecs as Record<
    string,
    {
      config: {
        propSchema?: Record<string, { default?: unknown; values?: readonly unknown[] }>;
        children?: {
          allow?: readonly string[] | "blocks";
          exclude?: readonly string[];
          min?: number;
          max?: number;
        };
        placeable?: string;
        layoutOnly?: boolean;
      };
    }
  >;

  return blocks.map((block) => {
    if (!isRecord(block)) {
      throw new InvalidBlockError("A block must be an object.");
    }
    if (typeof block.type !== "string") {
      throw new InvalidBlockError("A block needs a string type.");
    }
    const spec = specs[block.type];
    if (!spec) {
      throw new InvalidBlockError(`Unknown block type: ${block.type}`);
    }
    if (block.props !== undefined && !isRecord(block.props)) {
      throw new InvalidBlockError("Block props must be an object.");
    }
    const props = (block.props ?? {}) as Record<string, unknown>;
    const propSchema = spec.config.propSchema ?? {};
    for (const [key, value] of Object.entries(props)) {
      validatePropValue(block.type, key, value, propSchema);
    }
    if (block.children !== undefined && !Array.isArray(block.children)) {
      throw new InvalidBlockError("Block children must be an array.");
    }
    const children = validateBlockTree(block.children ?? [], block.type);

    if (spec.config.children !== undefined) {
      const rule = spec.config.children;
      if (typeof rule.allow !== "string" && Array.isArray(rule.allow)) {
        for (const child of children) {
          if (!rule.allow.includes(child.type)) {
            throw new InvalidBlockError(
              `Block type "${child.type}" is not allowed inside "${block.type}".`,
            );
          }
        }
      }
      if (rule.exclude) {
        for (const child of children) {
          if (rule.exclude.includes(child.type)) {
            throw new InvalidBlockError(
              `Block type "${child.type}" is not allowed inside "${block.type}".`,
            );
          }
        }
      }
      if (rule.allow === "blocks") {
        for (const child of children) {
          const childSpec = specs[child.type];
          if (childSpec?.config.layoutOnly) {
            throw new InvalidBlockError(
              `Block type "${child.type}" is not allowed inside "${block.type}".`,
            );
          }
        }
      }
      if (rule.min !== undefined && children.length < rule.min) {
        throw new InvalidBlockError(
          `Block type "${block.type}" needs at least ${rule.min} children.`,
        );
      }
      if (rule.max !== undefined && children.length > rule.max) {
        throw new InvalidBlockError(
          `Block type "${block.type}" allows at most ${rule.max} children.`,
        );
      }
    }

    // A named-only layout block can only sit in a container whose allow list
    // includes it.
    if (spec.config.placeable === "namedOnly" && spec.config.layoutOnly) {
      if (parentType === undefined || specs[parentType]?.config.children === undefined) {
        throw new InvalidBlockError(`Block type "${block.type}" is not allowed here.`);
      }
    }

    return block as AnyBlock;
  });
}

function buildPmDoc(blocks: unknown) {
  const editor = getHeadlessEditor();
  validateBlockTree(blocks);
  try {
    const pmDoc = _blocksToProsemirrorNode(editor, blocks as EditorPartialBlock[]);
    pmDoc.check();
    return pmDoc;
  } catch (error) {
    if (error instanceof InvalidBlockError) {
      throw error;
    }
    throw new InvalidBlockError(error instanceof Error ? error.message : String(error));
  }
}

function fullBlocksFromPmDoc(pmDoc: ReturnType<typeof buildPmDoc>): EditorBlock[] {
  return _prosemirrorJSONToBlocks(getHeadlessEditor(), pmDoc.toJSON()) as EditorBlock[];
}

function applyBlocks(doc: Y.Doc, newBlocks: EditorPartialBlock[], origin?: unknown): EditorBlock[] {
  const pmDoc = buildPmDoc(newBlocks);
  const fullBlocks = fullBlocksFromPmDoc(pmDoc);
  const pmSchema = getHeadlessEditor().pmSchema;
  const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  doc.transact(() => {
    const { meta } = initProseMirrorDoc(fragment, pmSchema);
    updateYFragment(doc, fragment, pmDoc, meta);
  }, origin);
  return fullBlocks;
}

function findBlock(
  blocks: AnyBlock[],
  id: string,
  parent: AnyBlock | null = null,
): { parent: AnyBlock | null; siblings: AnyBlock[]; index: number; block: AnyBlock } | null {
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block) continue;
    if (block.id === id) {
      return { parent, siblings: blocks, index, block };
    }
    if (block.children) {
      const found = findBlock(block.children, id, block);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function findTopLevelBlocksByIds(blocks: EditorBlock[], ids: Set<string>): EditorBlock[] {
  const found: EditorBlock[] = [];
  for (const block of blocks) {
    if (ids.has(block.id)) {
      found.push(block);
    } else if (block.children.length > 0) {
      found.push(...findTopLevelBlocksByIds(block.children, ids));
    }
  }
  return found;
}

function cloneBlocks<T>(blocks: T[]): T[] {
  return JSON.parse(JSON.stringify(blocks)) as T[];
}

export function insertBlocks(
  doc: Y.Doc,
  blocks: EditorPartialBlock[],
  options: InsertOptions = {},
  origin?: unknown,
): EditorBlock[] {
  if (!Array.isArray(blocks)) {
    throw new InvalidBlockError("Blocks must be an array.");
  }
  const prepared = sanitizeValue(blocks).map(changedIds);
  const insertedIds = new Set(prepared.map((block) => block.id as string));
  if (prepared.length === 0) {
    return [];
  }

  const current = cloneBlocks(editorBlocksFromDoc(doc)) as AnyBlock[];

  if (options.parentId !== undefined && options.afterId !== undefined) {
    const parent = findBlock(current, options.parentId);
    if (!parent) {
      throw new BlockNotFoundError(options.parentId);
    }
    const after = findBlock(current, options.afterId);
    if (!after) {
      throw new BlockNotFoundError(options.afterId);
    }
    if (after.parent?.id !== options.parentId) {
      throw new InvalidBlockError("afterId is not a child of parentId.");
    }
    after.siblings.splice(after.index + 1, 0, ...prepared);
  } else if (options.afterId !== undefined) {
    const after = findBlock(current, options.afterId);
    if (!after) {
      throw new BlockNotFoundError(options.afterId);
    }
    after.siblings.splice(after.index + 1, 0, ...prepared);
  } else if (options.parentId !== undefined) {
    const parent = findBlock(current, options.parentId);
    if (!parent) {
      throw new BlockNotFoundError(options.parentId);
    }
    parent.block.children ??= [];
    parent.block.children.push(...prepared);
  } else {
    current.push(...prepared);
  }

  const fullBlocks = applyBlocks(doc, current as EditorPartialBlock[], origin);
  return findTopLevelBlocksByIds(fullBlocks, insertedIds);
}

export function updateBlock(
  doc: Y.Doc,
  id: string,
  update: BlockUpdate,
  origin?: unknown,
): EditorBlock {
  if (!isRecord(update)) {
    throw new InvalidBlockError("The block update must be an object.");
  }
  const cleanUpdate = sanitizeValue(update);
  const current = cloneBlocks(editorBlocksFromDoc(doc)) as AnyBlock[];
  const found = findBlock(current, id);
  if (!found) {
    throw new BlockNotFoundError(id);
  }
  if (cleanUpdate.type !== undefined && typeof cleanUpdate.type !== "string") {
    throw new InvalidBlockError("Block type must be a string.");
  }
  if (cleanUpdate.props !== undefined && !isRecord(cleanUpdate.props)) {
    throw new InvalidBlockError("Block props must be an object.");
  }
  const updated: AnyBlock = {
    ...found.block,
    id: found.block.id,
    children: found.block.children ?? [],
  };
  if (cleanUpdate.type !== undefined && cleanUpdate.type !== found.block.type) {
    const specs = getHeadlessEditor().schema.blockSpecs as Record<
      string,
      { config: { propSchema?: Record<string, unknown> } }
    >;
    const newSchema = specs[cleanUpdate.type]?.config.propSchema ?? {};
    const keptProps: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(found.block.props ?? {})) {
      if (Object.hasOwn(newSchema, key)) {
        keptProps[key] = value;
      }
    }
    updated.type = cleanUpdate.type;
    updated.props = keptProps;
  }
  if (cleanUpdate.props !== undefined) {
    updated.props = { ...(updated.props ?? {}), ...cleanUpdate.props };
  }
  if (cleanUpdate.content !== undefined) {
    updated.content = cleanUpdate.content;
  }
  // Keep the id and the children.
  updated.id = found.block.id;
  found.siblings[found.index] = updated;

  const fullBlocks = applyBlocks(doc, current as EditorPartialBlock[], origin);
  const result = findBlock(fullBlocks as AnyBlock[], id);
  if (!result) {
    throw new InvalidBlockError("Updated block disappeared.");
  }
  return result.block as unknown as EditorBlock;
}

function emptyParagraph(seed?: string): AnyBlock {
  return {
    id: seed === undefined ? newUuid() : deterministicUuid(seed),
    type: "paragraph",
    props: {},
    content: [],
    children: [],
  };
}

function createEmptyParagraphElement(seed: string): Y.XmlElement {
  const container = new Y.XmlElement("blockContainer");
  container.setAttribute("id", deterministicUuid(seed));
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.setAttribute("backgroundColor", "default");
  paragraph.setAttribute("textColor", "default");
  paragraph.setAttribute("textAlignment", "left");
  container.insert(0, [paragraph]);
  return container;
}

function findYElementById(parent: Y.XmlFragment, id: string): Y.XmlElement | null {
  for (const child of parent.toArray()) {
    if (!(child instanceof Y.XmlElement)) {
      continue;
    }
    if (child.getAttribute("id") === id) {
      return child;
    }
    const found = findYElementById(child, id);
    if (found) {
      return found;
    }
  }
  return null;
}

function replaceChildrenWithEmptyParagraph(
  doc: Y.Doc,
  parentId: string | null,
  seed: string,
  origin?: unknown,
): boolean {
  const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  if (parentId === null) {
    let group = fragment
      .toArray()
      .find(
        (child): child is Y.XmlElement =>
          child instanceof Y.XmlElement && child.nodeName === "blockGroup",
      );
    doc.transact(() => {
      if (!group) {
        group = new Y.XmlElement("blockGroup");
        fragment.insert(fragment.length, [group]);
      } else {
        group.delete(0, group.length);
      }
      group.insert(0, [createEmptyParagraphElement(seed)]);
    }, origin);
    return true;
  }
  const parent = findYElementById(fragment, parentId);
  if (!parent) {
    return false;
  }
  doc.transact(() => {
    parent.delete(0, parent.length);
    parent.insert(0, [createEmptyParagraphElement(seed)]);
  }, origin);
  return true;
}

export function removeBlock(doc: Y.Doc, id: string, origin?: unknown): void {
  const current = cloneBlocks(editorBlocksFromDoc(doc)) as AnyBlock[];
  const found = findBlock(current, id);
  if (!found) {
    throw new BlockNotFoundError(id);
  }
  found.siblings.splice(found.index, 1);

  if (found.parent === null && current.length === 0) {
    const seed = `removed:${found.block.id ?? ""}`;
    if (replaceChildrenWithEmptyParagraph(doc, null, seed, origin)) {
      return;
    }
    current.push(emptyParagraph(seed));
  } else if (found.parent !== null) {
    const parent = found.parent;
    const parentType = parent.type;
    if (parentType === "column" && (parent.children?.length ?? 0) === 0) {
      // Columns need at least one block; keep the layout valid.
      const seed = `column:${parent.id ?? ""}`;
      if (
        parent.id !== undefined &&
        replaceChildrenWithEmptyParagraph(doc, parent.id, seed, origin)
      ) {
        return;
      }
      parent.children = [emptyParagraph(seed)];
    } else if (parentType === "columnList" && (parent.children?.length ?? 0) < 2) {
      // A column list needs two columns. Dissolve the remaining columns into
      // ordinary blocks at the column list's position.
      const replacement: AnyBlock[] = [];
      for (const column of parent.children ?? []) {
        for (const child of column.children ?? []) {
          replacement.push(child);
        }
      }
      const listEntry = findBlock(current, parent.id ?? "");
      if (listEntry) {
        listEntry.siblings.splice(listEntry.index, 1, ...replacement);
      }
    }
  }
  if (current.length === 0) {
    replaceChildrenWithEmptyParagraph(doc, null, "empty-page", origin);
    return;
  }

  applyBlocks(doc, current as EditorPartialBlock[], origin);
}

export function repairBlockIds(
  doc: Y.Doc,
  isTaken: (id: string) => boolean,
  origin?: unknown,
): number {
  const pmSchema = getHeadlessEditor().pmSchema;
  const idNodeNames = new Set(
    Object.entries(pmSchema.nodes)
      .filter(([, type]) =>
        Object.hasOwn((type as unknown as { attrs: Record<string, unknown> }).attrs, "id"),
      )
      .map(([name]) => name),
  );
  const seen = new Set<string>();
  let changed = 0;

  const visit = (type: Y.XmlElement): void => {
    if (idNodeNames.has(type.nodeName)) {
      const raw = type.getAttribute("id");
      const canonical = typeof raw === "string" ? canonicalUuid(raw) : null;
      const invalid =
        typeof raw !== "string" || canonical === null || seen.has(canonical) || isTaken(raw);
      if (invalid) {
        let nextId = newUuid();
        while (seen.has(nextId) || isTaken(nextId)) {
          nextId = newUuid();
        }
        type.setAttribute("id", nextId);
        seen.add(nextId);
        changed += 1;
      } else {
        seen.add(canonical);
      }
    }
    for (const child of type.toArray()) {
      if (child instanceof Y.XmlElement) {
        visit(child);
      }
    }
  };

  doc.transact(() => {
    const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
    for (const child of fragment.toArray()) {
      if (child instanceof Y.XmlElement) {
        visit(child);
      }
    }
  }, origin);

  return changed;
}
