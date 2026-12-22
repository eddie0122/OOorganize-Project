/**
 * The sidebar pages section: loading/error states, a nested expandable page
 * tree with create controls and drag-and-drop reorder/nesting/outdent.
 */
import {
  type DragEvent as ReactDragEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { NavLink, useNavigate } from "react-router";
import { type CreatePageInput, type PageTreeNode, pageTitleText } from "../api/pages.js";
import { ChevronRightIcon, DragHandleIcon, PlusIcon } from "../icons.js";
import { pageIconEmoji } from "../pages/pageOptions.js";
import styles from "./PageTree.module.css";
import {
  computeDropMode,
  type DropMode,
  type DropTarget,
  isDescendant,
  resolveDropRequest,
} from "./treeModel.js";
import { type PageTreeStatus, usePageTree } from "./usePageTree.js";

interface DropHint {
  readonly targetId: string | null;
  readonly mode: DropMode;
}

const SELF_MOVE_MESSAGE = "A page cannot be moved inside itself.";
const DESCENDANT_MOVE_MESSAGE = "A page cannot be moved inside one of its subpages.";
const UNKNOWN_MOVE_MESSAGE = "The page could not be found.";

function rowLabel(node: PageTreeNode): string {
  const text = pageTitleText(node.title);
  return text.length > 0 ? text : "Untitled";
}

export interface PageTreeState {
  readonly pages: readonly PageTreeNode[];
  readonly status: PageTreeStatus;
}

export function PageTreeSection({
  enabled,
  onTreeStateChange,
}: {
  readonly enabled: boolean;
  readonly onTreeStateChange?: (state: PageTreeState) => void;
}) {
  const controller = usePageTree(enabled);

  // Shares the single tree controller's state with sibling sidebar sections
  // without adding another tree fetch or event subscription.
  useEffect(() => {
    onTreeStateChange?.({ pages: controller.pages, status: controller.status });
  }, [controller.pages, controller.status, onTreeStateChange]);

  const navigate = useNavigate();
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const draggedIdRef = useRef<string | null>(null);
  const [dropHint, setDropHint] = useState<DropHint | null>(null);
  const [dragError, setDragError] = useState<string | null>(null);
  const creatingRootRef = useRef(false);

  function toggleCollapsed(id: string): void {
    setCollapsedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function expand(id: string): void {
    setCollapsedIds((previous) => {
      if (!previous.has(id)) return previous;
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
  }

  function clearDragState(): void {
    draggedIdRef.current = null;
    setDraggedId(null);
    setDropHint(null);
  }

  const handleCreateRoot = useCallback(async (): Promise<void> => {
    if (creatingRootRef.current) return;
    creatingRootRef.current = true;
    try {
      setDragError(null);
      const input: CreatePageInput = { parentType: "workspace", title: "" };
      const page = await controller.createPage(input);
      if (page !== null) {
        navigate(`/p/${encodeURIComponent(page.id)}`);
      }
    } finally {
      creatingRootRef.current = false;
    }
  }, [controller.createPage, navigate]);

  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.repeat || event.altKey) return;
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
      if (event.key.toLowerCase() !== "n" && event.code !== "KeyN") return;
      event.preventDefault();
      void handleCreateRoot();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, handleCreateRoot]);

  async function handleAddSubpage(node: PageTreeNode): Promise<void> {
    setDragError(null);
    const input: CreatePageInput = { parentType: "page", parentId: node.id, title: "" };
    const page = await controller.createPage(input);
    if (page !== null) {
      expand(node.id);
      navigate(`/p/${encodeURIComponent(page.id)}`);
    }
  }

  function handleDragStart(event: ReactDragEvent<HTMLDivElement>, pageId: string): void {
    event.stopPropagation();
    setDragError(null);
    controller.clearActionError();
    draggedIdRef.current = pageId;
    setDraggedId(pageId);
    setDropHint(null);
    const transfer = event.dataTransfer;
    if (transfer !== null && transfer !== undefined) {
      try {
        transfer.effectAllowed = "move";
      } catch {
        // Partial DataTransfer implementations may be read-only.
      }
      if (typeof transfer.setData === "function") {
        try {
          transfer.setData("text/plain", pageId);
        } catch {
          // Ignore incomplete DataTransfer implementations.
        }
      }
    }
  }

  function handleDragEnd(event: ReactDragEvent<HTMLDivElement>): void {
    event.stopPropagation();
    clearDragState();
  }

  function currentDraggedId(event: ReactDragEvent<HTMLElement>): string | null {
    if (draggedIdRef.current !== null) return draggedIdRef.current;
    const transfer = event.dataTransfer;
    if (transfer !== null && transfer !== undefined && typeof transfer.getData === "function") {
      try {
        const value = transfer.getData("text/plain");
        if (typeof value === "string" && value.length > 0) return value;
      } catch {
        // Ignore incomplete DataTransfer implementations.
      }
    }
    return null;
  }

  function handleRowDragOver(event: ReactDragEvent<HTMLDivElement>, node: PageTreeNode): void {
    if (draggedIdRef.current === null) return;
    event.preventDefault();
    event.stopPropagation();
    const transfer = event.dataTransfer;
    if (transfer !== null && transfer !== undefined) {
      try {
        transfer.dropEffect = "move";
      } catch {
        // Partial DataTransfer implementations may be read-only.
      }
    }
    if (draggedIdRef.current === node.id) {
      setDropHint(null);
      return;
    }
    if (isDescendant(controller.pages, draggedIdRef.current, node.id)) {
      setDropHint(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const mode = computeDropMode(event.clientY, rect);
    setDropHint({ targetId: node.id, mode });
  }

  function handleRootDragOver(event: ReactDragEvent<HTMLDivElement>): void {
    if (draggedIdRef.current === null) return;
    event.preventDefault();
    const transfer = event.dataTransfer;
    if (transfer !== null && transfer !== undefined) {
      try {
        transfer.dropEffect = "move";
      } catch {
        // Partial DataTransfer implementations may be read-only.
      }
    }
    const resolution = resolveDropRequest(controller.pages, draggedIdRef.current, {
      mode: "root",
    });
    if (!resolution.ok) {
      setDropHint(null);
      return;
    }
    setDropHint({ targetId: null, mode: "root" });
  }

  function finishDrop(dragged: string, target: DropTarget): void {
    const resolution = resolveDropRequest(controller.pages, dragged, target);
    clearDragState();
    if (!resolution.ok) {
      if (resolution.reason === "self") {
        setDragError(SELF_MOVE_MESSAGE);
      } else if (resolution.reason === "descendant") {
        setDragError(DESCENDANT_MOVE_MESSAGE);
      } else if (resolution.reason === "unknown") {
        setDragError(UNKNOWN_MOVE_MESSAGE);
      }
      return;
    }
    const insideTargetId = target.mode === "inside" ? target.targetId : null;
    void controller.movePage(dragged, resolution.target).then((moved) => {
      if (moved !== null && insideTargetId !== null) {
        expand(insideTargetId);
      }
    });
  }

  function handleRowDrop(event: ReactDragEvent<HTMLDivElement>, node: PageTreeNode): void {
    event.preventDefault();
    event.stopPropagation();
    const dragged = currentDraggedId(event);
    if (dragged === null) {
      clearDragState();
      return;
    }
    const hintMode =
      dropHint !== null && dropHint.targetId === node.id && dropHint.mode !== "root"
        ? dropHint.mode
        : null;
    const mode =
      hintMode ?? computeDropMode(event.clientY, event.currentTarget.getBoundingClientRect());
    finishDrop(dragged, { targetId: node.id, mode });
  }

  function handleRootDrop(event: ReactDragEvent<HTMLDivElement>): void {
    event.preventDefault();
    const dragged = currentDraggedId(event);
    if (dragged === null) {
      clearDragState();
      return;
    }
    finishDrop(dragged, { mode: "root" });
  }

  function renderNode(node: PageTreeNode): ReactElement {
    const label = rowLabel(node);
    const hasChildren = node.children.length > 0;
    const collapsed = collapsedIds.has(node.id);
    const dropMode = dropHint !== null && dropHint.targetId === node.id ? dropHint.mode : undefined;
    const isDragging = draggedId === node.id;
    const icon = pageIconEmoji(node.icon);

    const rowClasses = [styles.row];
    if (isDragging) rowClasses.push(styles.dragging);
    if (dropMode === "before") rowClasses.push(styles.dropBefore);
    if (dropMode === "after") rowClasses.push(styles.dropAfter);
    if (dropMode === "inside") rowClasses.push(styles.dropInside);

    return (
      <li key={node.id} data-page-id={node.id} className={styles.item}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer drag handle; the row's link and buttons provide keyboard access */}
        <div
          className={rowClasses.join(" ")}
          data-page-row=""
          data-drop-mode={dropMode}
          draggable
          onDragStart={(event) => handleDragStart(event, node.id)}
          onDragOver={(event) => handleRowDragOver(event, node)}
          onDrop={(event) => handleRowDrop(event, node)}
          onDragEnd={handleDragEnd}
        >
          {hasChildren ? (
            <button
              type="button"
              className={collapsed ? styles.chevron : `${styles.chevron} ${styles.chevronExpanded}`}
              aria-expanded={!collapsed}
              aria-label={`${collapsed ? "Expand" : "Collapse"} ${label}`}
              onClick={() => toggleCollapsed(node.id)}
            >
              <ChevronRightIcon size={14} />
            </button>
          ) : (
            <span className={styles.chevronSpacer} aria-hidden="true" />
          )}
          <span className={styles.dragHandle} aria-hidden="true">
            <DragHandleIcon size={14} />
          </span>
          {icon !== null && (
            <span className={styles.icon} aria-hidden="true">
              {icon}
            </span>
          )}
          <NavLink
            to={`/p/${encodeURIComponent(node.id)}`}
            end
            className={({ isActive }) =>
              isActive ? `${styles.link} ${styles.activeLink}` : styles.link
            }
          >
            <span className={styles.label}>{label}</span>
          </NavLink>
          <button
            type="button"
            className={styles.addSubpage}
            aria-label={`Add subpage to ${label}`}
            disabled={controller.pending}
            onClick={() => {
              void handleAddSubpage(node);
            }}
          >
            <PlusIcon size={12} />
          </button>
        </div>
        {hasChildren && !collapsed && (
          <ul className={styles.children}>{node.children.map((child) => renderNode(child))}</ul>
        )}
      </li>
    );
  }

  const alertMessage = dragError ?? controller.actionError;
  const rootActive = dropHint !== null && dropHint.targetId === null && dropHint.mode === "root";

  return (
    <div className={styles.section}>
      <div className={styles.header}>
        <h2 className={styles.title}>Pages</h2>
        {enabled && (
          <button
            type="button"
            className={styles.newPageButton}
            disabled={controller.pending}
            aria-keyshortcuts="Control+Shift+N Meta+Shift+N"
            title="New page (Ctrl+Shift+N)"
            onClick={() => {
              void handleCreateRoot();
            }}
          >
            <PlusIcon size={14} />
            <span>New page</span>
          </button>
        )}
      </div>
      {enabled && (
        <>
          {alertMessage !== null && (
            <p role="alert" className={styles.alert}>
              {alertMessage}
            </p>
          )}
          {controller.status === "loading" && (
            <p role="status" className={styles.status}>
              Loading pages…
            </p>
          )}
          {controller.status === "error" && (
            <div className={styles.errorState}>
              <p role="alert" className={styles.alert}>
                {controller.loadError ?? "Something went wrong. Please try again."}
              </p>
              <button type="button" className={styles.retryButton} onClick={controller.refresh}>
                Retry
              </button>
            </div>
          )}
          {controller.status === "ready" && (
            // biome-ignore lint/a11y/noStaticElementInteractions: pointer-only drop zone; inner links and buttons provide keyboard access
            <div
              className={
                rootActive ? `${styles.rootZone} ${styles.rootZoneActive}` : styles.rootZone
              }
              data-drop-root=""
              data-drop-active={rootActive ? "true" : undefined}
              onDragOver={handleRootDragOver}
              onDrop={handleRootDrop}
            >
              {controller.pages.length === 0 ? (
                <p className={styles.empty}>No pages yet</p>
              ) : (
                <ul className={styles.list}>{controller.pages.map((node) => renderNode(node))}</ul>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
