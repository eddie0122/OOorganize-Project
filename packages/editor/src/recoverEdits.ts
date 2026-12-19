import * as Y from "yjs";
import { getHeadlessEditor } from "./editor.js";
import { newUuid } from "./ids.js";
import { DOCUMENT_FRAGMENT } from "./yjs.js";

/** Origin for recovery transactions. Undo managers do not track it. */
export const RECOVERY_ORIGIN = Symbol("oo-recovery");

export interface RecoveryResult {
  recoveredBlocks: number;
  recoveredText: number;
  recoveredProps: number;
}

type Attributes = Record<string, unknown>;
type Parent = Y.XmlElement | Y.XmlFragment;

/** The fields of a Yjs type that stay readable after it was deleted. */
interface RawType {
  _item: Y.Item | null;
  _start: Y.Item | null;
  _map: Map<string, Y.Item>;
}

/** Sorted clock ranges per client. Items cannot be kept instead: Yjs merges neighbours. */
interface Ranges {
  clients: Map<number, { clock: number; len: number }[]>;
}

/** One character, or one inline element such as a line break. */
interface Unit {
  key: string;
  length: number;
  attributes: Attributes;
  item: Y.Item;
  clock: number;
  element: Y.XmlElement | null;
  /** Where it sits: its text node and the offset inside it (living text only). */
  text: Y.XmlText | null;
  offset: number;
}

interface Recovery {
  doc: Y.Doc;
  /** Deleted by this update, although its author never saw it. */
  lost: Ranges;
  /** Deleted by the author of the update. */
  knownDeleted: Ranges;
  /** Clocks the server had before the update. */
  before: Map<number, number>;
  /** Living blocks, columns and column lists by id. First one in document order. */
  living: Map<string, Y.XmlElement>;
  /** Lost blocks that are copied back. Everything else lost is merged into living blocks. */
  restored: Set<Y.Item>;
  /** Lost blocks without a living copy, by id. */
  pending: Map<string, Y.Item>;
  circle: Set<string>;
  /** Two living copies of one block are merged, instead of edits that were lost. */
  copies: boolean;
  result: RecoveryResult;
}

const MAX_DIFF_CELLS = 4_000_000;
const ID_NODES = new Set(["blockContainer", "columnList", "column"]);

const raw = (type: unknown): RawType => type as RawType;
const typeOf = (item: Y.Item): unknown =>
  item.content instanceof Y.ContentType ? item.content.type : null;
const elementOf = (item: Y.Item): Y.XmlElement | null => {
  const type = typeOf(item);
  return type instanceof Y.XmlElement ? type : null;
};
const parentElement = (type: unknown): Y.XmlElement | null => {
  const parent = raw(type)._item?.parent;
  return parent instanceof Y.XmlElement ? parent : null;
};

let textNames: Set<string> | undefined;
let contentNames: Set<string> | undefined;
function loadNames(): { text: Set<string>; content: Set<string> } {
  if (!textNames || !contentNames) {
    textNames = new Set();
    contentNames = new Set();
    const nodes = getHeadlessEditor().pmSchema.nodes;
    for (const [name, node] of Object.entries(nodes)) {
      if ((node.spec.group ?? "").split(" ").includes("blockContent")) {
        contentNames.add(name);
        if (node.inlineContent) textNames.add(name);
      }
    }
  }
  return { text: textNames, content: contentNames };
}

function inRanges(set: Ranges, client: number, clock: number): boolean {
  const ranges = set.clients.get(client) ?? [];
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle];
    if (!range) return false;
    if (clock < range.clock) high = middle - 1;
    else if (clock >= range.clock + range.len) low = middle + 1;
    else return true;
  }
  return false;
}

function addRange(set: Ranges, client: number, clock: number, len: number): void {
  const ranges = set.clients.get(client) ?? [];
  ranges.push({ clock, len });
  set.clients.set(client, ranges);
}

/** Every stored item that overlaps the ranges. */
function itemsIn(set: Ranges, doc: Y.Doc): Y.Item[] {
  const items: Y.Item[] = [];
  for (const [client, ranges] of set.clients) {
    const structs = doc.store.clients.get(client) ?? [];
    for (const range of ranges) {
      for (let at = Y.findIndexSS(structs, range.clock); at < structs.length; at += 1) {
        const struct = structs[at];
        if (!struct || struct.id.clock >= range.clock + range.len) break;
        if (struct instanceof Y.Item && items[items.length - 1] !== struct) items.push(struct);
      }
    }
  }
  return items;
}

