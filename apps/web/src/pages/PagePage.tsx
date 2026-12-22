import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import {
  deletePagePermanently,
  getPage,
  PageApiError,
  type PageEventType,
  type PageSummary,
  pageTitleText,
  parsePageEvent,
  restorePage,
  updatePage,
} from "../api/pages.js";
import { useOptionalAuth } from "../auth/AuthProvider.js";
import { editorUserFromAuth, ProductionEditor } from "../live/ProductionEditor.js";
import styles from "./PagePage.module.css";

type LoadState =
  | { readonly status: "loading"; readonly pageId: string }
  | { readonly status: "not-found"; readonly pageId: string }
  | { readonly status: "deleted"; readonly pageId: string }
  | { readonly status: "error"; readonly pageId: string; readonly message: string }
  | { readonly status: "ready"; readonly pageId: string; readonly page: PageSummary };

type SaveStatus = "idle" | "saving" | "saved";
type TrashAction = "restore" | "delete" | null;

const MAX_TITLE_LENGTH = 2000;
const LOAD_FALLBACK_MESSAGE = "Could not load this page. Please try again.";
const SAVE_FALLBACK_MESSAGE = "Could not save the title. Please try again.";
const RESTORE_FALLBACK_MESSAGE = "Could not restore this page. Please try again.";
const DELETE_FALLBACK_MESSAGE = "Could not delete this page. Please try again.";

/**
 * The production page route shell: loads authenticated page metadata through
 * the shared `/api/pages` client, edits the SQL-backed title with serialized
 * last-write-wins saves, shows trash actions for trashed pages and exposes the
 * editor mount seam for active pages.
 */
