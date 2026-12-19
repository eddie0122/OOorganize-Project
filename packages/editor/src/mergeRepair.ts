import * as Y from "yjs";
import { getHeadlessEditor } from "./editor.js";
import { deterministicUuid } from "./ids.js";
import { DOCUMENT_FRAGMENT } from "./yjs.js";

/** Origin for repair transactions. The undo manager does not track it. */
const MERGE_REPAIR_ORIGIN = Symbol("oo-merge-repair");

interface RepairContext {
  fixes: number;
}

type XmlChild = Y.XmlElement | Y.XmlText | Y.XmlHook;

let blockContentNames: Set<string> | undefined;

function getBlockContentNames(): Set<string> {
  if (blockContentNames === undefined) {
    const names = new Set<string>();
    const nodes = getHeadlessEditor().pmSchema.nodes as Record<
      string,
      { spec: { group?: string } }
    >;
    for (const [name, node] of Object.entries(nodes)) {
      const group = node.spec.group;
      if (typeof group === "string" && group.split(" ").includes("blockContent")) {
        names.add(name);
      }
    }
    blockContentNames = names;
  }
  return blockContentNames;
}

function isBlockContent(element: Y.XmlElement): boolean {
  return getBlockContentNames().has(element.nodeName);
}

function isStructuralNode(element: Y.XmlElement): boolean {
  return (
    element.nodeName === "blockContainer" ||
    element.nodeName === "blockGroup" ||
    element.nodeName === "columnList" ||
    element.nodeName === "column"
  );
}

function isDeleted(element: Y.XmlElement): boolean {
  const internal = element as unknown as { _item?: { deleted?: boolean } | null };
  return internal._item?.deleted === true;
}

function parentOf(element: Y.XmlElement): Y.XmlFragment | null {
  const parent = element.parent;
  return parent instanceof Y.XmlFragment ? parent : null;
}

function removeFromParent(element: Y.XmlElement, context: RepairContext): boolean {
  const parent = parentOf(element);
  if (!parent) {
    return false;
  }
  const index = parent.toArray().indexOf(element);
  if (index < 0) {
    return false;
  }
  parent.delete(index, 1);
  context.fixes += 1;
  return true;
}

function createParagraphContent(): Y.XmlElement {
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.setAttribute("backgroundColor", "default");
  paragraph.setAttribute("textColor", "default");
  paragraph.setAttribute("textAlignment", "left");
  return paragraph;
}

function createEmptyParagraphBlock(seed: string): Y.XmlElement {
  const container = new Y.XmlElement("blockContainer");
  container.setAttribute("id", deterministicUuid(seed));
  container.insert(0, [createParagraphContent()]);
  return container;
}

function cloneChild(child: Y.XmlElement | Y.XmlText): Y.XmlElement | Y.XmlText {
  return child.clone();
}

function moveGroupChildren(later: Y.XmlElement, first: Y.XmlElement): void {
  const children = later
    .toArray()
    .filter(
      (child): child is Y.XmlElement | Y.XmlText =>
        child instanceof Y.XmlElement || child instanceof Y.XmlText,
    );
  if (children.length > 0) {
    first.insert(
      first.length,
      children.map((child) => cloneChild(child)),
    );
  }
}

function elementToString(element: Y.XmlElement): string {
  try {
    return element.toString();
  } catch {
    return "";
  }
}

function dedupeSiblingBlocks(children: XmlChild[], context: RepairContext): XmlChild[] {
  const firstById = new Map<string, Y.XmlElement>();
  const kept: XmlChild[] = [];
  for (const child of children) {
    if (!(child instanceof Y.XmlElement)) {
      kept.push(child);
      continue;
    }
    const id = child.getAttribute("id");
    if (typeof id !== "string" || id.length === 0) {
      kept.push(child);
      continue;
    }
    const first = firstById.get(id);
    if (first !== undefined) {
      if (elementToString(first) === elementToString(child)) {
        if (removeFromParent(child, context)) {
          continue;
        }
      }
    } else {
      firstById.set(id, child);
    }
    kept.push(child);
  }
  return kept;
}