function mapValue(item: Y.Item | null | undefined): unknown {
  const values = item?.content.getContent() ?? [];
  return values[values.length - 1];
}
const attributeOf = (element: Y.XmlElement, key: string): unknown =>
  mapValue(raw(element)._map.get(key));
const idOf = (element: Y.XmlElement): string | null => {
  const id = attributeOf(element, "id");
  return typeof id === "string" ? id : null;
};
const setAttribute = (element: Y.XmlElement, key: string, value: unknown): void => {
  (element as unknown as { setAttribute(k: string, v: unknown): void }).setAttribute(key, value);
};
const same = (a: unknown, b: unknown): boolean =>
  a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Reads the text of a content element, living or deleted, as a list of units. */
function readUnits(
  content: Y.XmlElement,
  includes: (item: Y.Item, clock: number) => boolean,
): Unit[] {
  const units: Unit[] = [];
  for (let child = raw(content)._start; child; child = child.right) {
    const type = typeOf(child);
    if (type instanceof Y.XmlElement) {
      if (includes(child, child.id.clock)) {
        const key = `<${type.nodeName}>`;
        units.push({
          key,
          length: 0,
          attributes: {},
          item: child,
          clock: child.id.clock,
          element: type,
          text: null,
          offset: 0,
        });
      }
      continue;
    }
    if (!(type instanceof Y.XmlText)) continue;
    const format = new Map<string, unknown>();
    let offset = 0;
    for (let item = raw(type)._start; item; item = item.right) {
      if (item.content instanceof Y.ContentFormat) {
        if (!includes(item, item.id.clock)) continue;
        if (item.content.value === null) format.delete(item.content.key);
        else format.set(item.content.key, item.content.value);
      } else if (item.content instanceof Y.ContentString) {
        const attributes = Object.fromEntries(format);
        let clock = item.id.clock;
        // By code point, so that an emoji is never cut in half.
        for (const key of item.content.str) {
          if (includes(item, clock)) {
            units.push({
              key,
              length: key.length,
              attributes,
              item,
              clock,
              element: null,
              text: type,
              offset,
            });
            offset += key.length;
          }
          clock += key.length;
        }
      }
    }
  }
  return units;
}

/** For each unit of `from`, the index of the same unit in `to`, or -1 (longest common subsequence). */
function matchUnits(from: Unit[], to: Unit[]): Int32Array {
  const match = new Int32Array(from.length).fill(-1);
  let start = 0;
  while (start < from.length && start < to.length && from[start]?.key === to[start]?.key) {
    match[start] = start;
    start += 1;
  }
  let fromEnd = from.length;
  let toEnd = to.length;
  while (fromEnd > start && toEnd > start && from[fromEnd - 1]?.key === to[toEnd - 1]?.key) {
    fromEnd -= 1;
    toEnd -= 1;
    match[fromEnd] = toEnd;
  }
  const rows = fromEnd - start;
  const columns = toEnd - start;
  if (rows === 0 || columns === 0 || rows * columns > MAX_DIFF_CELLS) return match;
  const width = columns + 1;
  const table = new Uint16Array((rows + 1) * width);
  const cell = (r: number, c: number): number => table[r * width + c] ?? 0;
  for (let r = rows - 1; r >= 0; r -= 1) {
    for (let c = columns - 1; c >= 0; c -= 1) {
      table[r * width + c] =
        from[start + r]?.key === to[start + c]?.key
          ? cell(r + 1, c + 1) + 1
          : Math.max(cell(r + 1, c), cell(r, c + 1));
    }
  }
  for (let r = 0, c = 0; r < rows && c < columns; ) {
    if (from[start + r]?.key === to[start + c]?.key) {
      match[start + r] = start + c;
      r += 1;
      c += 1;
    } else if (cell(r + 1, c) >= cell(r, c + 1)) r += 1;
    else c += 1;
  }
  return match;
}

function buildText(units: Unit[]): Y.XmlText {
  const text = new Y.XmlText();
  text.applyDelta(
    units.map((unit) => ({ insert: unit.key, attributes: unit.attributes })),
    { sanitize: false },
  );
  return text;
}

