/**
 * Locally remembered recently visited page ids. Only validated page id strings
 * are stored (never titles, tokens or other secrets); all storage access is
 * window-safe and swallows unavailable/quota/security errors.
 */

export const RECENT_PAGES_STORAGE_KEY = "oo.recent";
export const RECENT_PAGES_MAX = 10;
export const RECENT_PAGES_CHANGED_EVENT = "oo:recent-changed";

const MAX_PAGE_ID_LENGTH = 200;

function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizePageId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PAGE_ID_LENGTH) return null;
  if (hasAsciiControl(trimmed)) return null;
  return trimmed;
}

/** Reads the stored recent page ids defensively, deduped and capped at 10. */
export function readRecentPageIds(): string[] {
  if (typeof window === "undefined") return [];
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(RECENT_PAGES_STORAGE_KEY);
  } catch {
    return [];
  }
  if (typeof raw !== "string" || raw.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    const id = normalizePageId(entry);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
    if (result.length >= RECENT_PAGES_MAX) break;
  }
  return result;
}

/**
 * Prepends a validated page id to the recent list, deduping and capping at 10,
 * persists it under `oo.recent` and returns the computed list. Invalid ids or
 * unavailable storage leave the current list unchanged without throwing.
 */
export function recordRecentPage(pageId: string): string[] {
  const current = readRecentPageIds();
  const normalized = normalizePageId(pageId);
  if (normalized === null) return current;
  const next = [normalized, ...current.filter((id) => id !== normalized)].slice(
    0,
    RECENT_PAGES_MAX,
  );
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(RECENT_PAGES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage unavailable, full or blocked: keep the in-memory result.
    }
  }
  return next;
}

/** Notifies listening components that the recent page list changed. */
export function notifyRecentPagesChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(RECENT_PAGES_CHANGED_EVENT));
  } catch {
    // CustomEvent or dispatch unavailable: ignore.
  }
}
