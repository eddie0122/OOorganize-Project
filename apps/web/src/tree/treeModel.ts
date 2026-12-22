/**
 * Pure helpers for the sidebar page tree: deterministic sibling ordering,
 * lookup/guard checks, drop-mode calculation and immutable tree updates.
 */
import type { MovePageTarget, PageSummary, PageTreeNode } from "../api/pages.js";

export type DropMode = "before" | "inside" | "after" | "root";

export type DropTarget =
  | { readonly targetId: string; readonly mode: "before" | "inside" | "after" }
  | { readonly mode: "root" };

export type DropFailureReason = "self" | "descendant" | "noop" | "unknown";

export type DropResolution =
  | { readonly ok: true; readonly target: MovePageTarget }
  | { readonly ok: false; readonly reason: DropFailureReason };

export interface PageNodeLocation {
  readonly node: PageTreeNode;
  readonly parentType: "workspace" | "page";
  readonly parentId: string | null;
  readonly siblings: readonly PageTreeNode[];
}

interface PositionedNode {
  readonly id: string;
  readonly position: string;
}

/** Deterministic sibling order: code-unit `position`, then `id`. */
export function compareSiblings(a: PositionedNode, b: PositionedNode): number {
  if (a.position < b.position) return -1;
  if (a.position > b.position) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/** Returns a new array sorted by {@link compareSiblings}; the input is untouched. */
export function sortSiblings<T extends PositionedNode>(nodes: readonly T[]): T[] {
  return [...nodes].sort(compareSiblings);
}

function findInNodes(
  nodes: readonly PageTreeNode[],
  id: string,
  parentType: "workspace" | "page",
  parentId: string | null,
  siblings: readonly PageTreeNode[],
): PageNodeLocation | null {
  for (const node of nodes) {
    if (node.id === id) {
      return { node, parentType, parentId, siblings };
    }
    const child = findInNodes(node.children, id, "page", node.id, node.children);
    if (child !== null) return child;
  }
  return null;
}

/** Finds a node together with its parent context and sibling list. */
export function findPageNode(pages: readonly PageTreeNode[], id: string): PageNodeLocation | null {
  return findInNodes(pages, id, "workspace", null, pages);
}

/** True when `candidateId` is strictly inside the subtree of `ancestorId`. */
export function isDescendant(
  pages: readonly PageTreeNode[],
  ancestorId: string,
  candidateId: string,
): boolean {
  if (ancestorId === candidateId) return false;
  const location = findPageNode(pages, ancestorId);
  if (location === null) return false;
  const stack: PageTreeNode[] = [...location.node.children];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    if (current.id === candidateId) return true;
    for (const child of current.children) stack.push(child);
  }
  return false;
}

/** Maps a pointer position within a row to a drop mode; zero-height rects fall back to inside. */
export function computeDropMode(
  clientY: number,
  rect: { readonly top: number; readonly height: number },
): "before" | "inside" | "after" {
  if (
    !Number.isFinite(clientY) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.height) ||
    rect.height <= 0
  ) {
    return "inside";
  }
  const ratio = (clientY - rect.top) / rect.height;
  if (ratio < 0.25) return "before";
  if (ratio > 0.75) return "after";
  return "inside";
}

/**
 * Resolves a drag-and-drop target into a safe move request, blocking cycles
 * and self moves before any API call is made.
 */