/** Text nodes and inline elements for a list of units. */
function buildInline(units: Unit[]): (Y.XmlElement | Y.XmlText)[] {
  const nodes: (Y.XmlElement | Y.XmlText)[] = [];
  let run: Unit[] = [];
  const flush = (): void => {
    if (run.length > 0) nodes.push(buildText(run));
    run = [];
  };
  for (const unit of units) {
    if (unit.element) {
      flush();
      nodes.push(copyElement(unit.element));
    } else run.push(unit);
  }
  flush();
  return nodes;
}

function copyElement(element: Y.XmlElement): Y.XmlElement {
  const copy = new Y.XmlElement(element.nodeName);
  for (const [key, item] of raw(element)._map) {
    const value = mapValue(item);
    if (value !== undefined) setAttribute(copy, key, value);
  }
  return copy;
}

/** Copies a deleted element with everything in it that its author still had. */
function copyLost(element: Y.XmlElement, recovery: Recovery): Y.XmlElement {
  const copy = copyElement(element);
  const own = raw(element)._item;
  if (own && ID_NODES.has(element.nodeName)) recovery.restored.add(own);
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  if (loadNames().text.has(element.nodeName) || raw(element)._start === null) {
    children.push(...buildInline(readUnits(element, isLost(recovery))));
  } else {
    for (let item = raw(element)._start; item; item = item.right) {
      if (!isLost(recovery)(item, item.id.clock)) continue;
      const type = typeOf(item);
      if (type instanceof Y.XmlElement) {
        const id = ID_NODES.has(type.nodeName) ? idOf(type) : null;
        if (!id || !recovery.living.has(id)) children.push(copyLost(type, recovery));
      } else if (type instanceof Y.XmlText) {
        const holder = readUnits(element, isLost(recovery)).filter((u) => u.text === type);
        children.push(buildText(holder));
      }
    }
  }
  if (children.length > 0) copy.insert(0, children);
  return copy;
}

const isLost =
  (recovery: Recovery) =>
  (item: Y.Item, clock: number): boolean =>
    inRanges(recovery.lost, item.id.client, clock);

function insertText(text: Y.XmlText, offset: number, units: Unit[]): number {
  let at = offset;
  for (const unit of units) {
    text.insert(at, unit.key, { ...unit.attributes });
    at += unit.length;
  }
  return at;
}

/**
 * Inserts units into living content. `position` is an index into `living`.
 * Never leaves two text nodes side by side, so that the stored text stays simple.
 */
function insertUnits(content: Y.XmlElement, living: Unit[], position: number, units: Unit[]): void {
  const left = living[position - 1];
  const right = living[position];
  const text = left?.text ?? right?.text ?? null;
  if (!text) {
    const children = content.toArray();
    const empty = children.find((child) => child instanceof Y.XmlText);
    if (living.length === 0 && empty) content.delete(children.indexOf(empty), 1);
    const at = left ? children.findIndex((child) => raw(child)._item === left.item) + 1 : 0;
    content.insert(at, buildInline(units));
    return;
  }
  const start = left?.text ? left.offset + left.length : 0;
  const firstElement = units.findIndex((unit) => unit.element !== null);
  const leading = firstElement < 0 ? units : units.slice(0, firstElement);
  const offset = insertText(text, start, leading);
  if (firstElement < 0) return;

  const nodes = buildInline(units.slice(firstElement));
  let skip = offset;
  const tail = (text.toDelta() as { insert: string; attributes?: Attributes }[]).flatMap((op) => {
    const cut = Math.min(skip, op.insert.length);
    skip -= cut;
    return cut < op.insert.length ? [{ ...op, insert: op.insert.slice(cut) }] : [];
  });
  if (tail.length > 0) {
    text.delete(offset, text.length - offset);
    const trailing = units.slice(units.findLastIndex((unit) => unit.element !== null) + 1);
    if (trailing.length > 0) nodes.pop();
    const after = new Y.XmlText();
    after.applyDelta(
      [...trailing.map((u) => ({ insert: u.key, attributes: u.attributes })), ...tail],
      { sanitize: false },
    );
    nodes.push(after);
  }
  const index = content.toArray().indexOf(text);
  content.insert(index + 1, nodes);
  if (offset === 0) content.delete(index, 1);
}

