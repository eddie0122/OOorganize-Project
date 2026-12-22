/**
 * State hook for the sidebar page tree: gated on signed-in auth, loads the
 * tree abortably, subscribes to `/api/events` SSE metadata and exposes
 * safe create/move mutations with local apply plus coalesced resyncs.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type CreatePageInput,
  createPage as createPageRequest,
  fetchPageTree,
  type MovePageTarget,
  movePage as movePageRequest,
  PageApiError,
  type PageEventType,
  type PageSummary,
  type PageTreeNode,
  parsePageEvent,
} from "../api/pages.js";
import { applyPageSummary, findPageNode, removePageSubtree } from "./treeModel.js";

export type PageTreeStatus = "loading" | "ready" | "error";

export interface PageTreeController {
  readonly status: PageTreeStatus;
  readonly pages: PageTreeNode[];
  readonly loadError: string | null;
  readonly actionError: string | null;
  readonly pending: boolean;
  refresh(): void;
  clearActionError(): void;
  createPage(input?: CreatePageInput): Promise<PageSummary | null>;
  movePage(pageId: string, target: MovePageTarget): Promise<PageSummary | null>;
}

const FALLBACK_ERROR_MESSAGE = "Something went wrong. Please try again.";

function safeErrorMessage(error: unknown): string {
  return error instanceof PageApiError ? error.message : FALLBACK_ERROR_MESSAGE;
}

function isUncertainFailure(error: unknown): boolean {
  if (!(error instanceof PageApiError)) return true;
  if (error.kind === "network" || error.kind === "invalid-response") return true;
  return error.kind === "http" && (error.status ?? 0) >= 500;
}

export function usePageTree(enabled: boolean): PageTreeController {
  const [status, setStatus] = useState<PageTreeStatus>("loading");
  const [pages, setPagesState] = useState<PageTreeNode[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPendingState] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const enabledRef = useRef(enabled);
  const mountedRef = useRef(true);
  const statusRef = useRef<PageTreeStatus>("loading");
  const pagesRef = useRef<PageTreeNode[]>([]);
  const sequenceRef = useRef(0);
  const initialControllerRef = useRef<AbortController | null>(null);
  const backgroundControllerRef = useRef<AbortController | null>(null);
  const backgroundRunningRef = useRef(false);
  const backgroundQueuedRef = useRef(false);
  const startBackgroundRef = useRef<() => void>(() => {});
  const mutationControllerRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);

  const setStatusValue = useCallback((next: PageTreeStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const applyPages = useCallback((next: PageTreeNode[]) => {
    pagesRef.current = next;
    setPagesState(next);
  }, []);

  const abortBackground = useCallback(() => {
    backgroundControllerRef.current?.abort();
    backgroundControllerRef.current = null;
    backgroundQueuedRef.current = false;
  }, []);

  const invalidateCurrentFetch = useCallback(() => {
    sequenceRef.current += 1;
    initialControllerRef.current?.abort();
    initialControllerRef.current = null;
    backgroundControllerRef.current?.abort();
    backgroundControllerRef.current = null;
    backgroundQueuedRef.current = false;
  }, []);

  const startBackground = useCallback(() => {
    if (!enabledRef.current || !mountedRef.current) return;
    if (backgroundRunningRef.current) {
      backgroundQueuedRef.current = true;
      return;
    }
    backgroundRunningRef.current = true;
    void (async () => {
      try {
        while (enabledRef.current && mountedRef.current) {
          backgroundQueuedRef.current = false;
          const controller = new AbortController();
          backgroundControllerRef.current = controller;
          const seq = ++sequenceRef.current;
          initialControllerRef.current?.abort();
          initialControllerRef.current = null;
          try {
            const tree = await fetchPageTree(controller.signal);
            if (
              controller.signal.aborted ||
              seq !== sequenceRef.current ||
              !enabledRef.current ||
              !mountedRef.current
            ) {
              if (!backgroundQueuedRef.current) break;
              continue;
            }
            applyPages(tree);
            setStatusValue("ready");
            setLoadError(null);
          } catch (error) {
            if (
              controller.signal.aborted ||
              seq !== sequenceRef.current ||
              !enabledRef.current ||
              !mountedRef.current
            ) {
              if (!backgroundQueuedRef.current) break;
              continue;
            }
            if (statusRef.current === "ready") {
              setActionError(safeErrorMessage(error));
            } else {
              setStatusValue("error");
              setLoadError(safeErrorMessage(error));
            }
          } finally {
            if (backgroundControllerRef.current === controller) {
              backgroundControllerRef.current = null;
            }
          }
          if (!backgroundQueuedRef.current) break;
        }
      } finally {
        backgroundRunningRef.current = false;
        if (backgroundQueuedRef.current && enabledRef.current && mountedRef.current) {
          startBackgroundRef.current();
        }
      }
    })();
  }, [applyPages, setStatusValue]);

  // Keep refs in sync with the latest render values before load/SSE effects run.
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    startBackgroundRef.current = startBackground;
  }, [startBackground]);

  // Track mount state and abort everything on unmount without touching state.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      enabledRef.current = false;
      sequenceRef.current += 1;
      initialControllerRef.current?.abort();
      initialControllerRef.current = null;
      backgroundControllerRef.current?.abort();
      backgroundControllerRef.current = null;
      backgroundQueuedRef.current = false;
      mutationControllerRef.current?.abort();
      mutationControllerRef.current = null;
    };
  }, []);

  // Initial/Retry load, reset when disabled, and enable-time fetch.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshToken is read via its dependency position to retrigger the Retry load.
  useEffect(() => {
    enabledRef.current = enabled;
    if (!enabled) {
      sequenceRef.current += 1;
      initialControllerRef.current?.abort();
      initialControllerRef.current = null;
      abortBackground();
      mutationControllerRef.current?.abort();
      mutationControllerRef.current = null;
      busyRef.current = false;
      applyPages([]);
      setStatusValue("loading");
      setLoadError(null);
      setActionError(null);
      setPendingState(false);
      return;
    }

    const seq = ++sequenceRef.current;
    initialControllerRef.current?.abort();
    abortBackground();
    const controller = new AbortController();
    initialControllerRef.current = controller;
    setStatusValue("loading");
    setLoadError(null);
    setActionError(null);
    void (async () => {
      try {
        const tree = await fetchPageTree(controller.signal);
        if (
          controller.signal.aborted ||
          seq !== sequenceRef.current ||
          !enabledRef.current ||
          !mountedRef.current
        ) {
          return;
        }
        applyPages(tree);
        setStatusValue("ready");
      } catch (error) {
        if (
          controller.signal.aborted ||
          seq !== sequenceRef.current ||
          !enabledRef.current ||
          !mountedRef.current
        ) {
          return;
        }
        setStatusValue("error");
        setLoadError(safeErrorMessage(error));
      } finally {
        if (initialControllerRef.current === controller) {
          initialControllerRef.current = null;
        }
      }
    })();

    return () => {
      controller.abort();
      if (initialControllerRef.current === controller) {
        initialControllerRef.current = null;
      }
    };
  }, [enabled, refreshToken, abortBackground, applyPages, setStatusValue]);

  // SSE subscription: valid metadata events schedule a coalesced refresh or
  // remove trashed/deleted pages locally without a full reload.
  useEffect(() => {
    if (!enabled) return;
    if (typeof EventSource !== "function") return;
    let source: EventSource;
    try {
      source = new EventSource("/api/events");
    } catch {
      return;
    }
    let disposed = false;
    const onReady = () => {};
    const refreshListener = (eventType: PageEventType): ((event: Event) => void) => {
      return (event: Event) => {
        if (disposed || !enabledRef.current || !mountedRef.current) return;
        const data = (event as MessageEvent).data;
        const parsed = parsePageEvent(eventType, data);
        if (parsed === null) return;
        startBackground();
      };
    };
    const removalListener = (eventType: PageEventType): ((event: Event) => void) => {
      return (event: Event) => {
        if (disposed || !enabledRef.current || !mountedRef.current) return;
        const data = (event as MessageEvent).data;
        const parsed = parsePageEvent(eventType, data);
        if (parsed === null) return;
        if (
          statusRef.current !== "ready" ||
          findPageNode(pagesRef.current, parsed.page.id) === null
        ) {
          startBackground();
          return;
        }
        applyPages(removePageSubtree(pagesRef.current, parsed.page.id));
        setStatusValue("ready");
        setLoadError(null);
      };
    };
    const listeners: Array<readonly [string, (event: Event) => void]> = [
      ["ready", onReady],
      ["page.created", refreshListener("page.created")],
      ["page.updated", refreshListener("page.updated")],
      ["page.moved", refreshListener("page.moved")],
      ["page.trashed", removalListener("page.trashed")],
      ["page.restored", refreshListener("page.restored")],
      ["page.deleted", removalListener("page.deleted")],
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
  }, [enabled, startBackground, applyPages, setStatusValue]);

  const refresh = useCallback(() => {
    setRefreshToken((token) => token + 1);
  }, []);

  const clearActionError = useCallback(() => {
    setActionError(null);
  }, []);

  const createPage = useCallback(
    async (input: CreatePageInput = {}): Promise<PageSummary | null> => {
      if (busyRef.current || !enabledRef.current || !mountedRef.current) return null;
      busyRef.current = true;
      setPendingState(true);
      setActionError(null);
      invalidateCurrentFetch();
      const controller = new AbortController();
      mutationControllerRef.current = controller;
      try {
        const page = await createPageRequest(input, controller.signal);
        if (controller.signal.aborted || !enabledRef.current || !mountedRef.current) {
          return null;
        }
        const wasReady = statusRef.current === "ready";
        invalidateCurrentFetch();
        if (wasReady) {
          const result = applyPageSummary(pagesRef.current, page);
          if (result.applied) {
            applyPages(result.pages);
            setStatusValue("ready");
            setLoadError(null);
          } else {
            startBackground();
          }
        } else {
          startBackground();
        }
        return page;
      } catch (error) {
        if (controller.signal.aborted || !enabledRef.current || !mountedRef.current) {
          return null;
        }
        invalidateCurrentFetch();
        setActionError(safeErrorMessage(error));
        if (statusRef.current !== "ready" || isUncertainFailure(error)) {
          startBackground();
        }
        return null;
      } finally {
        if (mutationControllerRef.current === controller) {
          mutationControllerRef.current = null;
          busyRef.current = false;
          if (mountedRef.current) setPendingState(false);
        }
      }
    },
    [applyPages, invalidateCurrentFetch, setStatusValue, startBackground],
  );

  const movePage = useCallback(
    async (pageId: string, target: MovePageTarget): Promise<PageSummary | null> => {
      if (busyRef.current || !enabledRef.current || !mountedRef.current) return null;
      busyRef.current = true;
      setPendingState(true);
      setActionError(null);
      invalidateCurrentFetch();
      const controller = new AbortController();
      mutationControllerRef.current = controller;
      try {
        const page = await movePageRequest(pageId, target, controller.signal);
        if (controller.signal.aborted || !enabledRef.current || !mountedRef.current) {
          return null;
        }
        const wasReady = statusRef.current === "ready";
        invalidateCurrentFetch();
        if (wasReady) {
          const result = applyPageSummary(pagesRef.current, page);
          if (result.applied) {
            applyPages(result.pages);
            setStatusValue("ready");
            setLoadError(null);
          } else {
            startBackground();
          }
        } else {
          startBackground();
        }
        return page;
      } catch (error) {
        if (controller.signal.aborted || !enabledRef.current || !mountedRef.current) {
          return null;
        }
        invalidateCurrentFetch();
        setActionError(safeErrorMessage(error));
        startBackground();
        return null;
      } finally {
        if (mutationControllerRef.current === controller) {
          mutationControllerRef.current = null;
          busyRef.current = false;
          if (mountedRef.current) setPendingState(false);
        }
      }
    },
    [applyPages, invalidateCurrentFetch, setStatusValue, startBackground],
  );

  return {
    status,
    pages,
    loadError,
    actionError,
    pending,
    refresh,
    clearActionError,
    createPage,
    movePage,
  };
}