function repairBlockGroup(
  group: Y.XmlElement,
  context: RepairContext,
  targets: Set<Y.XmlElement> | null,
): void {
  const children = group.toArray();
  for (const child of children) {
    if (!(child instanceof Y.XmlElement) || !isStructuralNode(child)) {
      continue;
    }
    if (targets !== null && !targets.has(child)) {
      continue;
    }
    if (child.nodeName === "blockContainer") {
      repairBlockContainer(child, context, targets);
    } else if (child.nodeName === "columnList") {
      repairColumnList(child, context, targets);
    } else if (child.nodeName === "column") {
      repairColumn(child, context, targets);
    }
  }
  dedupeSiblingBlocks(group.toArray(), context);
}

function repairColumn(
  column: Y.XmlElement,
  context: RepairContext,
  targets: Set<Y.XmlElement> | null,
): void {
  const id = column.getAttribute("id");
  for (const child of column.toArray()) {
    if (!(child instanceof Y.XmlElement) || child.nodeName !== "blockContainer") {
      continue;
    }
    if (targets !== null && !targets.has(child)) {
      continue;
    }
    repairBlockContainer(child, context, targets);
  }
  dedupeSiblingBlocks(column.toArray(), context);
  const hasBlock = column
    .toArray()
    .some((child) => child instanceof Y.XmlElement && child.nodeName === "blockContainer");
  if (!hasBlock) {
    const seed = `column:${typeof id === "string" ? id : "unknown"}`;
    column.insert(column.length, [createEmptyParagraphBlock(seed)]);
    context.fixes += 1;
  }
}

function repairColumnList(
  columnList: Y.XmlElement,
  context: RepairContext,
  targets: Set<Y.XmlElement> | null,
): void {
  for (const child of columnList.toArray()) {
    if (!(child instanceof Y.XmlElement) || child.nodeName !== "column") {
      continue;
    }
    if (targets !== null && !targets.has(child)) {
      continue;
    }
    repairColumn(child, context, targets);
  }
  dedupeSiblingBlocks(columnList.toArray(), context);
  const columns = columnList
    .toArray()
    .filter((child) => child instanceof Y.XmlElement && child.nodeName === "column");
  if (columns.length === 0) {
    removeFromParent(columnList, context);
  }
}

function repairBlockContainer(
  container: Y.XmlElement,
  context: RepairContext,
  targets: Set<Y.XmlElement> | null,
): void {
  const initialChildren = container
    .toArray()
    .filter((child): child is Y.XmlElement => child instanceof Y.XmlElement);
  const contentChildren = initialChildren.filter(isBlockContent);
  if (contentChildren.length > 1) {
    for (const extra of contentChildren.slice(1)) {
      removeFromParent(extra, context);
    }
  } else if (contentChildren.length === 0) {
    container.insert(0, [createParagraphContent()]);
    context.fixes += 1;
  }

  let groups = container
    .toArray()
    .filter(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "blockGroup",
    );
  if (groups.length > 1) {
    const first = groups[0];
    if (first) {
      for (const later of groups.slice(1)) {
        moveGroupChildren(later, first);
        removeFromParent(later, context);
      }
      dedupeSiblingBlocks(first.toArray(), context);
      groups = [first];
    }
  }

  const group = groups[0];
  if (!group) {
    return;
  }
  if (targets === null || targets.has(group)) {
    repairBlockGroup(group, context, targets);
  }
  if (group.length === 0 && !isDeleted(group)) {
    removeFromParent(group, context);
  }
}