/** Three-way merge: what `source` added to `base` goes into the living text. */
function mergeText(
  base: Unit[],
  source: Unit[],
  sourceMatch: (index: number) => number,
  livingContent: Y.XmlElement,
  recovery: Recovery,
): void {
  const living = readUnits(livingContent, (item) => !item.deleted);
  const toLiving = matchUnits(base, living);
  const inserts = new Map<number, Unit[]>();
  let basePosition = 0;
  for (const [index, unit] of source.entries()) {
    const baseIndex = sourceMatch(index);
    if (baseIndex < 0) {
      let position = 0;
      let found = false;
      for (let at = basePosition - 1; at >= 0 && !found; at -= 1) {
        const match = toLiving[at] ?? -1;
        if (match >= 0) {
          position = match + 1;
          found = true;
        }
      }
      for (let at = basePosition; at < base.length && !found; at += 1) {
        const match = toLiving[at] ?? -1;
        if (match >= 0) {
          position = match;
          found = true;
        }
      }
      if (!found) position = living.length;
      inserts.set(position, [...(inserts.get(position) ?? []), unit]);
      continue;
    }
    basePosition = baseIndex + 1;
    const target = living[toLiving[baseIndex] ?? -1];
    const baseUnit = base[baseIndex];
    if (!target?.text || !baseUnit) continue;
    const changes: Attributes = {};
    for (const key of new Set([
      ...Object.keys(baseUnit.attributes),
      ...Object.keys(unit.attributes),
    ])) {
      const value = unit.attributes[key];
      if (
        !same(value, baseUnit.attributes[key]) &&
        same(target.attributes[key], baseUnit.attributes[key])
      ) {
        changes[key] = value ?? null;
      }
    }
    if (Object.keys(changes).length > 0) {
      target.text.format(target.offset, target.length, changes);
      recovery.result.recoveredProps += 1;
    }
  }
  for (const position of [...inserts.keys()].sort((a, b) => b - a)) {
    insertUnits(livingContent, living, position, inserts.get(position) ?? []);
    recovery.result.recoveredText += 1;
  }
}

const contentOf = (block: Y.XmlElement): Y.XmlElement | null =>
  block
    .toArray()
    .find(
      (c): c is Y.XmlElement => c instanceof Y.XmlElement && loadNames().content.has(c.nodeName),
    ) ?? null;

/** Older versions of a block's content that are still stored as deleted items. */
function olderVersions(source: Y.XmlElement, id: string, doc: Y.Doc): Y.XmlElement[] {
  const container = parentElement(source);
  const near: Y.XmlElement[] = [];
  const far: Y.XmlElement[] = [];
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) {
      if (!(struct instanceof Y.Item) || !struct.deleted) continue;
      const element = elementOf(struct);
      if (!element || element === source || !loadNames().text.has(element.nodeName)) continue;
      const owner = parentElement(element);
      if (owner === container) near.push(element);
      else if (owner && idOf(owner) === id) far.push(element);
    }
  }
  return [...near, ...far];
}

/** The closest common ancestor of a replaced content element and the living one. */
function findBase(
  source: Y.XmlElement,
  sourceUnits: Unit[],
  id: string,
  recovery: Recovery,
): { units: Unit[]; element: Y.XmlElement; match: Int32Array } | null {
  const item = raw(source)._item;
  if (!item) return null;
  // Text that only one side ever saw must not count as common.
  const isNew = item.id.clock >= (recovery.before.get(item.id.client) ?? 0);
  const onServer = (i: Y.Item, clock: number): boolean =>
    clock < (recovery.before.get(i.id.client) ?? 0);
  const byAuthor = (i: Y.Item, clock: number): boolean =>
    inRanges(recovery.knownDeleted, i.id.client, clock);
  const common = recovery.copies
    ? (i: Y.Item, clock: number) => onServer(i, clock) && byAuthor(i, clock)
    : isNew
      ? onServer
      : byAuthor;
  let best: { units: Unit[]; element: Y.XmlElement; match: Int32Array } | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const element of olderVersions(source, id, recovery.doc)) {
    const own = raw(element)._item;
    if (!own || !common(own, own.id.clock)) continue;
    // If the author of a new version replaced this one, only what they saw is common.
    const seen = isNew && inRanges(recovery.knownDeleted, own.id.client, own.id.clock);
    const units = readUnits(
      element,
      (i, clock) =>
        common(i, clock) && (!seen || inRanges(recovery.knownDeleted, i.id.client, clock)),
    );
    const match = matchUnits(sourceUnits, units);
    const added = match.reduce((sum, value) => sum + (value < 0 ? 1 : 0), 0);
    const distance = added * 2 + units.length - sourceUnits.length;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = { units, element, match };
    }
    if (distance === 0) break;
  }
  return best;
}

