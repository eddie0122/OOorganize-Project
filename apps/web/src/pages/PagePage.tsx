import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useParams } from "react-router";
import { FileApiError, fileUrl, uploadFileForPage } from "../api/files.js";
import {
  deletePagePermanently,
  fetchPageTree,
  getPage,
  movePage,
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
import { Breadcrumbs } from "./Breadcrumbs.js";
import { FavoriteButton } from "./FavoriteButton.js";
import { buildMoveDestinations, type MoveDestination } from "./moveTargets.js";
import styles from "./PagePage.module.css";
import {
  mergePageOptions,
  type PageFont,
  type PageOptionsPatch,
  pageCoverUrl,
  pageIconEmoji,
  readPageOptions,
} from "./pageOptions.js";
import { notifyRecentPagesChanged, recordRecentPage } from "./recentPages.js";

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
const METADATA_FALLBACK_MESSAGE = "Could not update page options. Please try again.";
const COVER_FALLBACK_MESSAGE = "Could not upload the cover. Please try again.";
const MOVE_FALLBACK_MESSAGE = "Could not move this page. Please try again.";
const MOVE_TREE_FALLBACK_MESSAGE = "Could not load pages. Please try again.";
const ICON_INVALID_MESSAGE = "Enter a valid emoji of 1 to 32 characters.";
const COVER_TYPE_MESSAGE = "Choose an image file for the cover.";

function metadataErrorMessage(caught: unknown, fallback: string): string {
  if (caught instanceof PageApiError || caught instanceof FileApiError) return caught.message;
  return fallback;
}

function parsePageFont(value: string): PageFont | null {
  if (value === "default" || value === "serif" || value === "mono") return value;
  return null;
}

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
  const [menuOpen, setMenuOpen] = useState(false);
  const [iconDraft, setIconDraft] = useState("");
  const [optionsPending, setOptionsPending] = useState(false);
  const [coverUploading, setCoverUploading] = useState(false);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveDestinations, setMoveDestinations] = useState<MoveDestination[]>([]);
  const [moveTreeLoading, setMoveTreeLoading] = useState(false);
  const [moveTreeError, setMoveTreeError] = useState<string | null>(null);
  const [moveSelected, setMoveSelected] = useState<string | null>(null);
  const [movePending, setMovePending] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [breadcrumbText, setBreadcrumbText] = useState("");
  const handleBreadcrumbTextChange = useCallback((text: string) => {
    setBreadcrumbText(typeof text === "string" ? text : "");
  }, []);

  const draftRef = useRef("");
  const savedTitleRef = useRef("");
  const pageIdRef = useRef(pageId);
  const pageRef = useRef<PageSummary | null>(null);
  const loadSequenceRef = useRef(0);
  const epochRef = useRef(0);
  const savingRef = useRef(false);
  const saveControllerRef = useRef<AbortController | null>(null);
  const actionControllerRef = useRef<AbortController | null>(null);
  const metaControllerRef = useRef<AbortController | null>(null);
  const optionsButtonRef = useRef<HTMLButtonElement | null>(null);
  const optionsPanelRef = useRef<HTMLDivElement | null>(null);
  const queuedSaveRef = useRef(false);
  const moveTreeSequenceRef = useRef(0);
  const moveTreeControllerRef = useRef<AbortController | null>(null);
  const moveRequestControllerRef = useRef<AbortController | null>(null);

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
    metaControllerRef.current?.abort();
    metaControllerRef.current = null;
    moveTreeControllerRef.current?.abort();
    moveTreeControllerRef.current = null;
    moveRequestControllerRef.current?.abort();
    moveRequestControllerRef.current = null;
    moveTreeSequenceRef.current += 1;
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
    setMenuOpen(false);
    setIconDraft("");
    setOptionsPending(false);
    setCoverUploading(false);
    setOptionsError(null);
    setMoveOpen(false);
    setMoveDestinations([]);
    setMoveTreeLoading(false);
    setMoveTreeError(null);
    setMoveSelected(null);
    setMovePending(false);
    setMoveError(null);
    setBreadcrumbText("");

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
        if (!page.inTrash) {
          recordRecentPage(pageId);
          notifyRecentPagesChanged();
        }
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
      metaControllerRef.current?.abort();
      metaControllerRef.current = null;
      moveTreeControllerRef.current?.abort();
      moveTreeControllerRef.current = null;
      moveRequestControllerRef.current?.abort();
      moveRequestControllerRef.current = null;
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

  // Page options close on Escape or an outside mousedown while the panel is open.
  useEffect(() => {
    if (!menuOpen) return;
    function handleDocumentKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMenuOpen(false);
    }
    function handleDocumentMouseDown(event: MouseEvent): void {
      const target = event.target;
      if (target instanceof Node) {
        if (optionsPanelRef.current?.contains(target)) return;
        if (optionsButtonRef.current?.contains(target)) return;
      }
      setMenuOpen(false);
    }
    document.addEventListener("keydown", handleDocumentKeyDown);
    document.addEventListener("mousedown", handleDocumentMouseDown);
    return () => {
      document.removeEventListener("keydown", handleDocumentKeyDown);
      document.removeEventListener("mousedown", handleDocumentMouseDown);
    };
  }, [menuOpen]);

  // The Move dialog loads the active tree when opened and aborts on close/unmount.
  useEffect(() => {
    if (!moveOpen) return;
    const controller = new AbortController();
    const sequence = ++moveTreeSequenceRef.current;
    moveTreeControllerRef.current = controller;
    setMoveTreeLoading(true);
    setMoveTreeError(null);
    setMoveDestinations([]);
    fetchPageTree(controller.signal)
      .then((tree) => {
        if (controller.signal.aborted || moveTreeSequenceRef.current !== sequence) return;
        setMoveDestinations(buildMoveDestinations(tree, pageIdRef.current));
        setMoveTreeLoading(false);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || moveTreeSequenceRef.current !== sequence) return;
        setMoveTreeError(
          caught instanceof PageApiError ? caught.message : MOVE_TREE_FALLBACK_MESSAGE,
        );
        setMoveTreeLoading(false);
      });
    return () => {
      controller.abort();
      if (moveTreeControllerRef.current === controller) moveTreeControllerRef.current = null;
      if (moveTreeSequenceRef.current === sequence) moveTreeSequenceRef.current += 1;
    };
  }, [moveOpen]);

  // The Move dialog closes on Escape unless a move request is pending.
  useEffect(() => {
    if (!moveOpen) return;
    function handleDocumentKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (movePending) return;
      moveTreeControllerRef.current?.abort();
      moveTreeControllerRef.current = null;
      moveRequestControllerRef.current?.abort();
      moveRequestControllerRef.current = null;
      moveTreeSequenceRef.current += 1;
      setMoveOpen(false);
      setMoveDestinations([]);
      setMoveSelected(null);
      setMoveTreeLoading(false);
      setMoveTreeError(null);
      setMoveError(null);
      setMovePending(false);
    }
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => document.removeEventListener("keydown", handleDocumentKeyDown);
  }, [moveOpen, movePending]);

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

  function handleKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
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

  function adoptMetadata(updated: PageSummary, targetPageId: string): void {
    if (pageRef.current !== null && pageRef.current.id === targetPageId) {
      pageRef.current = {
        ...pageRef.current,
        icon: updated.icon,
        cover: updated.cover,
        properties: updated.properties,
      };
    }
    setLoadState((current): LoadState => {
      if (current.status !== "ready" || current.pageId !== targetPageId) return current;
      return {
        status: "ready",
        pageId: targetPageId,
        page: {
          ...current.page,
          icon: updated.icon,
          cover: updated.cover,
          properties: updated.properties,
        },
      };
    });
  }

  async function runMetadataOperation(
    work: (controller: AbortController, targetPageId: string) => Promise<PageSummary>,
    fallbackMessage: string,
    coverUpload = false,
  ): Promise<PageSummary | null> {
    if (metaControllerRef.current !== null) return null;
    const targetPageId = pageIdRef.current;
    const epoch = epochRef.current;
    const controller = new AbortController();
    metaControllerRef.current = controller;
    setOptionsPending(true);
    if (coverUpload) setCoverUploading(true);
    setOptionsError(null);
    try {
      const updated = await work(controller, targetPageId);
      if (controller.signal.aborted || epochRef.current !== epoch) return null;
      adoptMetadata(updated, targetPageId);
      return updated;
    } catch (caught: unknown) {
      if (controller.signal.aborted || epochRef.current !== epoch) return null;
      setOptionsError(metadataErrorMessage(caught, fallbackMessage));
      return null;
    } finally {
      if (metaControllerRef.current === controller) {
        metaControllerRef.current = null;
        if (epochRef.current === epoch) {
          setOptionsPending(false);
          if (coverUpload) setCoverUploading(false);
        }
      }
    }
  }

  async function applyOptions(patch: PageOptionsPatch): Promise<void> {
    const currentPage = pageRef.current;
    if (currentPage === null || currentPage.id !== pageIdRef.current) return;
    const merged = mergePageOptions(currentPage.properties, patch);
    await runMetadataOperation(
      (controller, target) => updatePage(target, { properties: merged }, controller.signal),
      METADATA_FALLBACK_MESSAGE,
    );
  }

  async function handleSetIcon(): Promise<void> {
    const emoji = pageIconEmoji({ type: "emoji", emoji: iconDraft });
    if (emoji === null) {
      setOptionsError(ICON_INVALID_MESSAGE);
      return;
    }
    const updated = await runMetadataOperation(
      (controller, target) =>
        updatePage(target, { icon: { type: "emoji", emoji } }, controller.signal),
      METADATA_FALLBACK_MESSAGE,
    );
    if (updated !== null) {
      setIconDraft(pageIconEmoji(updated.icon) ?? "");
    }
  }

  async function handleRemoveIcon(): Promise<void> {
    const updated = await runMetadataOperation(
      (controller, target) => updatePage(target, { icon: null }, controller.signal),
      METADATA_FALLBACK_MESSAGE,
    );
    if (updated !== null) {
      setIconDraft("");
    }
  }

  function handleCoverFile(input: HTMLInputElement): void {
    const file = input.files?.[0] ?? null;
    input.value = "";
    if (file === null) return;
    if (!file.type.startsWith("image/")) {
      setOptionsError(COVER_TYPE_MESSAGE);
      return;
    }
    void uploadCover(file);
  }

  async function uploadCover(file: File): Promise<void> {
    await runMetadataOperation(
      async (controller, target) => {
        const uploaded = await uploadFileForPage(file, target, controller.signal);
        return await updatePage(
          target,
          { cover: { type: "file", fileId: uploaded.id, url: fileUrl(uploaded.id) } },
          controller.signal,
        );
      },
      COVER_FALLBACK_MESSAGE,
      true,
    );
  }

  async function handleRemoveCover(): Promise<void> {
    await runMetadataOperation(
      (controller, target) => updatePage(target, { cover: null }, controller.signal),
      METADATA_FALLBACK_MESSAGE,
    );
  }

  function openMoveDialog(): void {
    if (pageRef.current === null || pageRef.current.inTrash) return;
    setMenuOpen(false);
    setMoveOpen(true);
    setMoveDestinations([]);
    setMoveSelected(null);
    setMoveTreeLoading(true);
    setMoveTreeError(null);
    setMoveError(null);
    setMovePending(false);
  }

  function closeMoveDialog(): void {
    moveTreeControllerRef.current?.abort();
    moveTreeControllerRef.current = null;
    moveRequestControllerRef.current?.abort();
    moveRequestControllerRef.current = null;
    moveTreeSequenceRef.current += 1;
    setMoveOpen(false);
    setMoveDestinations([]);
    setMoveSelected(null);
    setMoveTreeLoading(false);
    setMoveTreeError(null);
    setMoveError(null);
    setMovePending(false);
  }

  function adoptMovedPage(moved: PageSummary, targetPageId: string): void {
    if (pageRef.current !== null && pageRef.current.id === targetPageId) {
      pageRef.current = moved;
    }
    setLoadState((current): LoadState => {
      if (current.status !== "ready" || current.pageId !== targetPageId) return current;
      return { status: "ready", pageId: targetPageId, page: moved };
    });
  }

  async function handleMoveConfirm(): Promise<void> {
    if (movePending || moveSelected === null) return;
    if (moveRequestControllerRef.current !== null) return;
    const destination = moveDestinations.find((candidate) => candidate.key === moveSelected);
    if (destination === undefined) return;
    const targetPageId = pageIdRef.current;
    const epoch = epochRef.current;
    const controller = new AbortController();
    moveRequestControllerRef.current = controller;
    setMovePending(true);
    setMoveError(null);
    try {
      const target =
        destination.parentType === "workspace"
          ? { parentType: "workspace" as const }
          : { parentType: "page" as const, parentId: destination.parentId };
      const moved = await movePage(targetPageId, target, controller.signal);
      if (controller.signal.aborted || epochRef.current !== epoch) return;
      adoptMovedPage(moved, targetPageId);
      setMoveOpen(false);
      setMoveDestinations([]);
      setMoveSelected(null);
      setMoveTreeLoading(false);
      setMoveTreeError(null);
      setMoveError(null);
      setMovePending(false);
    } catch (caught: unknown) {
      if (controller.signal.aborted || epochRef.current !== epoch) return;
      setMoveError(caught instanceof PageApiError ? caught.message : MOVE_FALLBACK_MESSAGE);
    } finally {
      if (moveRequestControllerRef.current === controller) {
        moveRequestControllerRef.current = null;
        if (epochRef.current === epoch) setMovePending(false);
      }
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
  const icon = pageIconEmoji(page.icon);
  const cover = pageCoverUrl(page.cover);
  const options = readPageOptions(page.properties);
  const isTrashed = page.inTrash;
  const moveDialogError = moveError ?? moveTreeError;
  const pageClasses = [styles.page];
  const contentClasses = [styles.content];
  if (options.fullWidth) {
    pageClasses.push(styles.fullWidth);
    contentClasses.push(styles.fullWidth);
  }
  if (options.smallText) {
    pageClasses.push(styles.smallText);
    contentClasses.push(styles.smallText);
  }
  let fontClass = styles.fontDefault;
  if (options.font === "serif") fontClass = styles.fontSerif;
  if (options.font === "mono") fontClass = styles.fontMono;
  pageClasses.push(fontClass);
  contentClasses.push(fontClass);

  return (
    <article className={pageClasses.join(" ")}>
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
      {!isTrashed && (
        <Breadcrumbs pageId={pageId} onBreadcrumbTextChange={handleBreadcrumbTextChange} />
      )}
      {cover !== null && <img className={styles.cover} src={cover} alt="Page cover" />}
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
          {!isTrashed && <FavoriteButton pageId={page.id} />}
          <button
            ref={optionsButtonRef}
            type="button"
            className={styles.optionsButton}
            aria-expanded={menuOpen}
            aria-haspopup="dialog"
            onClick={() => {
              if (menuOpen) {
                setMenuOpen(false);
                return;
              }
              setIconDraft(icon ?? "");
              setOptionsError(null);
              setMenuOpen(true);
            }}
          >
            Page options
          </button>
        </div>
        {menuOpen && (
          <div
            ref={optionsPanelRef}
            className={styles.optionsPanel}
            role="dialog"
            aria-label="Page options"
          >
            <div className={styles.optionSection}>
              <label className={styles.optionLabel} htmlFor="page-options-emoji">
                Emoji
              </label>
              <div className={styles.optionRow}>
                <input
                  id="page-options-emoji"
                  type="text"
                  className={styles.optionInput}
                  maxLength={32}
                  value={iconDraft}
                  disabled={optionsPending}
                  onChange={(event) => setIconDraft(event.currentTarget.value)}
                />
                <button
                  type="button"
                  className={styles.optionButton}
                  disabled={optionsPending}
                  onClick={() => {
                    void handleSetIcon();
                  }}
                >
                  Set icon
                </button>
                <button
                  type="button"
                  className={styles.optionButton}
                  disabled={optionsPending}
                  onClick={() => {
                    void handleRemoveIcon();
                  }}
                >
                  Remove icon
                </button>
              </div>
            </div>
            <div className={styles.optionSection}>
              <label className={styles.optionLabel} htmlFor="page-options-cover">
                Upload cover
              </label>
              <div className={styles.optionRow}>
                <input
                  id="page-options-cover"
                  type="file"
                  accept="image/*"
                  className={styles.optionFile}
                  disabled={optionsPending}
                  onChange={(event) => handleCoverFile(event.currentTarget)}
                />
                <button
                  type="button"
                  className={styles.optionButton}
                  disabled={optionsPending}
                  onClick={() => {
                    void handleRemoveCover();
                  }}
                >
                  Remove cover
                </button>
              </div>
            </div>
            <div className={styles.optionSection}>
              <label className={styles.optionCheck}>
                <input
                  type="checkbox"
                  checked={options.fullWidth}
                  disabled={optionsPending}
                  onChange={(event) => {
                    void applyOptions({ fullWidth: event.currentTarget.checked });
                  }}
                />
                <span>Full width</span>
              </label>
              <label className={styles.optionCheck}>
                <input
                  type="checkbox"
                  checked={options.smallText}
                  disabled={optionsPending}
                  onChange={(event) => {
                    void applyOptions({ smallText: event.currentTarget.checked });
                  }}
                />
                <span>Small text</span>
              </label>
              <div className={styles.optionRow}>
                <label className={styles.optionLabel} htmlFor="page-options-font">
                  Font
                </label>
                <select
                  id="page-options-font"
                  className={styles.optionSelect}
                  value={options.font}
                  disabled={optionsPending}
                  onChange={(event) => {
                    const font = parsePageFont(event.currentTarget.value);
                    if (font !== null) {
                      void applyOptions({ font });
                    }
                  }}
                >
                  <option value="default">Default</option>
                  <option value="serif">Serif</option>
                  <option value="mono">Mono</option>
                </select>
              </div>
            </div>
            <div className={styles.optionSection}>
              <button
                type="button"
                className={styles.optionButton}
                aria-haspopup="dialog"
                disabled={isTrashed}
                onClick={openMoveDialog}
              >
                Move to…
              </button>
            </div>
          </div>
        )}
        {moveOpen && (
          <div className={styles.moveBackdrop}>
            <div
              className={styles.moveDialog}
              role="dialog"
              aria-modal="true"
              aria-label="Move page"
            >
              <h2 className={styles.moveHeading}>Move page</h2>
              {moveDialogError !== null && (
                <p className={styles.alert} role="alert">
                  {moveDialogError}
                </p>
              )}
              {moveTreeLoading ? (
                <p className={styles.status} role="status">
                  Loading pages…
                </p>
              ) : (
                <fieldset className={styles.moveDestinations} disabled={movePending}>
                  <legend className={styles.optionLabel}>Destination</legend>
                  {moveDestinations.map((destination) => (
                    <label
                      key={destination.key}
                      className={styles.moveOption}
                      data-depth={destination.depth}
                      style={{ paddingLeft: `${destination.depth * 16}px` }}
                    >
                      <input
                        type="radio"
                        name="move-destination"
                        value={destination.key}
                        checked={moveSelected === destination.key}
                        disabled={movePending}
                        onChange={() => setMoveSelected(destination.key)}
                      />
                      <span>{destination.title}</span>
                    </label>
                  ))}
                </fieldset>
              )}
              <div className={styles.moveActions}>
                <button
                  type="button"
                  className={styles.optionButton}
                  disabled={movePending || moveSelected === null || moveTreeLoading}
                  onClick={() => {
                    void handleMoveConfirm();
                  }}
                >
                  Move
                </button>
                <button
                  type="button"
                  className={styles.optionButton}
                  disabled={movePending}
                  onClick={closeMoveDialog}
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}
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
          {coverUploading && (
            <span className={styles.status} role="status">
              Uploading cover…
            </span>
          )}
          {saveError !== null && (
            <span className={styles.alert} role="alert">
              {saveError}
            </span>
          )}
          {optionsError !== null && (
            <span className={styles.alert} role="alert">
              {optionsError}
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
          className={contentClasses.join(" ")}
        >
          <ProductionEditor pageId={pageId} user={editorUser} breadcrumbText={breadcrumbText} />
        </section>
      )}
    </article>
  );
}
