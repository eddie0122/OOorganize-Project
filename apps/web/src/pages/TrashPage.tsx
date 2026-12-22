import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import {
  deletePagePermanently,
  listTrash,
  PageApiError,
  type PageSummary,
  pageTitleText,
  restorePage,
} from "../api/pages.js";
import { useOptionalAuth } from "../auth/AuthProvider.js";
import styles from "./TrashPage.module.css";

type LoadStatus = "loading" | "error" | "ready";

const LOAD_FALLBACK_MESSAGE = "Could not load trash. Please try again.";
const RESTORE_FALLBACK_MESSAGE = "Could not restore this page. Please try again.";
const DELETE_FALLBACK_MESSAGE = "Could not delete this page. Please try again.";

function pageLabel(page: PageSummary): string {
  const text = pageTitleText(page.title);
  return text.length > 0 ? text : "Untitled";
}

function formatTrashedAt(value: string | null): string {
  if (value === null) return "Date unavailable";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Date unavailable";
  return date.toISOString();
}

/**
 * The authenticated trash browser: lists trashed pages, restores them for
 * owners and members and offers owner-only confirmed permanent deletion.
 * Visibility of permanent delete is UX only; the server enforces `can()`.
 */
export function TrashPage() {
  const auth = useOptionalAuth();
  const isOwner =
    auth?.state.status === "signed-in" && auth.state.session.membership.role === "owner";

  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<LoadStatus>("loading");
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());

  const mountedRef = useRef(true);
  const loadSequenceRef = useRef(0);
  const loadControllerRef = useRef<AbortController | null>(null);
  const actionControllersRef = useRef(new Map<string, AbortController>());
  const pendingIdsRef = useRef<ReadonlySet<string>>(new Set());

  function addPending(pageId: string): void {
    const next = new Set(pendingIdsRef.current);
    next.add(pageId);
    pendingIdsRef.current = next;
    setPendingIds(next);
  }

  function removePending(pageId: string): void {
    const next = new Set(pendingIdsRef.current);
    next.delete(pageId);
    pendingIdsRef.current = next;
    setPendingIds(next);
  }

  // Track mount state and abort every in-flight request on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
      for (const controller of actionControllersRef.current.values()) {
        controller.abort();
      }
      actionControllersRef.current.clear();
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is a retry trigger
  useEffect(() => {
    const controller = new AbortController();
    const sequence = ++loadSequenceRef.current;
    loadControllerRef.current = controller;
    setStatus("loading");
    setLoadError(null);
    setActionError(null);
    setStatusMessage(null);
    setConfirmingId(null);

    listTrash(controller.signal)
      .then((loaded) => {
        if (
          controller.signal.aborted ||
          loadSequenceRef.current !== sequence ||
          !mountedRef.current
        ) {
          return;
        }
        setPages(loaded);
        setStatus("ready");
      })
      .catch((caught: unknown) => {
        if (
          controller.signal.aborted ||
          loadSequenceRef.current !== sequence ||
          !mountedRef.current
        ) {
          return;
        }
        setStatus("error");
        setLoadError(caught instanceof PageApiError ? caught.message : LOAD_FALLBACK_MESSAGE);
      })
      .finally(() => {
        if (loadControllerRef.current === controller) {
          loadControllerRef.current = null;
        }
      });

    return () => {
      controller.abort();
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
    };
  }, [attempt]);

  async function handleRestore(page: PageSummary): Promise<void> {
    if (pendingIdsRef.current.has(page.id)) return;
    setActionError(null);
    setStatusMessage(null);
    const controller = new AbortController();
    actionControllersRef.current.set(page.id, controller);
    addPending(page.id);
    try {
      const restored = await restorePage(page.id, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      setPages((current) => current.filter((item) => item.id !== page.id));
      setConfirmingId((current) => (current === page.id ? null : current));
      setStatusMessage(`Restored ${pageLabel(restored)}.`);
    } catch (caught) {
      if (controller.signal.aborted || !mountedRef.current) return;
      setActionError(caught instanceof PageApiError ? caught.message : RESTORE_FALLBACK_MESSAGE);
    } finally {
      if (actionControllersRef.current.get(page.id) === controller) {
        actionControllersRef.current.delete(page.id);
        removePending(page.id);
      }
    }
  }

  async function handleDelete(page: PageSummary): Promise<void> {
    if (pendingIdsRef.current.has(page.id)) return;
    setActionError(null);
    setStatusMessage(null);
    const controller = new AbortController();
    actionControllersRef.current.set(page.id, controller);
    addPending(page.id);
    try {
      await deletePagePermanently(page.id, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      setPages((current) => current.filter((item) => item.id !== page.id));
      setConfirmingId((current) => (current === page.id ? null : current));
      setStatusMessage(`Deleted ${pageLabel(page)} permanently.`);
    } catch (caught) {
      if (controller.signal.aborted || !mountedRef.current) return;
      setConfirmingId((current) => (current === page.id ? null : current));
      setActionError(caught instanceof PageApiError ? caught.message : DELETE_FALLBACK_MESSAGE);
    } finally {
      if (actionControllersRef.current.get(page.id) === controller) {
        actionControllersRef.current.delete(page.id);
        removePending(page.id);
      }
    }
  }

  return (
    <div className={styles.page}>
      <h1 className={styles.heading}>Trash</h1>
      <p className={styles.description}>Pages in Trash can be restored or permanently deleted.</p>
      {status === "loading" && (
        <p className={styles.status} role="status">
          Loading trash…
        </p>
      )}
      {status === "error" && (
        <div className={styles.errorState}>
          <p className={styles.alert} role="alert">
            {loadError ?? LOAD_FALLBACK_MESSAGE}
          </p>
          <button
            type="button"
            className={styles.retry}
            onClick={() => setAttempt((count) => count + 1)}
          >
            Retry
          </button>
        </div>
      )}
      {status === "ready" && (
        <>
          {statusMessage !== null && (
            <p className={styles.status} role="status">
              {statusMessage}
            </p>
          )}
          {actionError !== null && (
            <p className={styles.alert} role="alert">
              {actionError}
            </p>
          )}
          {pages.length === 0 ? (
            <p className={styles.empty}>Trash is empty</p>
          ) : (
            <ul className={styles.list}>
              {pages.map((page) => {
                const label = pageLabel(page);
                const pending = pendingIds.has(page.id);
                const confirming = confirmingId === page.id;
                return (
                  <li key={page.id} data-page-id={page.id} className={styles.item}>
                    <div className={styles.rowMain}>
                      <Link to={`/p/${encodeURIComponent(page.id)}`} className={styles.link}>
                        {label}
                      </Link>
                      <time className={styles.date} dateTime={page.trashedAt ?? undefined}>
                        {formatTrashedAt(page.trashedAt)}
                      </time>
                    </div>
                    <div className={styles.actions}>
                      <button
                        type="button"
                        className={styles.actionButton}
                        aria-label={`Restore ${label}`}
                        disabled={pending}
                        onClick={() => {
                          void handleRestore(page);
                        }}
                      >
                        Restore
                      </button>
                      {isOwner && !confirming && (
                        <button
                          type="button"
                          className={styles.dangerButton}
                          aria-label={`Delete permanently ${label}`}
                          disabled={pending}
                          onClick={() => {
                            setActionError(null);
                            setConfirmingId(page.id);
                          }}
                        >
                          Delete permanently
                        </button>
                      )}
                    </div>
                    {confirming && (
                      <div className={styles.confirm}>
                        <p className={styles.confirmText}>
                          Delete permanently? This cannot be undone.
                        </p>
                        <div className={styles.actions}>
                          <button
                            type="button"
                            className={styles.dangerButton}
                            disabled={pending}
                            onClick={() => {
                              void handleDelete(page);
                            }}
                          >
                            Confirm delete
                          </button>
                          <button
                            type="button"
                            className={styles.actionButton}
                            disabled={pending}
                            onClick={() =>
                              setConfirmingId((current) => (current === page.id ? null : current))
                            }
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
