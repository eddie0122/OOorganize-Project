/**
 * Accessible per-page favorite toggle. Initial state is loaded abortably from
 * the favorites list; toggling posts the next state and notifies listeners.
 */
import { useEffect, useRef, useState } from "react";
import { listFavorites, PageApiError, setFavorite } from "../api/pages.js";
import { notifyFavoritesChanged } from "./favorites.js";
import styles from "./PageNavigation.module.css";

const FALLBACK_ERROR = "Could not update favorites. Please try again.";

export function FavoriteButton({ pageId }: { readonly pageId: string }) {
  const [isFavorite, setIsFavorite] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const pendingRef = useRef(false);
  const epochRef = useRef(0);
  const loadControllerRef = useRef<AbortController | null>(null);
  const toggleControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const epoch = ++epochRef.current;
    const controller = new AbortController();
    loadControllerRef.current?.abort();
    loadControllerRef.current = controller;
    toggleControllerRef.current?.abort();
    toggleControllerRef.current = null;
    pendingRef.current = false;
    setIsFavorite(false);
    setLoading(true);
    setPending(false);
    setError(null);

    listFavorites(controller.signal)
      .then((favorites) => {
        if (controller.signal.aborted || epochRef.current !== epoch) return;
        if (!mountedRef.current) return;
        setIsFavorite(favorites.some((item) => item.id === pageId));
        setLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted || epochRef.current !== epoch) return;
        if (!mountedRef.current) return;
        setLoading(false);
      });

    return () => {
      controller.abort();
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
      toggleControllerRef.current?.abort();
      toggleControllerRef.current = null;
      pendingRef.current = false;
    };
  }, [pageId]);

  async function handleClick(): Promise<void> {
    if (loading || pending || pendingRef.current) return;
    const epoch = epochRef.current;
    const targetPageId = pageId;
    const controller = new AbortController();
    toggleControllerRef.current?.abort();
    toggleControllerRef.current = controller;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await setFavorite(targetPageId, !isFavorite, controller.signal);
      if (controller.signal.aborted || epochRef.current !== epoch) return;
      if (!mountedRef.current) return;
      setIsFavorite(result.favorite);
      notifyFavoritesChanged();
      setError(null);
    } catch (caught: unknown) {
      if (controller.signal.aborted || epochRef.current !== epoch) return;
      if (!mountedRef.current) return;
      setError(caught instanceof PageApiError ? caught.message : FALLBACK_ERROR);
    } finally {
      if (toggleControllerRef.current === controller) {
        toggleControllerRef.current = null;
        pendingRef.current = false;
        if (epochRef.current === epoch && mountedRef.current) {
          setPending(false);
        }
      }
    }
  }

  const buttonClasses = [styles.favoriteButton];
  if (isFavorite) buttonClasses.push(styles.favoriteButtonActive);

  return (
    <span className={styles.favoriteControl}>
      <button
        type="button"
        className={buttonClasses.join(" ")}
        aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
        aria-pressed={isFavorite}
        disabled={pending || loading}
        onClick={() => {
          void handleClick();
        }}
      >
        <span aria-hidden="true">{isFavorite ? "★" : "☆"}</span>
      </button>
      {error !== null && (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </span>
  );
}