/** True if the block stood somewhere else before it was put into `owner`. */
const movedInto = (owner: Y.XmlElement, id: string, doc: Y.Doc): boolean =>
  stoodElsewhere(idOf(owner), id, doc);

function stoodElsewhere(ownerId: string | null, id: string, doc: Y.Doc): boolean {
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) {
      if (!(struct instanceof Y.Item) || !struct.deleted) continue;
      const element = elementOf(struct);
      if (element?.nodeName !== "blockContainer" || idOf(element) !== id) continue;
      const other = ownerOf(element);
      if ((other ? idOf(other) : null) !== ownerId) return true;
    }
  }
  return false;
}

function mergeProps(
  source: Y.XmlElement,
  baseValue: (key: string) => unknown,
  living: Y.XmlElement,
  recovery: Recovery,
): void {
  for (const [key, item] of raw(source)._map) {
    if (key === "id" || !raw(living)._map.has(key)) continue;
    const value = mapValue(item);
    const old = baseValue(key);
    if (same(value, old) || !same(attributeOf(living, key), old)) continue;
    setAttribute(living, key, value);
    recovery.result.recoveredProps += 1;
  }
}

function insertParagraphAfter(block: Y.XmlElement, units: Unit[], recovery: Recovery): void {
  const parent = block.parent;
  if (!(parent instanceof Y.XmlFragment) || units.length === 0) return;
  const paragraph = new Y.XmlElement("paragraph");
  for (const [key, value] of [
    ["backgroundColor", "default"],
    ["textColor", "default"],
    ["textAlignment", "left"],
  ] as const) {
    paragraph.setAttribute(key, value);
  }
  paragraph.insert(0, buildInline(units));
  const container = new Y.XmlElement("blockContainer");
  container.setAttribute("id", newUuid());
  container.insert(0, [paragraph]);
  parent.insert(parent.toArray().indexOf(block) + 1, [container]);
  recovery.result.recoveredText += 1;
}

/** All lost text below an element that has no text of its own, such as a table. */
function readNestedLost(element: Y.XmlElement, recovery: Recovery): Unit[] {
  const units = readUnits(element, isLost(recovery)).filter((unit) => unit.element === null);
  for (let item = raw(element)._start; item; item = item.right) {
    const child = elementOf(item);
    if (child) units.push(...readNestedLost(child, recovery));
  }
  return units;
}

function recoverContent(content: Y.XmlElement, block: Y.XmlElement, recovery: Recovery): void {
  const id = idOf(block);
  const item = raw(content)._item;
  const livingBlock = id ? recovery.living.get(id) : undefined;
  if (!id || !item || !livingBlock) return;
  const livingContent = contentOf(livingBlock);
  if (!livingContent || livingContent === content) return;
  const { text } = loadNames();
  const lost = isLost(recovery);
  const replaced = lost(item, item.id.clock);

  if (!text.has(content.nodeName)) {
    insertParagraphAfter(livingBlock, readNestedLost(content, recovery), recovery);
    if (!replaced) mergeLostProps(content, livingContent, recovery);
    return;
  }
  if (!replaced) {
    const source = readUnits(content, () => true);
    const base = readUnits(content, (i, clock) => !lost(i, clock));
    // Both list the same stored characters in the same order.
    let known = 0;
    const positions = source.map((unit) => (lost(unit.item, unit.clock) ? -1 : known++));
    if (text.has(livingContent.nodeName)) {
      mergeText(base, source, (i) => positions[i] ?? -1, livingContent, recovery);
    } else {
      insertParagraphAfter(livingBlock, readUnits(content, lost), recovery);
    }
    mergeLostProps(content, livingContent, recovery);
    return;
  }
  const source = readUnits(content, isLost(recovery));
  const base = findBase(content, source, id, recovery);
  const baseUnits = base?.units ?? readUnits(livingContent, (i) => !i.deleted);
  const match = base?.match ?? matchUnits(source, baseUnits);
  if (!text.has(livingContent.nodeName)) {
    const added = source.filter((_, index) => (match[index] ?? -1) < 0);
    insertParagraphAfter(livingBlock, added, recovery);
    return;
  }
  mergeText(baseUnits, source, (i) => match[i] ?? -1, livingContent, recovery);
  if (!base) return;
  if (base.element.nodeName === content.nodeName) {
    mergeProps(content, (key) => attributeOf(base.element, key), livingContent, recovery);
  } else if (base.element.nodeName === livingContent.nodeName) {
    // Only the lost side changed the block's type, so that change is kept.
    const changed = copyElement(content);
    const units = readUnits(livingContent, (i) => !i.deleted);
    if (units.length > 0) changed.insert(0, buildInline(units));
    const index = livingBlock.toArray().indexOf(livingContent);
    livingBlock.delete(index, 1);
    livingBlock.insert(index, [changed]);
    recovery.result.recoveredProps += 1;
  }
}