export function resolveDropRequest(
  pages: readonly PageTreeNode[],
  draggedId: string,
  target: DropTarget,
): DropResolution {
  const dragged = findPageNode(pages, draggedId);
  if (dragged === null) return { ok: false, reason: "unknown" };

  if (target.mode === "root") {
    if (dragged.parentType === "workspace") return { ok: false, reason: "noop" };
    return { ok: true, target: { parentType: "workspace", parentId: null } };
  }

  if (target.targetId === draggedId) {
    return { ok: false, reason: target.mode === "inside" ? "self" : "noop" };
  }

  const targetNode = findPageNode(pages, target.targetId);
  if (targetNode === null) return { ok: false, reason: "unknown" };

  if (isDescendant(pages, draggedId, target.targetId)) {
    return { ok: false, reason: "descendant" };
  }

  if (target.mode === "inside") {
    return { ok: true, target: { parentType: "page", parentId: target.targetId } };
  }

  if (target.mode === "before") {
    return {
      ok: true,
      target: {
        parentType: targetNode.parentType,
        parentId: targetNode.parentId,
        beforeId: target.targetId,
      },
    };
  }

  return {
    ok: true,
    target: {
      parentType: targetNode.parentType,
      parentId: targetNode.parentId,
      afterId: target.targetId,
    },
  };
}

interface RemovalResult {
  readonly nodes: PageTreeNode[];
  readonly removed: PageTreeNode | null;
  readonly changed: boolean;
}

function removeNode(nodes: readonly PageTreeNode[], id: string): RemovalResult {
  let removed: PageTreeNode | null = null;
  let changed = false;
  const next: PageTreeNode[] = [];
  for (const node of nodes) {
    if (node.id === id) {
      removed = node;
      changed = true;
      continue;
    }
    const child = removeNode(node.children, id);
    if (child.removed !== null) {
      removed = child.removed;
      changed = true;
      next.push({ ...node, children: child.nodes });
    } else {
      next.push(node);
    }
  }
  if (!changed) return { nodes: [...nodes], removed: null, changed: false };
  return { nodes: sortSiblings(next), removed, changed: true };
}

/**
 * Immutably removes a page node and its whole subtree, keeping siblings sorted.
 * An absent id returns a copy of the input; the input is never mutated.
 */
export function removePageSubtree(pages: readonly PageTreeNode[], pageId: string): PageTreeNode[] {
  return removeNode(pages, pageId).nodes;
}

interface InsertResult {
  readonly nodes: PageTreeNode[];
  readonly applied: boolean;
}

function insertChild(
  nodes: readonly PageTreeNode[],
  parentId: string,
  child: PageTreeNode,
): InsertResult {
  let applied = false;
  const next: PageTreeNode[] = [];
  for (const node of nodes) {
    if (node.id === parentId) {
      applied = true;
      next.push({ ...node, children: sortSiblings([...node.children, child]) });
      continue;
    }
    const nested = insertChild(node.children, parentId, child);
    if (nested.applied) {
      applied = true;
      next.push({ ...node, children: nested.nodes });
    } else {
      next.push(node);
    }
  }
  return { nodes: applied ? next : [...nodes], applied };
}

export interface ApplyPageSummaryResult {
  readonly pages: PageTreeNode[];
  readonly applied: boolean;
}

/**
 * Immutably applies a page summary from a create/move/update response or SSE
 * event: removes the previous node (preserving its children), drops trashed
 * pages, and reinserts the node at its new parent with sorted siblings.
 */
export function applyPageSummary(
  pages: readonly PageTreeNode[],
  page: PageSummary,
): ApplyPageSummaryResult {
  const removal = removeNode(pages, page.id);
  const previousChildren = removal.removed?.children ?? [];

  if (page.inTrash) {
    return { pages: removal.changed ? removal.nodes : [...pages], applied: true };
  }

  const nextNode: PageTreeNode = { ...page, children: previousChildren };

  if (page.parentType === "workspace") {
    return { pages: sortSiblings([...removal.nodes, nextNode]), applied: true };
  }

  if (page.parentType === "page") {
    if (page.parentId === null) return { pages: [...pages], applied: false };
    const inserted = insertChild(removal.nodes, page.parentId, nextNode);
    if (!inserted.applied) return { pages: [...pages], applied: false };
    return { pages: sortSiblings(inserted.nodes), applied: true };
  }

  return { pages: [...pages], applied: false };
}
