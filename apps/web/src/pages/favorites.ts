/**
 * Defensive helpers for page favorites: canonical icon extraction mirrored
 * from page options, safe display labels and a window-safe change event.
 */
import { type PageSummary, pageTitleText } from "../api/pages.js";

export const FAVORITES_CHANGED_EVENT = "oo:favorites-changed";

const MAX_EMOJI_LENGTH = 32;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isAsciiControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return code <= 0x1f || code === 0x7f;
}

function stripAsciiControls(value: string): string {
  let result = "";
  for (const char of value) {
    if (!isAsciiControl(char)) result += char;
  }
  return result;
}

/**
 * Extracts a display emoji from a canonical `{ type: "emoji", emoji }` value.
 * Trims whitespace, strips ASCII control characters and requires 1..32 UTF-16
 * code units; legacy strings, arrays and wrong shapes return null.
 */
export function favoriteIconEmoji(icon: unknown): string | null {
  if (!isPlainRecord(icon)) return null;
  if (!Object.hasOwn(icon, "type") || icon.type !== "emoji") return null;
  if (!Object.hasOwn(icon, "emoji")) return null;
  const raw = icon.emoji;
  if (typeof raw !== "string") return null;
  const cleaned = stripAsciiControls(raw).trim();
  if (cleaned.length === 0 || cleaned.length > MAX_EMOJI_LENGTH) return null;
  return cleaned;
}

/** Returns the plain-text page label or "Untitled" when the title is empty. */
export function favoriteLabel(page: Pick<PageSummary, "title">): string {
  const text = pageTitleText(page.title);
  return text.length > 0 ? text : "Untitled";
}

/** Notifies listening components that the signed-in user's favorites changed. */
export function notifyFavoritesChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(FAVORITES_CHANGED_EVENT));
  } catch {
    // CustomEvent or dispatch unavailable: ignore.
  }
}