/** Attribute changes made in an element that was not itself new to the deleter. */
function mergeLostProps(source: Y.XmlElement, living: Y.XmlElement, recovery: Recovery): void {
  mergeProps(
    source,
    (key) => {
      let item = raw(source)._map.get(key) ?? null;
      while (item && isLost(recovery)(item, item.id.clock)) item = item.left;
      return mapValue(item);
    },
    living,
    recovery,
  );
}

/** Nearest block, column or column list that contains the type. */
function ownerOf(type: unknown): Y.XmlElement | null {
  let current = parentElement(type);
  while (current && !ID_NODES.has(current.nodeName)) current = parentElement(current);
  return current;
}

function topGroup(doc: Y.Doc): Y.XmlElement | null {
  const first = doc.getXmlFragment(DOCUMENT_FRAGMENT).toArray()[0];
  return first instanceof Y.XmlElement ? first : null;
}

function register(element: Parent, living: Map<string, Y.XmlElement>): void {
  for (const child of element.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    const id = ID_NODES.has(child.nodeName) ? idOf(child) : null;
    if (id && !living.has(id)) living.set(id, child);
    if (!loadNames().content.has(child.nodeName)) register(child, living);
  }
}

/** Puts a block back that was added inside something that had been moved or replaced. */
function restoreNode(node: Y.XmlElement, recovery: Recovery): void {
  const own = idOf(node);
  if (own) recovery.pending.delete(own);
  let anchor: Y.XmlElement = node;
  let owner = ownerOf(node);
  // Columns come and go with the layout. Only a deleted block takes its children along.
  // Two blocks moved into each other at the same time: climb out of the circle.
  while (owner) {
    const id = idOf(owner) ?? "";
    const waiting = recovery.pending.get(id);
    if (waiting) restoreNode(elementOf(waiting) as Y.XmlElement, recovery);
    if (recovery.living.has(id)) break;
    if (
      owner.nodeName === "blockContainer" &&
      !recovery.circle.has(id) &&
      !(own && movedInto(owner, own, recovery.doc))
    )
      return;
    anchor = owner;
    owner = ownerOf(owner);
  }
  let target: Y.XmlElement | null;
  if (owner) {
    const living = recovery.living.get(idOf(owner) ?? "");
    if (!living) return;
    target = living;
    if (living.nodeName === "blockContainer") {
      target =
        living
          .toArray()
          .find(
            (c): c is Y.XmlElement => c instanceof Y.XmlElement && c.nodeName === "blockGroup",
          ) ?? null;
      if (!target) {
        target = new Y.XmlElement("blockGroup");
        living.insert(living.length, [target]);
      }
    }
  } else target = topGroup(recovery.doc);
  if (!target) return;

  let copies = [copyLost(node, recovery)];
  if (node.nodeName === "column" && target.nodeName !== "columnList") {
    copies = [];
    for (let item = raw(node)._start; item; item = item.right) {
      const block = elementOf(item);
      if (block && isLost(recovery)(item, item.id.clock)) copies.push(copyLost(block, recovery));
    }
  }
  const children = target.toArray();
  let index = children.length;
  for (let left = raw(anchor)._item?.left ?? null; left; left = left.left) {
    const id = elementOf(left) ? idOf(elementOf(left) as Y.XmlElement) : null;
    const sibling = id ? recovery.living.get(id) : undefined;
    const at = sibling ? children.indexOf(sibling) : -1;
    if (at >= 0) {
      index = at + 1;
      break;
    }
  }
  if (copies.length === 0) return;
  target.insert(index, copies);
  recovery.result.recoveredBlocks += copies.length;
  register(target, recovery.living);
}