function repairFragment(fragment: Y.XmlFragment, context: RepairContext): void {
  let groups = fragment
    .toArray()
    .filter(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "blockGroup",
    );
  if (groups.length > 1) {
    const first = groups[0];
    if (first) {
      for (const later of groups.slice(1)) {
        moveGroupChildren(later, first);
        const index = fragment.toArray().indexOf(later);
        if (index >= 0) {
          fragment.delete(index, 1);
          context.fixes += 1;
        }
      }
      dedupeSiblingBlocks(first.toArray(), context);
      groups = [first];
    }
  }
  if (groups.length === 0) {
    const group = new Y.XmlElement("blockGroup");
    group.insert(0, [createEmptyParagraphBlock("empty-page")]);
    fragment.insert(fragment.length, [group]);
    context.fixes += 1;
    return;
  }
  const group = groups[0];
  if (!group) {
    return;
  }
  repairBlockGroup(group, context, null);
  if (group.length === 0 && !isDeleted(group)) {
    group.insert(0, [createEmptyParagraphBlock("empty-page")]);
    context.fixes += 1;
  }
}

function hasDuplicateSiblingBlocks(children: XmlChild[]): boolean {
  const firstById = new Map<string, Y.XmlElement>();
  for (const child of children) {
    if (!(child instanceof Y.XmlElement)) {
      continue;
    }
    const id = child.getAttribute("id");
    if (typeof id !== "string" || id.length === 0) {
      continue;
    }
    const first = firstById.get(id);
    if (first === undefined) {
      firstById.set(id, child);
    } else if (elementToString(first) === elementToString(child)) {
      return true;
    }
  }
  return false;
}

function needsRepairGroup(group: Y.XmlElement): boolean {
  if (hasDuplicateSiblingBlocks(group.toArray())) {
    return true;
  }
  for (const child of group.toArray()) {
    if (!(child instanceof Y.XmlElement) || !isStructuralNode(child)) {
      continue;
    }
    if (child.nodeName === "blockContainer" && needsRepairContainer(child)) {
      return true;
    }
    if (child.nodeName === "columnList" && needsRepairColumnList(child)) {
      return true;
    }
  }
  return false;
}

function needsRepairContainer(container: Y.XmlElement): boolean {
  const children = container
    .toArray()
    .filter((child): child is Y.XmlElement => child instanceof Y.XmlElement);
  const contents = children.filter(isBlockContent);
  if (contents.length !== 1) {
    return true;
  }
  const groups = children.filter((child) => child.nodeName === "blockGroup");
  if (groups.length > 1) {
    return true;
  }
  const group = groups[0];
  if (!group) {
    return false;
  }
  if (group.length === 0) {
    return true;
  }
  return needsRepairGroup(group);
}

function needsRepairColumn(column: Y.XmlElement): boolean {
  if (hasDuplicateSiblingBlocks(column.toArray())) {
    return true;
  }
  const blocks = column
    .toArray()
    .filter(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "blockContainer",
    );
  if (blocks.length === 0) {
    return true;
  }
  return blocks.some((block) => needsRepairContainer(block));
}

function needsRepairColumnList(columnList: Y.XmlElement): boolean {
  if (hasDuplicateSiblingBlocks(columnList.toArray())) {
    return true;
  }
  const columns = columnList
    .toArray()
    .filter(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "column",
    );
  if (columns.length === 0) {
    return true;
  }
  return columns.some((column) => needsRepairColumn(column));
}

function needsRepairFragment(fragment: Y.XmlFragment): boolean {
  if (fragment.length === 0) {
    return false;
  }
  const groups = fragment
    .toArray()
    .filter(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "blockGroup",
    );
  if (groups.length !== 1) {
    return true;
  }
  const group = groups[0];
  if (!group) {
    return true;
  }
  if (group.length === 0) {
    return true;
  }
  return needsRepairGroup(group);
}

/**
 * Repairs structural conflicts produced by merging concurrent Yjs edits before
 * y-prosemirror reads the document. Returns the number of fixes; a healthy
 * document is left untouched with no transaction and no update.
 */
export function repairStructure(doc: Y.Doc, origin: unknown): number {
  const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  if (!needsRepairFragment(fragment)) {
    return 0;
  }
  let fixes = 0;
  doc.transact(() => {
    const context: RepairContext = { fixes: 0 };
    repairFragment(fragment, context);
    fixes = context.fixes;
  }, origin);
  return fixes;
}

