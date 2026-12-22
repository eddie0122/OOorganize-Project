/**
 * Pure, defensive page breadcrumb builder. It never throws on malformed trees,
 * malformed titles or cyclic/duplicate ids and returns root -> current order.
 */
import { type PageTreeNode, pageTitleText } from "../api/pages.js";

export interface BreadcrumbItem {
  readonly id: string;
  readonly title: string;
}

/**
 * Maps the nested page tree and walks the target page's parent chain upward.
 * Returns `[]` when the page is absent or has no valid node.
 */
export function buildBreadcrumbs(pages: readonly PageTreeNode[], pageId: string): BreadcrumbItem[] {
  if (!Array.isArray(pages) || typeof pageId !== "string" || pageId.length === 0) return [];

  const nodes = new Map<string, PageTreeNode>();
  const parentOf = new Map<string, string | null>();
  const visited = new Set<object>();
  const stack: Array<{ node: unknown; parentId: string | null }> = [];
  for (const node of pages) {
    stack.push({ node, parentId: null });
  }

  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) break;
    const rawNode = entry.node;
    if (typeof rawNode !== "object" || rawNode === null || Array.isArray(rawNode)) continue;
    if (visited.has(rawNode)) continue;
    visited.add(rawNode);
    const node = rawNode as Partial<PageTreeNode>;
    if (typeof node.id !== "string" || node.id.length === 0) continue;
    if (!nodes.has(node.id)) {
      nodes.set(node.id, node as PageTreeNode);
      const fallbackParent =
        typeof node.parentId === "string" && node.parentId.length > 0 ? node.parentId : null;
      parentOf.set(node.id, entry.parentId ?? fallbackParent);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (typeof child === "object" && child !== null) {
          stack.push({ node: child, parentId: node.id });
        }
      }
    }
  }

  if (!nodes.has(pageId)) return [];

  const chain: PageTreeNode[] = [];
  const seen = new Set<string>();
  let currentId: string | null = pageId;
  while (currentId !== null && !seen.has(currentId)) {
    const node = nodes.get(currentId);
    if (node === undefined) break;
    seen.add(currentId);
    chain.push(node);
    const nextParent = parentOf.get(currentId);
    currentId = typeof nextParent === "string" && nextParent.length > 0 ? nextParent : null;
  }
  chain.reverse();
  return chain.map((node) => ({ id: node.id, title: pageTitleText(node.title) }));
}
