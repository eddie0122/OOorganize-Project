import type { EditorBlock, EditorPartialBlock, editorSchema } from "@ooorganize/editor";

type Editor = typeof editorSchema.BlockNoteEditor;

const SCHEME_PREFIX = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const UNSAFE_OR_UNKNOWN_SCHEME = /^(?!(?:https?|mailto)$)/;
const SAFE_SCHEMES = new Set(["http", "https", "mailto"]);

/**
 * Returns a trimmed, safe href for links typed or pasted into the editor, or
 * `null` when the value must be rejected.
 *
 * Allows `http:`, `https:`, `mailto:` and same-origin relative references
 * (`/path`, `#fragment`, `?query`). Rejects empty values, control characters,
 * protocol-relative URLs (`//host`) and every other scheme, including
 * obfuscated forms of `javascript:`, `data:`, `vbscript:` and `file:`.
 */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function safeLinkHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || hasControlCharacter(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("//")) {
    return null;
  }

  const colon = trimmed.indexOf(":");
  const slash = trimmed.search(/[/?#]/);
  if (colon !== -1 && (slash === -1 || colon < slash)) {
    const candidate = trimmed.slice(0, colon).replace(/\s+/g, "").toLowerCase();
    if (!SAFE_SCHEMES.has(candidate) || !SCHEME_PREFIX.test(trimmed)) {
      return null;
    }
  }

  // Reject any scheme-like prefix even when whitespace or punctuation was used
  // to try to hide it from the browser's URL parser.
  const compact = trimmed.replace(/\s+/g, "").toLowerCase();
  const compactColon = compact.indexOf(":");
  const compactSlash = compact.search(/[/?#]/);
  if (compactColon !== -1 && (compactSlash === -1 || compactColon < compactSlash)) {
    const scheme = compact.slice(0, compactColon);
    if (!SAFE_SCHEMES.has(scheme) || UNSAFE_OR_UNKNOWN_SCHEME.test(scheme)) {
      return null;
    }
  }

  return trimmed;
}

/** `links.isValidLink` callback backed by {@link safeLinkHref}. */
export function isSafeLinkHref(href: string): boolean {
  return safeLinkHref(href) !== null;
}

export type TurnIntoTargetId =
  | "paragraph"
  | "heading-1"
  | "heading-2"
  | "heading-3"
  | "heading-4"
  | "bullet-list"
  | "numbered-list"
  | "to-do-list"
  | "toggle-list"
  | "quote"
  | "code"
  | "callout"
  | "equation";

export interface TurnIntoTarget {
  id: TurnIntoTargetId;
  label: string;
  type: string;
  props?: Readonly<Record<string, string | number | boolean>>;
}

/** Every block conversion offered by the accessible "Turn into" control. */
export const TURN_INTO_TARGETS: readonly TurnIntoTarget[] = [
  { id: "paragraph", label: "Paragraph", type: "paragraph" },
  { id: "heading-1", label: "Heading 1", type: "heading", props: { level: 1 } },
  { id: "heading-2", label: "Heading 2", type: "heading", props: { level: 2 } },
  { id: "heading-3", label: "Heading 3", type: "heading", props: { level: 3 } },
  { id: "heading-4", label: "Heading 4", type: "heading", props: { level: 4 } },
  { id: "bullet-list", label: "Bullet List", type: "bulletListItem" },
  { id: "numbered-list", label: "Numbered List", type: "numberedListItem" },
  { id: "to-do-list", label: "To-do List", type: "checkListItem" },
  { id: "toggle-list", label: "Toggle List", type: "toggleListItem" },
  { id: "quote", label: "Quote", type: "quote" },
  { id: "code", label: "Code Block", type: "codeBlock" },
  { id: "callout", label: "Callout", type: "callout", props: { icon: "💡" } },
  { id: "equation", label: "Equation", type: "equation" },
];

function isTargetSupported(editor: Editor, target: TurnIntoTarget): boolean {
  const blockSchema = editor.schema.blockSchema as Record<
    string,
    { propSchema?: Record<string, unknown> } | undefined
  >;
  const config = blockSchema[target.type];
  if (!config) {
    return false;
  }
  if (target.props) {
    const propSchema = config.propSchema ?? {};
    for (const key of Object.keys(target.props)) {
      if (!(key in propSchema)) {
        return false;
      }
    }
  }
  return true;
}

/** The turn-into targets supported by the given editor's schema. */
export function getTurnIntoItems(editor: Editor): TurnIntoTarget[] {
  return TURN_INTO_TARGETS.filter((target) => isTargetSupported(editor, target));
}

/**
 * Converts the block containing the text cursor to a turn-into target through
 * public BlockNote APIs. Preserves inline content and children where the
 * target block type supports them, and restores focus safely.
 */
export function turnIntoBlock(editor: Editor, targetId: string): EditorBlock | undefined {
  const target = TURN_INTO_TARGETS.find((candidate) => candidate.id === targetId);
  if (!target || !isTargetSupported(editor, target)) {
    return undefined;
  }

  let blockId: string;
  try {
    blockId = editor.getTextCursorPosition().block.id;
  } catch {
    return undefined;
  }

  const update: EditorPartialBlock = {
    type: target.type,
    ...(target.props ? { props: { ...target.props } } : {}),
  } as EditorPartialBlock;

  const converted = editor.updateBlock(blockId, update);
  try {
    editor.focus();
    editor.setTextCursorPosition(converted.id, "start");
  } catch {
    // Some converted blocks may not expose an inline text cursor.
  }
  return converted as EditorBlock;
}

export interface ParityPasteOptions {
  prioritizeMarkdownOverHTML?: boolean;
  plainTextAsMarkdown?: boolean;
}

/**
 * The minimal paste configuration we need on top of BlockNote 0.58 defaults:
 * HTML wins when the clipboard contains both HTML and plain-text Markdown,
 * while plain text is still parsed as Markdown when it is the only format.
 */
export const PARITY_PASTE_OPTIONS: ParityPasteOptions = {
  prioritizeMarkdownOverHTML: false,
};

export type ParityPasteContext = {
  defaultPasteHandler: (options?: ParityPasteOptions) => boolean | undefined;
};

/** Paste handler that delegates to BlockNote's default handler with HTML priority. */
export function parityPasteHandler(context: ParityPasteContext): boolean | undefined {
  return context.defaultPasteHandler({ ...PARITY_PASTE_OPTIONS });
}
