/**
 * Sidebar Favorites and Recent page lists. Both derive their page metadata
 * from the existing sidebar tree controller's pages/status (no extra tree
 * fetch or EventSource); favorites load from the favorites API only while
 * enabled and refresh on local change events.
 */
import { useEffect, useMemo, useState } from "react";
import { NavLink } from "react-router";
import { listFavorites, type PageSummary, type PageTreeNode } from "../api/pages.js";
import { FAVORITES_CHANGED_EVENT, favoriteIconEmoji, favoriteLabel } from "../pages/favorites.js";
import {
  RECENT_PAGES_CHANGED_EVENT,
  RECENT_PAGES_STORAGE_KEY,
  readRecentPageIds,
} from "../pages/recentPages.js";
import styles from "./SidebarCollections.module.css";

const RECENT_DISPLAY_LIMIT = 5;

interface SidebarCollectionsProps {
  readonly enabled: boolean;
  readonly treePages: readonly PageTreeNode[];
  readonly treeStatus: "loading" | "ready" | "error";
}

interface CollectionEntry {
  readonly id: string;
  readonly label: string;
  readonly icon: string | null;
}

/** Flattens a nested tree defensively, ignoring malformed nodes and cycles. */
function flattenTree(pages: readonly PageTreeNode[]): Map<string, PageTreeNode> {
  const nodes = new Map<string, PageTreeNode>();
  if (!Array.isArray(pages)) return nodes;
  const visited = new Set<object>();
  const stack: unknown[] = [...pages];
  while (stack.length > 0) {
    const raw = stack.pop();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    if (visited.has(raw)) continue;
    visited.add(raw);
    const node = raw as Partial<PageTreeNode>;
    if (typeof node.id !== "string" || node.id.length === 0) continue;
    if (!nodes.has(node.id)) nodes.set(node.id, node as PageTreeNode);
    if (Array.isArray(node.children)) {
      for (const child of node.children) stack.push(child);
    }
  }
  return nodes;
}

function toEntry(node: PageTreeNode): CollectionEntry {
  return {
    id: node.id,
    label: favoriteLabel(node),
    icon: favoriteIconEmoji(node.icon),
  };
}

export function SidebarCollections({ enabled, treePages, treeStatus }: SidebarCollectionsProps) {
  const [favorites, setFavorites] = useState<PageSummary[]>([]);
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentPageIds());

  useEffect(() => {
    if (!enabled) {
      setFavorites([]);
      return;
    }
    let disposed = false;
    let sequence = 0;
    let controller: AbortController | null = null;

    const load = (): void => {
      sequence += 1;
      const currentSequence = sequence;
      controller?.abort();
      const next = new AbortController();
      controller = next;
      listFavorites(next.signal)
        .then((pages) => {
          if (disposed || next.signal.aborted || sequence !== currentSequence) return;
          setFavorites(pages);
        })
        .catch(() => {
          if (disposed || next.signal.aborted || sequence !== currentSequence) return;
          // Keep the previous list; favorites failures never block the sidebar.
        });
    };

    load();
    const onChange = (): void => {
      load();
    };
    window.addEventListener(FAVORITES_CHANGED_EVENT, onChange);
    return () => {
      disposed = true;
      sequence += 1;
      controller?.abort();
      window.removeEventListener(FAVORITES_CHANGED_EVENT, onChange);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setRecentIds([]);
      return;
    }
    setRecentIds(readRecentPageIds());
    const sync = (): void => {
      setRecentIds(readRecentPageIds());
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key === RECENT_PAGES_STORAGE_KEY || event.key === null) sync();
    };
    window.addEventListener(RECENT_PAGES_CHANGED_EVENT, sync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(RECENT_PAGES_CHANGED_EVENT, sync);
      window.removeEventListener("storage", onStorage);
    };
  }, [enabled]);

  const tree = useMemo(() => flattenTree(treePages), [treePages]);

  const favoriteEntries = useMemo((): CollectionEntry[] => {
    const entries: CollectionEntry[] = [];
    const seen = new Set<string>();
    for (const page of favorites) {
      if (seen.has(page.id)) continue;
      if (treeStatus === "ready") {
        const node = tree.get(page.id);
        if (node === undefined) continue;
        seen.add(page.id);
        entries.push(toEntry(node));
      } else {
        seen.add(page.id);
        entries.push({
          id: page.id,
          label: favoriteLabel(page),
          icon: favoriteIconEmoji(page.icon),
        });
      }
    }
    return entries;
  }, [favorites, tree, treeStatus]);

  const recentEntries = useMemo((): CollectionEntry[] => {
    const entries: CollectionEntry[] = [];
    const seen = new Set<string>();
    for (const id of recentIds) {
      if (entries.length >= RECENT_DISPLAY_LIMIT) break;
      if (seen.has(id)) continue;
      const node = tree.get(id);
      if (node === undefined || node.inTrash) continue;
      seen.add(id);
      entries.push(toEntry(node));
    }
    return entries;
  }, [recentIds, tree]);

  if (!enabled) return null;

  return (
    <>
      {favoriteEntries.length > 0 && (
        <section className={styles.section} aria-label="Favorites">
          <h2 className={styles.heading}>Favorites</h2>
          <ul className={styles.list}>
            {favoriteEntries.map((entry) => (
              <li key={entry.id}>
                <NavLink
                  to={`/p/${encodeURIComponent(entry.id)}`}
                  className={({ isActive }) =>
                    isActive ? `${styles.link} ${styles.activeLink}` : styles.link
                  }
                >
                  {entry.icon !== null && (
                    <span className={styles.icon} aria-hidden="true">
                      {entry.icon}
                    </span>
                  )}
                  <span className={styles.label}>{entry.label}</span>
                </NavLink>
              </li>
            ))}
          </ul>
        </section>
      )}
      {recentEntries.length > 0 && (
        <section className={styles.section} aria-label="Recent">
          <h2 className={styles.heading}>Recent</h2>
          <ul className={styles.list}>
            {recentEntries.map((entry) => (
              <li key={entry.id}>
                <NavLink
                  to={`/p/${encodeURIComponent(entry.id)}`}
                  className={({ isActive }) =>
                    isActive ? `${styles.link} ${styles.activeLink}` : styles.link
                  }
                >
                  {entry.icon !== null && (
                    <span className={styles.icon} aria-hidden="true">
                      {entry.icon}
                    </span>
                  )}
                  <span className={styles.label}>{entry.label}</span>
                </NavLink>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
