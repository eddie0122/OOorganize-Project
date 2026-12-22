import { safeHttpsUrl, safeHttpUrl } from "@ooorganize/editor";
import { type FormEvent, useEffect, useRef, useState } from "react";
import styles from "./PageEditor.module.css";
import type { MentionPage } from "./slashMenu.js";

export interface PagePickerDialogProps {
  mode: "link" | "child";
  pages: readonly MentionPage[];
  onSelect: (page: MentionPage) => void;
  onClose: () => void;
}

export interface UrlBlockDialogProps {
  kind: "bookmark" | "embed";
  onSubmit: (values: { url: string; title: string }) => void;
  onClose: () => void;
}

function normalizePages(pages: readonly MentionPage[]): MentionPage[] {
  if (!Array.isArray(pages)) {
    return [];
  }
  const entries: MentionPage[] = [];
  const seen = new Set<string>();
  for (const candidate of pages) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const id = (candidate as { id?: unknown }).id;
    if (typeof id !== "string" || id.trim().length === 0 || seen.has(id)) continue;
    seen.add(id);
    const rawTitle = (candidate as { title?: unknown }).title;
    const title = typeof rawTitle === "string" && rawTitle.length > 0 ? rawTitle : "Untitled";
    entries.push({ id, title });
  }
  return entries;
}

function useEscapeClose(onClose: () => void): void {
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);
}

/** Accessible page chooser for linking to or inserting a child page. */
export function PagePickerDialog({ mode, pages, onSelect, onClose }: PagePickerDialogProps) {
  const entries = normalizePages(pages);
  const firstPageRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  useEscapeClose(onClose);

  useEffect(() => {
    if (firstPageRef.current) {
      firstPageRef.current.focus();
      return;
    }
    if (cancelRef.current) {
      cancelRef.current.focus();
      return;
    }
    headingRef.current?.focus();
  }, []);

  return (
    <div className={styles.dialogBackdrop}>
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label={mode === "link" ? "Link to page" : "Child page"}
        onKeyDown={(event) => {
          event.stopPropagation();
        }}
      >
        <h2 ref={headingRef} tabIndex={-1} className={styles.dialogHeading}>
          {mode === "link" ? "Link to page" : "Child page"}
        </h2>
        {entries.length === 0 ? (
          <p className={styles.dialogEmpty}>No pages available</p>
        ) : (
          <fieldset className={styles.dialogList} aria-label="Pages">
            {entries.map((page, index) => (
              <button
                key={page.id}
                ref={index === 0 ? firstPageRef : undefined}
                type="button"
                className={styles.dialogOption}
                onClick={() => onSelect(page)}
              >
                {page.title}
              </button>
            ))}
          </fieldset>
        )}
        <div className={styles.dialogActions}>
          <button ref={cancelRef} type="button" className={styles.dialogCancel} onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

/** Accessible URL form for inserting a bookmark or embed block. */
export function UrlBlockDialog({ kind, onSubmit, onClose }: UrlBlockDialogProps) {
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);
  useEscapeClose(onClose);

  useEffect(() => {
    urlRef.current?.focus();
  }, []);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const safeUrl = kind === "bookmark" ? safeHttpUrl(url) : safeHttpsUrl(url);
    if (safeUrl === null) {
      setError(kind === "bookmark" ? "Enter a safe http(s) URL." : "Enter a safe https URL.");
      return;
    }
    setError(null);
    onSubmit({ url: safeUrl, title: kind === "bookmark" ? title.trim() : "" });
  }

  return (
    <div className={styles.dialogBackdrop}>
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label={kind === "bookmark" ? "Bookmark" : "Embed"}
        onKeyDown={(event) => {
          event.stopPropagation();
        }}
      >
        <h2 className={styles.dialogHeading}>{kind === "bookmark" ? "Bookmark" : "Embed"}</h2>
        <form className={styles.dialogForm} onSubmit={handleSubmit}>
          <label className={styles.dialogField}>
            <span className={styles.dialogLabel}>URL</span>
            <input
              ref={urlRef}
              className={styles.dialogInput}
              type="text"
              inputMode="url"
              aria-label="URL"
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
                setError(null);
              }}
            />
          </label>
          {kind === "bookmark" && (
            <label className={styles.dialogField}>
              <span className={styles.dialogLabel}>Title</span>
              <input
                className={styles.dialogInput}
                type="text"
                aria-label="Title"
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  setError(null);
                }}
              />
            </label>
          )}
          {error !== null && (
            <p className={styles.dialogError} role="alert">
              {error}
            </p>
          )}
          <div className={styles.dialogActions}>
            <button type="submit" className={styles.dialogSubmit}>
              Insert
            </button>
            <button type="button" className={styles.dialogCancel} onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