function recover(recovery: Recovery): void {
  const { doc, living } = recovery;
  const lost = itemsIn(recovery.lost, doc);
  const { content: contents } = loadNames();
  const depth = (type: unknown): number => {
    let count = 0;
    for (let at = parentElement(type); at; at = parentElement(at)) count += 1;
    return count;
  };
  const rank = (item: Y.Item): number => {
    let count = 0;
    for (let left = item.left; left; left = left.left) count += 1;
    return count;
  };
  // Outer blocks first, then siblings in document order.
  const nodes = lost
    .flatMap((item) => {
      const element = elementOf(item);
      return element && ID_NODES.has(element.nodeName)
        ? [{ item, element, depth: depth(element), rank: rank(item) }]
        : [];
    })
    .sort((a, b) => a.depth - b.depth || a.rank - b.rank);
  for (const { item, element } of nodes) {
    const id = idOf(element);
    if (!id || living.has(id)) continue;
    recovery.circle.add(id);
    if (!recovery.pending.has(id)) recovery.pending.set(id, item);
  }
  for (const { item, element } of nodes) {
    const id = idOf(element);
    if (!id || living.has(id) || recovery.restored.has(item)) continue;
    restoreNode(element, recovery);
  }

  const touched = new Set<Y.XmlElement>();
  for (const item of lost) {
    let element = elementOf(item) ?? (item.parent instanceof Y.AbstractType ? item.parent : null);
    if (!element) continue;
    while (element && !(element instanceof Y.XmlElement && contents.has(element.nodeName))) {
      if (element instanceof Y.XmlElement && ID_NODES.has(element.nodeName)) break;
      element = parentElement(element);
    }
    if (element instanceof Y.XmlElement && contents.has(element.nodeName)) {
      const owner = ownerOf(element);
      const ownerItem = owner ? raw(owner)._item : null;
      if (ownerItem && !recovery.restored.has(ownerItem)) touched.add(element);
    }
  }
  for (const content of touched) {
    const block = parentElement(content);
    if (block) recoverContent(content, block, recovery);
  }
}

const blocksById = (doc: Y.Doc): Map<string, Y.XmlElement[]> => {
  const found = new Map<string, Y.XmlElement[]>();
  const visit = (parent: Parent): void => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement) || loadNames().content.has(child.nodeName)) continue;
      const id = ID_NODES.has(child.nodeName) ? idOf(child) : null;
      if (id) found.set(id, [...(found.get(id) ?? []), child]);
      visit(child);
    }
  };
  visit(doc.getXmlFragment(DOCUMENT_FRAGMENT));
  return found;
};

const isInside = (inner: Y.XmlElement, outer: Y.XmlElement): boolean => {
  for (let at = parentElement(inner); at; at = parentElement(at)) if (at === outer) return true;
  return false;
};

/**
 * Two people who move the same block at the same time leave two copies with one
 * id. The copy from the latest update stays. The others are deleted and then
 * merged into it like any other lost edit.
 */
function mergeCopies(
  doc: Y.Doc,
  knownDeleted: Ranges,
  before: Map<number, number>,
  result: RecoveryResult,
): void {
  const merged = new Set<string>();
  for (;;) {
    const copies = [...blocksById(doc).values()].find((list) => list.length > 1);
    if (!copies) return;
    const id = idOf(copies[0] as Y.XmlElement) ?? "";
    const score = (copy: Y.XmlElement): number => {
      const owner = ownerOf(copy);
      const item = raw(copy)._item;
      const isNew = item !== null && item.id.clock >= (before.get(item.id.client) ?? 0);
      // A copy that only came along inside its moved parent gives way to one that was moved itself.
      return (stoodElsewhere(owner ? idOf(owner) : null, id, doc) ? 2 : 0) + (isNew ? 1 : 0);
    };
    const [keep] = copies
      .filter((copy) => !copies.some((other) => isInside(copy, other)))
      .sort((a, b) => score(b) - score(a));
    if (merged.has(id)) {
      // Merge repair filled an emptied column again, always with the same id.
      doc.transact(() => {
        for (const copy of copies) if (copy !== keep) setAttribute(copy, "id", newUuid());
      }, RECOVERY_ORIGIN);
      continue;
    }
    merged.add(id);
    const lost: Ranges = { clients: new Map() };
    doc.transact((transaction) => {
      for (const copy of copies) {
        const parent = copy.parent;
        if (copy === keep || raw(copy)._item?.deleted || !(parent instanceof Y.XmlFragment))
          continue;
        parent.delete(parent.toArray().indexOf(copy), 1);
      }
      for (const [client, ranges] of transaction.deleteSet.clients) {
        for (const { clock, len } of ranges) addRange(lost, client, clock, len);
      }
      for (const ranges of lost.clients.values()) ranges.sort((a, b) => a.clock - b.clock);
      const living = new Map<string, Y.XmlElement>();
      register(doc.getXmlFragment(DOCUMENT_FRAGMENT), living);
      recover({
        doc,
        lost,
        knownDeleted,
        before,
        living,
        restored: new Set(),
        pending: new Map(),
        circle: new Set(),
        copies: true,
        result,
      });
    }, RECOVERY_ORIGIN);
  }
}

