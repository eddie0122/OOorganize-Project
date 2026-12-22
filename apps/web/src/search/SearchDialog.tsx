// biome-ignore-all lint/a11y/noStaticElementInteractions: the backdrop and pointer-only option rows have keyboard alternatives inside the dialog
// biome-ignore-all lint/a11y/useKeyWithClickEvents: the backdrop and pointer-only option rows have keyboard alternatives inside the dialog
// biome-ignore-all lint/a11y/noNoninteractiveElementToInteractiveRole: the plan requires ul role=listbox with li role=option rows
import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { PageApiError, pageTitleText } from "../api/pages.js";
import { type SearchMatchKind, type SearchResult, searchPages } from "../api/search.js";
import styles from "./SearchDialog.module.css";

export interface SearchDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

type SearchStatus = "idle" | "loading" | "ready" | "error";

const DEBOUNCE_MS = 200;
const FALLBACK_ERROR_MESSAGE = "Could not search. Please try again.";

const KIND_LABELS: Record<SearchMatchKind, string> = {
  title: "Title",
  property: "Property",
  block: "Block",
};

function resultTitle(result: SearchResult): string {
  const text = pageTitleText(result.page.title);
  return text.length > 0 ? text : "Untitled";
}

/**
 * Modal workspace search dialog. Opens from the top bar trigger, Ctrl/Cmd+K or
 * Ctrl/Cmd+P, debounces queries for 200 ms, aborts stale requests and supports
 * Arrow/Enter keyboard navigation and Escape/backdrop closing.
 */
export function SearchDialog({ open, onClose }: SearchDialogProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const sequenceRef = useRef(0);

  // Reset state, capture the previous focus and move focus into the input on
  // open; restore focus and cancel pending work on close/unmount.
  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        setQuery("");
        setResults([]);
        setStatus("idle");
        setError(null);
        setActiveIndex(-1);
      }
      return;
    }
    wasOpenRef.current = true;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sequenceRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    controllerRef.current?.abort();
    controllerRef.current = null;
    setQuery("");
    setResults([]);
    setStatus("idle");
    setError(null);
    setActiveIndex(-1);
    inputRef.current?.focus();

    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      controllerRef.current?.abort();
      controllerRef.current = null;
      sequenceRef.current += 1;
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  }, [open]);

  // Debounced search: every query change cancels the pending timer and aborts
  // the previous request; only the latest sequence may update state.
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    controllerRef.current?.abort();
    controllerRef.current = null;
    const sequence = ++sequenceRef.current;
    if (trimmed.length === 0) {
      setResults([]);
      setStatus("idle");
      setError(null);
      setActiveIndex(-1);
      return;
    }
    let disposed = false;
    setResults([]);
    setStatus("loading");
    setError(null);
    setActiveIndex(-1);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (disposed) return;
      const controller = new AbortController();
      controllerRef.current = controller;
      searchPages(trimmed, { signal: controller.signal })
        .then((next) => {
          if (disposed || controller.signal.aborted || sequence !== sequenceRef.current) return;
          setResults(next);
          setStatus("ready");
          setError(null);
          setActiveIndex(-1);
        })
        .catch((caught: unknown) => {
          if (disposed || controller.signal.aborted || sequence !== sequenceRef.current) return;
          setResults([]);
          setStatus("error");
          setActiveIndex(-1);
          setError(caught instanceof PageApiError ? caught.message : FALLBACK_ERROR_MESSAGE);
        })
        .finally(() => {
          if (controllerRef.current === controller) {
            controllerRef.current = null;
          }
        });
    }, DEBOUNCE_MS);

    return () => {
      disposed = true;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [query, open]);

  // Re-focus the search input when the shortcut is pressed while already open.
  useEffect(() => {
    if (!open) return;
    function onShortcut(event: globalThis.KeyboardEvent) {
      if (event.isComposing || event.altKey || event.repeat) return;
      if (!event.ctrlKey && !event.metaKey) return;
      const key = event.key.toLowerCase();
      const isK = key === "k" || event.code === "KeyK";
      const isP = !event.shiftKey && (key === "p" || event.code === "KeyP");
      if (!isK && !isP) return;
      event.preventDefault();
      inputRef.current?.focus();
    }
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [open]);

  if (!open) return null;

  function selectResult(result: SearchResult): void {
    onClose();
    navigate(`/p/${encodeURIComponent(result.page.id)}`);
  }

  function handleBackdropClick(event: MouseEvent<HTMLDivElement>): void {
    if (event.target === event.currentTarget) onClose();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (results.length === 0) return;
      setActiveIndex((current) => (current < 0 ? 0 : (current + 1) % results.length));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (results.length === 0) return;
      setActiveIndex((current) => (current <= 0 ? results.length - 1 : current - 1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (results.length === 0) return;
      const index = activeIndex >= 0 && activeIndex < results.length ? activeIndex : 0;
      const target = results[index];
      if (target === undefined) return;
      selectResult(target);
    }
  }

  return (
    <div className={styles.backdrop} onClick={handleBackdropClick}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search pages"
        className={styles.dialog}
        onKeyDown={handleKeyDown}
      >
        <input
          ref={inputRef}
          type="text"
          className={styles.input}
          aria-label="Search pages"
          placeholder="Search pages…"
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {status === "loading" && (
          <p className={styles.status} role="status">
            Searching…
          </p>
        )}
        {status === "error" && error !== null && (
          <p className={styles.alert} role="alert">
            {error}
          </p>
        )}
        {status === "idle" && <p className={styles.hint}>Type to search pages.</p>}
        {status === "ready" && results.length === 0 && (
          <p className={styles.empty}>No pages match your search.</p>
        )}
        {results.length > 0 && (
          <ul role="listbox" aria-label="Search results" className={styles.results}>
            {results.map((result, index) => {
              const selected = index === activeIndex;
              return (
                <li
                  key={`${result.page.id}:${result.match.kind}:${result.match.blockId ?? ""}`}
                  id={`search-option-${index}`}
                  role="option"
                  aria-selected={selected}
                  tabIndex={-1}
                  className={selected ? `${styles.option} ${styles.activeOption}` : styles.option}
                  onClick={() => selectResult(result)}
                >
                  <span className={styles.optionHeader}>
                    <span className={styles.optionTitle}>{resultTitle(result)}</span>
                    <span className={styles.optionKind}>{KIND_LABELS[result.match.kind]}</span>
                  </span>
                  <span className={styles.optionSnippet}>{result.match.snippet}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
