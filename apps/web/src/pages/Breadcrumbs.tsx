/**
 * Accessible page breadcrumbs derived from the active page tree. Fetch and
 * parse failures are silently omitted so they never block the page.
 */
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { fetchPageTree, type PageTreeNode } from "../api/pages.js";
import { buildBreadcrumbs } from "./breadcrumbModel.js";
import styles from "./PageNavigation.module.css";

export interface BreadcrumbsProps {
  readonly pageId: string;
  readonly onBreadcrumbTextChange?: (text: string) => void;
}

export function Breadcrumbs({ pageId, onBreadcrumbTextChange }: BreadcrumbsProps) {
  const [tree, setTree] = useState<PageTreeNode[]>([]);
  const [treePageId, setTreePageId] = useState(pageId);
  const sequenceRef = useRef(0);

  useEffect(() => {
    const sequence = ++sequenceRef.current;
    setTree([]);
    setTreePageId(pageId);
    if (pageId.length === 0) return;
    const controller = new AbortController();

    fetchPageTree(controller.signal)
      .then((next) => {
        if (controller.signal.aborted || sequenceRef.current !== sequence) return;
        setTree(next);
      })
      .catch(() => {
        if (controller.signal.aborted || sequenceRef.current !== sequence) return;
        setTree([]);
      });

    return () => {
      controller.abort();
    };
  }, [pageId]);

  const currentTree = treePageId === pageId ? tree : [];
  const items = buildBreadcrumbs(currentTree, pageId);
  const breadcrumbText = items
    .map((item) => (item.title.length > 0 ? item.title : "Untitled"))
    .join("\n");

  useEffect(() => {
    onBreadcrumbTextChange?.(breadcrumbText);
  }, [breadcrumbText, onBreadcrumbTextChange]);

  if (items.length <= 1) return null;

  const current = items[items.length - 1];
  const ancestors = items.slice(0, -1);
  if (current === undefined) return null;

  return (
    <nav className={styles.breadcrumbs} aria-label="Breadcrumbs">
      <ol className={styles.breadcrumbList}>
        {ancestors.map((item) => (
          <li key={item.id} className={styles.breadcrumbItem}>
            <Link to={`/p/${encodeURIComponent(item.id)}`} className={styles.breadcrumbLink}>
              {item.title.length > 0 ? item.title : "Untitled"}
            </Link>
            <span className={styles.breadcrumbSeparator} aria-hidden="true">
              /
            </span>
          </li>
        ))}
        <li className={styles.breadcrumbItem}>
          <span className={styles.breadcrumbCurrent} aria-current="page">
            {current.title.length > 0 ? current.title : "Untitled"}
          </span>
        </li>
      </ol>
    </nav>
  );
}
