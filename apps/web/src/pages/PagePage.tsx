import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import {
  getPage,
  PageApiError,
  type PageSummary,
  pageTitleText,
  updatePage,
} from "../api/pages.js";
import { useOptionalAuth } from "../auth/AuthProvider.js";
import { editorUserFromAuth, ProductionEditor } from "../live/ProductionEditor.js";
import styles from "./PagePage.module.css";

type LoadState =
  | { readonly status: "loading"; readonly pageId: string }
  | { readonly status: "not-found"; readonly pageId: string }
  | { readonly status: "error"; readonly pageId: string; readonly message: string }
  | { readonly status: "ready"; readonly pageId: string; readonly page: PageSummary };

type SaveStatus = "idle" | "saving" | "saved";

const MAX_TITLE_LENGTH = 2000;
const LOAD_FALLBACK_MESSAGE = "Could not load this page. Please try again.";
const SAVE_FALLBACK_MESSAGE = "Could not save the title. Please try again.";

/**
 * The production page route shell: loads authenticated page metadata through
 * the shared `/api/pages` client, edits the SQL-backed title with serialized
 * last-write-wins saves and exposes the editor mount seam for later subtasks.
 */
export function PagePage() {
  const { pageId = "" } = useParams<{ pageId: string }>();
  const auth = useOptionalAuth();
  const workspaceName =
    auth?.state.status === "signed-in" ? auth.state.session.workspace.name : null;
  const signedInUser = auth?.state.status === "signed-in" ? auth.state.session.user : null;
  const editorUser = useMemo(() => editorUserFromAuth(signedInUser), [signedInUser]);

  const [attempt, setAttempt] = useState(0);
  const [loadState, setLoadState] = useState<LoadState>(() => ({ status: "loading", pageId }));
  const [draft, setDraft] = useState("");
  const [savedTitle, setSavedTitle] = useState("");
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);

  const draftRef = useRef("");
  const savedTitleRef = useRef("");
  const pageIdRef = useRef(pageId);
  const loadSequenceRef = useRef(0);
  const epochRef = useRef(0);
  const savingRef = useRef(false);
  const saveControllerRef = useRef<AbortController | null>(null);
  const queuedSaveRef = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is a retry trigger
  useEffect(() => {
    const controller = new AbortController();
    const sequence = ++loadSequenceRef.current;
    const epoch = ++epochRef.current;
    pageIdRef.current = pageId;

    saveControllerRef.current?.abort();
    saveControllerRef.current = null;
    savingRef.current = false;
    queuedSaveRef.current = false;
    savedTitleRef.current = "";
    draftRef.current = "";

    setLoadState({ status: "loading", pageId });
    setDraft("");
    setSavedTitle("");
    setSaveStatus("idle");
    setSaveError(null);

    getPage(pageId, controller.signal)
      .then((page) => {
        if (controller.signal.aborted || loadSequenceRef.current !== sequence) return;
        const text = pageTitleText(page.title);
        savedTitleRef.current = text;
        draftRef.current = text;
        setSavedTitle(text);
        setDraft(text);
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
      savingRef.current = false;
      queuedSaveRef.current = false;
    };
  }, [pageId, attempt]);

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
    const value = draftRef.current;
    if (value === savedTitleRef.current) return;
    if (savingRef.current) {
      queuedSaveRef.current = true;
      return;
    }
    startSave(value);
  }

  function handleChange(next: string): void {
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

  return (
    <article className={styles.page}>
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
      <section aria-label="Page content" data-testid="page-editor-slot" className={styles.content}>
        <ProductionEditor pageId={pageId} user={editorUser} />
      </section>
    </article>
  );
}