/**
 * Applies a client update to a server document and puts back edits that Yjs
 * would drop, because they were made inside content that somebody else moved,
 * replaced or deleted at the same time.
 */
export function applyUpdateWithRecovery(
  doc: Y.Doc,
  update: Uint8Array,
  origin?: unknown,
): RecoveryResult {
  if (doc.gc) {
    throw new Error("applyUpdateWithRecovery needs a Y.Doc created with { gc: false }.");
  }
  const result: RecoveryResult = { recoveredBlocks: 0, recoveredText: 0, recoveredProps: 0 };
  const knownDeleted = Y.decodeUpdate(update).ds as unknown as Ranges;
  const lost: Ranges = { clients: new Map() };
  let before: Map<number, number> | null = null;
  const listener = (transaction: Y.Transaction): void => {
    const isUpdate = before === null;
    before ??= new Map(transaction.beforeState);
    if (isUpdate) {
      for (const [client, ranges] of transaction.deleteSet.clients) {
        for (const { clock, len } of ranges) {
          for (let at = clock; at < clock + len; at += 1) {
            if (inRanges(knownDeleted, client, at)) continue;
            const last = lost.clients.get(client)?.at(-1);
            if (last && last.clock + last.len === at) last.len += 1;
            else addRange(lost, client, at, 1);
          }
        }
      }
      return;
    }
    // Merge repair keeps one of two content elements. The other one is compared too.
    const { content } = loadNames();
    for (const item of itemsIn(transaction.deleteSet as unknown as Ranges, doc)) {
      const own = elementOf(item);
      const block = own && content.has(own.nodeName) ? parentElement(own) : null;
      if (!block || raw(block)._item?.deleted) continue;
      const add = (dropped: Y.Item): void => {
        for (let at = dropped.id.clock; at < dropped.id.clock + dropped.length; at += 1) {
          if (inRanges(transaction.deleteSet as unknown as Ranges, dropped.id.client, at)) {
            addRange(lost, dropped.id.client, at, 1);
          }
        }
        const type = typeOf(dropped);
        if (!type) return;
        for (const value of raw(type)._map.values()) add(value);
        for (let child = raw(type)._start; child; child = child.right) add(child);
      };
      add(item);
    }
    for (const ranges of lost.clients.values()) ranges.sort((a, b) => a.clock - b.clock);
  };
  doc.on("beforeObserverCalls", listener);
  try {
    Y.applyUpdate(doc, update, origin);
  } finally {
    doc.off("beforeObserverCalls", listener);
  }
  if (!before) return result;
  if (lost.clients.size > 0) recoverLost(doc, lost, knownDeleted, before, result);
  if (placesBlocks(doc, before)) mergeCopies(doc, knownDeleted, before, result);
  return result;
}

/** True if a block was inserted, or given an id, since `before`. */
function placesBlocks(doc: Y.Doc, before: Map<number, number>): boolean {
  for (const [client, structs] of doc.store.clients) {
    const from = before.get(client) ?? 0;
    if (Y.getState(doc.store, client) <= from) continue;
    for (let at = Y.findIndexSS(structs, from); at < structs.length; at += 1) {
      const item = structs[at];
      if (!(item instanceof Y.Item) || item.deleted) continue;
      if (item.parentSub === "id" || ID_NODES.has(elementOf(item)?.nodeName ?? "")) return true;
    }
  }
  return false;
}

function recoverLost(
  doc: Y.Doc,
  lost: Ranges,
  knownDeleted: Ranges,
  before: Map<number, number>,
  result: RecoveryResult,
): void {
  const living = new Map<string, Y.XmlElement>();
  register(doc.getXmlFragment(DOCUMENT_FRAGMENT), living);
  doc.transact(
    () =>
      recover({
        doc,
        lost,
        knownDeleted,
        before,
        living,
        restored: new Set(),
        pending: new Map(),
        circle: new Set(),
        copies: false,
        result,
      }),
    RECOVERY_ORIGIN,
  );
}