function depth(element: Y.XmlElement): number {
  let current: Y.XmlElement | null = element;
  let result = 0;
  while (current) {
    result += 1;
    const parent: Y.AbstractType<unknown> | null = current.parent;
    current = parent instanceof Y.XmlElement ? parent : null;
  }
  return result;
}

function repairScoped(doc: Y.Doc, transaction: Y.Transaction): number {
  const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  const targets = new Set<Y.XmlElement>();
  let includeFragment = false;
  for (const type of transaction.changed.keys()) {
    if (type instanceof Y.XmlElement) {
      let current: Y.XmlElement | null = type;
      while (current) {
        if (isStructuralNode(current)) {
          targets.add(current);
        }
        const parent: Y.AbstractType<unknown> | null = current.parent;
        if (parent instanceof Y.XmlElement) {
          current = parent;
          continue;
        }
        if (parent instanceof Y.XmlFragment) {
          includeFragment = true;
        }
        current = null;
      }
    } else if (type instanceof Y.XmlText) {
    } else if (type instanceof Y.XmlFragment) {
      includeFragment = true;
    }
  }
  if (targets.size === 0 && !includeFragment) {
    return 0;
  }
  const ordered = [...targets].sort((left, right) => depth(right) - depth(left));
  let fixes = 0;
  doc.transact(() => {
    const context: RepairContext = { fixes: 0 };
    for (const target of ordered) {
      if (isDeleted(target)) {
        continue;
      }
      if (target.nodeName === "blockGroup") {
        repairBlockGroup(target, context, null);
      } else if (target.nodeName === "blockContainer") {
        repairBlockContainer(target, context, null);
      } else if (target.nodeName === "column") {
        repairColumn(target, context, null);
      } else if (target.nodeName === "columnList") {
        repairColumnList(target, context, null);
      }
    }
    if (includeFragment) {
      const groups = fragment
        .toArray()
        .filter(
          (child): child is Y.XmlElement =>
            child instanceof Y.XmlElement && child.nodeName === "blockGroup",
        );
      if (groups.length > 1 || groups.length === 0 || groups[0]?.length === 0) {
        // Fragment-level rules only: merge extra top-level groups or make sure
        // an empty page still has a paragraph. Do not rescan every block here.
        repairFragmentLevel(fragment, context);
      }
    }
    fixes = context.fixes;
  }, MERGE_REPAIR_ORIGIN);
  return fixes;
}

function repairFragmentLevel(fragment: Y.XmlFragment, context: RepairContext): void {
  let groups = fragment
    .toArray()
    .filter(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === "blockGroup",
    );
  if (groups.length > 1) {
    const first = groups[0];
    if (first) {
      for (const later of groups.slice(1)) {
        moveGroupChildren(later, first);
        const index = fragment.toArray().indexOf(later);
        if (index >= 0) {
          fragment.delete(index, 1);
          context.fixes += 1;
        }
      }
      dedupeSiblingBlocks(first.toArray(), context);
      groups = [first];
    }
  }
  if (groups.length === 0) {
    const group = new Y.XmlElement("blockGroup");
    group.insert(0, [createEmptyParagraphBlock("empty-page")]);
    fragment.insert(fragment.length, [group]);
    context.fixes += 1;
    return;
  }
  const group = groups[0];
  if (group && group.length === 0) {
    group.insert(0, [createEmptyParagraphBlock("empty-page")]);
    context.fixes += 1;
  }
}

/** Repairs on every transaction before observers (including y-prosemirror) run. */
export function installMergeRepair(doc: Y.Doc): () => void {
  let repairing = false;
  repairStructure(doc, MERGE_REPAIR_ORIGIN);
  const listener = (transaction: Y.Transaction): void => {
    if (repairing || transaction.origin === MERGE_REPAIR_ORIGIN) {
      return;
    }
    repairing = true;
    try {
      repairScoped(doc, transaction);
    } finally {
      repairing = false;
    }
  };
  doc.on("beforeObserverCalls", listener);
  return () => {
    doc.off("beforeObserverCalls", listener);
  };
}
