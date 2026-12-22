/**
 * Pure Move-to destination helpers. The active page tree is flattened into
 * selectable destinations: the workspace root plus every active page except
 * the current page and all of its descendants.
 */
import { type PageTreeNode, pageTitleText } from "../api/pages.js";

export interface MoveDestinationBase {
  readonly key: string;
  readonly title: string;
  readonly depth: number;
}

export interface WorkspaceRootDestination extends MoveDestinationBase {
  readonly key: "workspace-root";
  readonly parentType: "workspace";
  readonly parentId: null;
}

export interface PageMoveDestination extends MoveDestinationBase {
  readonly parentType: "page";
  readonly parentId: string;
}

export type MoveDestination = WorkspaceRootDestination | PageMoveDestination;

export const WORKSPACE_ROOT_KEY = "workspace-root" as const;

function pageDestinationKey(pageId: string): string {
  return `page:${pageId}`;
}

/**
 * Builds the destination list in tree order. The current page is skipped
 * without descending, which excludes all of its descendants as well.
 */
export function buildMoveDestinations(
  pages: readonly PageTreeNode[],
  currentPageId: string,
): MoveDestination[] {
  const destinations: MoveDestination[] = [
    {
      key: WORKSPACE_ROOT_KEY,
      parentType: "workspace",
      parentId: null,
      title: "Workspace root",
      depth: 0,
    },
  ];
  if (!Array.isArray(pages)) return destinations;

  const visited = new Set<object>();
  const seenIds = new Set<string>();
  const walk = (nodes: readonly PageTreeNode[], depth: number): void => {
    for (const raw of nodes) {
      if (typeof raw !== "object" || raw === null || visited.has(raw)) continue;
      visited.add(raw);
      if (typeof raw.id !== "string" || raw.id.length === 0) continue;
      if (raw.id === currentPageId || seenIds.has(raw.id)) continue;
      if (raw.inTrash === true) continue;
      seenIds.add(raw.id);
      const title = pageTitleText(raw.title);
      destinations.push({
        key: pageDestinationKey(raw.id),
        parentType: "page",
        parentId: raw.id,
        title: title.length > 0 ? title : "Untitled",
        depth,
      });
      if (Array.isArray(raw.children)) {
        walk(raw.children, depth + 1);
      }
    }
  };
  walk(pages, 0);
  return destinations;
}
