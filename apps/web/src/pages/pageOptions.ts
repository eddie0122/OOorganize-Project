/**
 * Defensive helpers for the SQL-backed page appearance options. Stored icon,
 * cover and option values are untrusted JSON: only canonical shapes are
 * accepted, malformed values render nothing or safe defaults, and cover URLs
 * are limited to same-origin `/api/files/...` paths.
 */

export type PageFont = "default" | "serif" | "mono";

export interface PageOptions {
  readonly fullWidth: boolean;
  readonly smallText: boolean;
  readonly font: PageFont;
}

export interface PageOptionsPatch {
  readonly fullWidth?: boolean;
  readonly smallText?: boolean;
  readonly font?: PageFont;
}

export interface PageIcon {
  readonly type: "emoji";
  readonly emoji: string;
}

export interface PageCover {
  readonly type: "file";
  readonly fileId: string;
  readonly url: string;
}

const MAX_EMOJI_LENGTH = 32;
const MAX_COVER_URL_LENGTH = 2048;
const COVER_PATH_PREFIX = "/api/files/";
const SAFE_COVER_SEGMENT = /^(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9\-._~!*'()])+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(value, key);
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

function hasWhitespaceOrControl(value: string): boolean {
  for (const char of value) {
    if (isAsciiControl(char) || /\s/.test(char)) return true;
  }
  return false;
}

/**
 * Extracts a display emoji from a canonical `{ type: "emoji", emoji }` value.
 * Trims whitespace, strips ASCII control characters and requires 1..32 UTF-16
 * code units; anything else (legacy strings, arrays, wrong shapes) is rejected.
 */
export function pageIconEmoji(icon: unknown): string | null {
  if (!isRecord(icon)) return null;
  if (!hasOwn(icon, "type") || icon.type !== "emoji") return null;
  if (!hasOwn(icon, "emoji")) return null;
  const raw = icon.emoji;
  if (typeof raw !== "string") return null;
  const cleaned = stripAsciiControls(raw).trim();
  if (cleaned.length === 0 || cleaned.length > MAX_EMOJI_LENGTH) return null;
  return cleaned;
}

function validCoverSegment(segment: string): boolean {
  if (segment.length === 0) return false;
  if (segment === "." || segment === "..") return false;
  if (!SAFE_COVER_SEGMENT.test(segment)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return false;
  }
  if (decoded === "." || decoded === "..") return false;
  if (decoded.includes("/") || decoded.includes("\\")) return false;
  if (hasWhitespaceOrControl(decoded)) return false;
  return true;
}

/**
 * Validates a canonical `{ type: "file", fileId, url }` cover and returns only
 * safe same-origin `/api/files/...` URLs. External schemes, protocol-relative
 * paths, queries/fragments, traversal segments, control characters and
 * oversized values are rejected.
 */
export function pageCoverUrl(cover: unknown): string | null {
  if (!isRecord(cover)) return null;
  if (!hasOwn(cover, "type") || cover.type !== "file") return null;
  if (!hasOwn(cover, "fileId") || typeof cover.fileId !== "string") return null;
  if (cover.fileId.trim().length === 0) return null;
  if (!hasOwn(cover, "url") || typeof cover.url !== "string") return null;
  const url = cover.url;
  if (url.length === 0 || url.length > MAX_COVER_URL_LENGTH) return null;
  if (!url.startsWith(COVER_PATH_PREFIX)) return null;
  if (url.includes("\\") || url.includes("?") || url.includes("#")) return null;
  if (hasWhitespaceOrControl(url)) return null;
  const rest = url.slice(COVER_PATH_PREFIX.length);
  if (rest.length === 0) return null;
  const segments = rest.split("/");
  if (!segments.every((segment) => validCoverSegment(segment))) return null;
  return url;
}

/**
 * Reads page appearance options from untrusted page properties, falling back
 * to safe defaults (`false`/`false`/`"default"`) for missing or malformed
 * values. Only own properties are inspected.
 */
export function readPageOptions(properties: unknown): PageOptions {
  if (!isRecord(properties)) {
    return { fullWidth: false, smallText: false, font: "default" };
  }
  const fullWidth = hasOwn(properties, "fullWidth") && properties.fullWidth === true;
  const smallText = hasOwn(properties, "smallText") && properties.smallText === true;
  const storedFont = hasOwn(properties, "font") ? properties.font : undefined;
  const font: PageFont = storedFont === "serif" || storedFont === "mono" ? storedFont : "default";
  return { fullWidth, smallText, font };
}

/**
 * Immutably merges a typed options patch into a shallow copy of the stored
 * properties, preserving unrelated keys and nested values exactly and writing
 * normalized `fullWidth`/`smallText`/`font` keys.
 */
export function mergePageOptions(
  properties: unknown,
  patch: PageOptionsPatch,
): Record<string, unknown> {
  const base: Record<string, unknown> = isRecord(properties) ? { ...properties } : {};
  const current = readPageOptions(properties);
  let fullWidth = current.fullWidth;
  let smallText = current.smallText;
  let font = current.font;
  if (isRecord(patch)) {
    if (hasOwn(patch, "fullWidth") && typeof patch.fullWidth === "boolean") {
      fullWidth = patch.fullWidth;
    }
    if (hasOwn(patch, "smallText") && typeof patch.smallText === "boolean") {
      smallText = patch.smallText;
    }
    if (
      hasOwn(patch, "font") &&
      (patch.font === "default" || patch.font === "serif" || patch.font === "mono")
    ) {
      font = patch.font;
    }
  }
  base.fullWidth = fullWidth;
  base.smallText = smallText;
  base.font = font;
  return base;
}