export function PagePage() {
  const { pageId = "" } = useParams<{ pageId: string }>();
  const auth = useOptionalAuth();
  const workspaceName =
    auth?.state.status === "signed-in" ? auth.state.session.workspace.name : null;
  const signedInUser = auth?.state.status === "signed-in" ? auth.state.session.user : null;
  const isOwner =
    auth?.state.status === "signed-in" && auth.state.session.membership.role === "owner";
  const editorUser = useMemo(() => editorUserFromAuth(signedInUser), [signedInUser]);

  const [attempt, setAttempt] = useState(0);
  const [loadState, setLoadState] = useState<LoadState>(() => ({ status: "loading", pageId }));
  const [draft, setDraft] = useState("");
  const [savedTitle, setSavedTitle] = useState("");
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [actionPending, setActionPending] = useState<TrashAction>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const draftRef = useRef("");
  const savedTitleRef = useRef("");
  const pageIdRef = useRef(pageId);
  const pageRef = useRef<PageSummary | null>(null);
  const loadSequenceRef = useRef(0);
  const epochRef = useRef(0);
  const savingRef = useRef(false);
  const saveControllerRef = useRef<AbortController | null>(null);
  const actionControllerRef = useRef<AbortController | null>(null);
  const queuedSaveRef = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is a retry trigger
  useEffect(() => {
    const controller = new AbortController();
    const sequence = ++loadSequenceRef.current;
    const epoch = ++epochRef.current;
    pageIdRef.current = pageId;
    pageRef.current = null;

    saveControllerRef.current?.abort();
    saveControllerRef.current = null;
    actionControllerRef.current?.abort();
    actionControllerRef.current = null;
    savingRef.current = false;
    queuedSaveRef.current = false;
    savedTitleRef.current = "";
    draftRef.current = "";

    setLoadState({ status: "loading", pageId });
    setDraft("");
    setSavedTitle("");
    setSaveStatus("idle");
    setSaveError(null);
    setActionPending(null);
    setActionError(null);
    setConfirmDelete(false);

    getPage(pageId, controller.signal)
      .then((page) => {
        if (controller.signal.aborted || loadSequenceRef.current !== sequence) return;
        const text = pageTitleText(page.title);
        savedTitleRef.current = text;
        draftRef.current = text;
        setSavedTitle(text);
        setDraft(text);
        pageRef.current = page;
        setLoadState({ status: "ready", pageId, page });
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || loadSequenceRef.current !== sequence) return;
        if (caught instanceof PageApiError && caught.status === 404) {
          setLoadState({ status: "not-found", pageId });
          return;
        }
        setLoadState({
          status: "error",
          pageId,
          message: caught instanceof PageApiError ? caught.message : LOAD_FALLBACK_MESSAGE,
        });
      });

    return () => {
      controller.abort();
      if (epochRef.current === epoch) {
        epochRef.current += 1;
      }
      saveControllerRef.current?.abort();
      saveControllerRef.current = null;
      actionControllerRef.current?.abort();
      actionControllerRef.current = null;
      savingRef.current = false;
      queuedSaveRef.current = false;
    };
  }, [pageId, attempt]);

  // Metadata SSE: keep the open page synchronized with trash/restore/delete.
  useEffect(() => {
    if (typeof EventSource !== "function") return;
    let source: EventSource;
    try {
      source = new EventSource("/api/events");
    } catch {
      return;
    }
    let disposed = false;
    const handle = (eventType: PageEventType): ((event: Event) => void) => {
      return (event: Event) => {
        if (disposed) return;
        const parsed = parsePageEvent(eventType, (event as MessageEvent).data);
        if (parsed === null) return;
        if (parsed.page.id !== pageId) return;
        if (pageRef.current === null || pageRef.current.id !== pageId) return;

        if (eventType === "page.trashed") {
          saveControllerRef.current?.abort();
          saveControllerRef.current = null;
          savingRef.current = false;
          queuedSaveRef.current = false;
          const text = pageTitleText(parsed.page.title);
          savedTitleRef.current = text;
          draftRef.current = text;
          setSavedTitle(text);
          setDraft(text);
          setSaveStatus("idle");
          setSaveError(null);
          pageRef.current = parsed.page;
          setLoadState({ status: "ready", pageId, page: parsed.page });
          setConfirmDelete(false);
          return;
        }
        if (eventType === "page.restored") {
          const text = pageTitleText(parsed.page.title);
          savedTitleRef.current = text;
          draftRef.current = text;
          setSavedTitle(text);
          setDraft(text);
          setSaveStatus("idle");
          setSaveError(null);
          pageRef.current = parsed.page;
          setLoadState({ status: "ready", pageId, page: parsed.page });
          setConfirmDelete(false);
          return;
        }
        if (eventType === "page.deleted") {
          saveControllerRef.current?.abort();
          saveControllerRef.current = null;
          savingRef.current = false;
          queuedSaveRef.current = false;
          actionControllerRef.current?.abort();
          actionControllerRef.current = null;
          pageRef.current = null;
          setActionPending(null);
          setConfirmDelete(false);
          setLoadState({ status: "deleted", pageId });
        }
      };
    };
    const listeners: Array<readonly [string, (event: Event) => void]> = [
      ["page.trashed", handle("page.trashed")],
      ["page.restored", handle("page.restored")],
      ["page.deleted", handle("page.deleted")],
    ];
    for (const [type, listener] of listeners) {
      source.addEventListener(type, listener);
    }
    return () => {
      disposed = true;
      for (const [type, listener] of listeners) {
        source.removeEventListener(type, listener);
      }
      source.close();
    };
  }, [pageId]);

  function startSave(value: string): void {
    const epoch = epochRef.current;
    const savePageId = pageIdRef.current;
    const controller = new AbortController();
    savingRef.current = true;
    saveControllerRef.current = controller;
    setSaveStatus("saving");
    setSaveError(null);

    updatePage(savePageId, { title: value }, controller.signal)
      .then((updated) => {
        if (controller.signal.aborted || epochRef.current !== epoch) return;
        const newSaved = pageTitleText(updated.title);
        savedTitleRef.current = newSaved;
        setSavedTitle(newSaved);
        pageRef.current = updated;
        setLoadState({ status: "ready", pageId: savePageId, page: updated });
        if (draftRef.current === value) {
          draftRef.current = newSaved;
          setDraft(newSaved);
        }
        setSaveError(null);
        const latestDraft = draftRef.current;
        const followUpRequested = queuedSaveRef.current;
        queuedSaveRef.current = false;
        savingRef.current = false;
        saveControllerRef.current = null;
        if (followUpRequested && latestDraft !== newSaved) {
          startSave(latestDraft);
        } else {
          setSaveStatus(latestDraft === newSaved ? "saved" : "idle");
        }
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || epochRef.current !== epoch) return;
        savingRef.current = false;
        saveControllerRef.current = null;
        queuedSaveRef.current = false;
        setSaveStatus("idle");
        setSaveError(caught instanceof PageApiError ? caught.message : SAVE_FALLBACK_MESSAGE);
      });
  }

  function requestSave(): void {
    if (pageRef.current === null || pageRef.current.inTrash) return;
    const value = draftRef.current;
    if (value === savedTitleRef.current) return;
    if (savingRef.current) {
      queuedSaveRef.current = true;
      return;
    }
    startSave(value);
  }

  function handleChange(next: string): void {
    if (pageRef.current === null || pageRef.current.inTrash) return;
    draftRef.current = next;
    setDraft(next);
    setSaveStatus((current) => (current === "saved" ? "idle" : current));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      requestSave();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      const previous = savedTitleRef.current;
      draftRef.current = previous;
      setDraft(previous);
      queuedSaveRef.current = false;
      setSaveStatus((current) => (current === "saved" ? "idle" : current));
    }
  }

  async function handleRestore(): Promise<void> {
    if (actionControllerRef.current !== null) return;
    const targetPageId = pageId;
    const epoch = epochRef.current;
    const controller = new AbortController();
    actionControllerRef.current = controller;
    setActionPending("restore");
    setActionError(null);
    try {
      const restored = await restorePage(targetPageId, controller.signal);
      if (controller.signal.aborted || epochRef.current !== epoch) return;
      const text = pageTitleText(restored.title);
      savedTitleRef.current = text;
      draftRef.current = text;
      setSavedTitle(text);
      setDraft(text);
      setSaveStatus("idle");
      setSaveError(null);
      pageRef.current = restored;
      setLoadState({ status: "ready", pageId: targetPageId, page: restored });
      setActionError(null);
    } catch (caught) {
      if (controller.signal.aborted || epochRef.current !== epoch) return;
      setActionError(caught instanceof PageApiError ? caught.message : RESTORE_FALLBACK_MESSAGE);
    } finally {
      if (actionControllerRef.current === controller) {
        actionControllerRef.current = null;
        if (epochRef.current === epoch) setActionPending(null);
      }
    }
  }

  async function handleDelete(): Promise<void> {
    if (actionControllerRef.current !== null) return;
    const targetPageId = pageId;
    const epoch = epochRef.current;
    const controller = new AbortController();
    actionControllerRef.current = controller;
    setActionPending("delete");
    setActionError(null);
    try {
      await deletePagePermanently(targetPageId, controller.signal);
      if (controller.signal.aborted || epochRef.current !== epoch) return;
      saveControllerRef.current?.abort();
      saveControllerRef.current = null;
      savingRef.current = false;
      queuedSaveRef.current = false;
      pageRef.current = null;
      setConfirmDelete(false);
      setActionError(null);
      setLoadState({ status: "deleted", pageId: targetPageId });
    } catch (caught) {
      if (controller.signal.aborted || epochRef.current !== epoch) return;
      setConfirmDelete(false);
      setActionError(caught instanceof PageApiError ? caught.message : DELETE_FALLBACK_MESSAGE);
    } finally {
      if (actionControllerRef.current === controller) {
        actionControllerRef.current = null;
        if (epochRef.current === epoch) setActionPending(null);
      }
    }
  }

  // A pageId change renders as loading immediately, before the effect resets state.
  const state: LoadState = loadState.pageId === pageId ? loadState : { status: "loading", pageId };
  const isReady = state.status === "ready";

  useEffect(() => {
    if (!isReady) return;
    const previous = document.title;
    document.title = savedTitle.length > 0 ? savedTitle : "Untitled";
    return () => {
      document.title = previous;
    };
  }, [isReady, savedTitle]);

  if (state.status === "loading") {
    return (
      <div className={styles.page}>
        <p className={styles.status} role="status">
          Loading page…
        </p>
      </div>
    );
  }

  if (state.status === "not-found") {
    return (
      <div className={styles.notFound}>
        <h1 className={styles.heading}>Page not found</h1>
        <p className={styles.note}>This page does not exist or was moved.</p>
        <p>
          <Link to="/">Go to Home</Link>
        </p>
      </div>
    );
  }

  if (state.status === "deleted") {
    return (
      <div className={styles.notFound}>
        <h1 className={styles.heading}>Page deleted permanently</h1>
        <p className={styles.note}>This page was permanently deleted.</p>
        <p>
          <Link to="/trash">Go to Trash</Link>
        </p>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className={styles.page}>
        <h1 className={styles.heading}>Could not load page</h1>
        <p className={styles.alert} role="alert">
          {state.message}
        </p>
        <button
          type="button"
          className={styles.retry}
          onClick={() => setAttempt((count) => count + 1)}
        >
          Retry
        </button>
      </div>
    );
  }

  const { page } = state;
  const icon = typeof page.icon === "string" && page.icon.trim().length > 0 ? page.icon : null;
  const isTrashed = page.inTrash;

  return (
    <article className={styles.page}>
      {isTrashed && (
        <section className={styles.trashBanner} aria-label="Trash">
          <p className={styles.trashMessage}>This page is in Trash</p>
          {actionError !== null && (
            <p className={styles.alert} role="alert">
              {actionError}
            </p>
          )}
          <div className={styles.trashActions}>
            <button
              type="button"
              className={styles.restoreButton}
              onClick={() => {
                void handleRestore();
              }}
              disabled={actionPending !== null}
            >
              {actionPending === "restore" ? "Restoring…" : "Restore"}
            </button>
            {isOwner && !confirmDelete && (
              <button
                type="button"
                className={styles.deleteButton}
                onClick={() => {
                  setActionError(null);
                  setConfirmDelete(true);
                }}
                disabled={actionPending !== null}
              >
                Delete permanently
              </button>
            )}
          </div>
          {confirmDelete && (
            <div className={styles.confirm}>
              <p className={styles.confirmText}>Delete permanently? This cannot be undone.</p>
              <div className={styles.trashActions}>
                <button
                  type="button"
                  className={styles.deleteButton}
                  onClick={() => {
                    void handleDelete();
                  }}
                  disabled={actionPending !== null}
                >
                  {actionPending === "delete" ? "Deleting…" : "Confirm delete"}
                </button>
                <button
                  type="button"
                  className={styles.restoreButton}
                  onClick={() => setConfirmDelete(false)}
                  disabled={actionPending !== null}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </section>
      )}
      <div className={styles.header}>
        {workspaceName !== null && <p className={styles.meta}>{workspaceName}</p>}
        <div className={styles.titleRow}>
          {icon !== null && (
            <span className={styles.icon} aria-hidden="true">
              {icon}
            </span>
          )}
          <input
            type="text"
            className={styles.titleInput}
            aria-label="Page title"
            placeholder="Untitled"
            maxLength={MAX_TITLE_LENGTH}
            value={draft}
            disabled={isTrashed}
            readOnly={isTrashed}
            onChange={(event) => handleChange(event.target.value)}
            onBlur={() => requestSave()}
            onKeyDown={handleKeyDown}
          />
        </div>
        <div className={styles.meta}>
          {saveStatus === "saving" && (
            <span className={styles.status} role="status">
              Saving…
            </span>
          )}
          {saveStatus === "saved" && (
            <span className={styles.status} role="status">
              Saved
            </span>
          )}
          {saveError !== null && (
            <span className={styles.alert} role="alert">
              {saveError}
            </span>
          )}
        </div>
      </div>
      {isTrashed ? (
        <p className={styles.trashNote}>Restore this page to edit its content.</p>
      ) : (
        <section
          aria-label="Page content"
          data-testid="page-editor-slot"
          className={styles.content}
        >
          <ProductionEditor pageId={pageId} user={editorUser} />
        </section>
      )}
    </article>
  );
}
