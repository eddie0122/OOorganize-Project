import { CollaborationExtension, type CollaborationOptions } from "@blocknote/core/yjs";
import "@blocknote/mantine/style.css";
import { BlockNoteView } from "@blocknote/mantine";
import {
  CreateLinkButton,
  FormattingToolbar,
  FormattingToolbarController,
  getFormattingToolbarItems,
  LinkToolbar,
  LinkToolbarController,
  type LinkToolbarProps,
  useBlockNoteEditor,
  useComponentsContext,
  useCreateBlockNote,
  useEditorState,
} from "@blocknote/react";
import { DOCUMENT_FRAGMENT, type EditorBlock, editorSchema } from "@ooorganize/editor";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";
import columnStyles from "./columns.module.css";
import { PagePickerDialog, UrlBlockDialog } from "./ExtraBlockDialogs.js";
import {
  getTurnIntoItems,
  isSafeLinkHref,
  parityPasteHandler,
  safeLinkHref,
  turnIntoBlock,
} from "./editorParity.js";
import { insertPageSelection, insertUrlBlock, syncTableOfContents } from "./extraBlockActions.js";
import styles from "./PageEditor.module.css";
import {
  EditorMentionMenu,
  EditorSlashMenu,
  type MentionPage,
  type SlashMenuOptions,
} from "./slashMenu.js";

type Editor = typeof editorSchema.BlockNoteEditor;
type Theme = "light" | "dark";
type EditorDialog =
  | { readonly kind: "page"; readonly mode: "link" | "child" }
  | { readonly kind: "url"; readonly target: "bookmark" | "embed" };

declare global {
  interface Window {
    __ooEditor?: { editor: Editor; doc: Y.Doc };
  }
}

export interface PageEditorUser {
  name: string;
  color: string;
}

export interface PageEditorProps {
  doc: Y.Doc;
  provider?: CollaborationOptions["provider"];
  user?: PageEditorUser;
  /**
   * Uploads a file and resolves to its URL. Read through a ref at upload time
   * so prop identity changes never recreate the editor/collaboration session;
   * omit it to keep BlockNote's default (no upload) behavior.
   */
  uploadFile?: (file: File) => Promise<string>;
  /**
   * Pages offered by the `@` mention menu and the page picker. Read through a
   * ref so prop changes never recreate the editor; omit it for dates-only
   * mentions and an empty page picker.
   */
  mentionPages?: readonly MentionPage[];
  /**
   * Current newline-separated page breadcrumb labels for the Breadcrumb slash
   * item. Read through a ref so prop changes never recreate the editor.
   */
  breadcrumbText?: string;
}

const DEFAULT_USER: PageEditorUser = { name: "Local user", color: "#3e6b8c" };
const LINK_ERROR = "Enter a safe http(s), mailto or relative link.";

function readTheme(): Theme {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function focusEditorSafely(editor: Editor): void {
  try {
    editor.focus();
  } catch {
    // The editor may be unmounted while a dialog closes.
  }
}

function findSingleColumnLists(blocks: EditorBlock[]): EditorBlock[] {
  const found: EditorBlock[] = [];
  const visit = (list: EditorBlock[]): void => {
    for (const block of list) {
      if (block.type === "columnList" && block.children.length === 1) {
        found.push(block);
      }
      visit(block.children as EditorBlock[]);
    }
  };
  visit(blocks);
  return found;
}

function isColumnBlockType(type: string | undefined): boolean {
  return type === "column" || type === "columnList";
}

function LinkIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.5 1.5" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.5-1.5" />
    </svg>
  );
}

function SafeLinkButton() {
  const editor = useBlockNoteEditor(editorSchema);
  const components = useComponentsContext();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
    }
  }, [open]);

  const selection = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      if (!current.isEditable) return null;
      const { selection: pmSelection } = current.prosemirrorState;
      if (pmSelection.empty) return null;
      const blocks = current.getSelection()?.blocks ?? [current.getTextCursorPosition().block];
      if (!blocks.some((block) => block.content !== undefined)) return null;
      return {
        url: current.getSelectedLinkUrl() ?? "",
        text: current.getSelectedText(),
      };
    },
  });

  useEffect(() => {
    if (!selection) {
      setOpen(false);
      setError(null);
    }
  }, [selection]);

  if (!selection) {
    return null;
  }

  function openForm(): void {
    setValue(selection?.url ?? "");
    setError(null);
    setOpen(true);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const href = safeLinkHref(value);
    if (!href) {
      setError(LINK_ERROR);
      return;
    }
    editor.createLink(href);
    editor.focus();
    setOpen(false);
    setError(null);
  }

  const Button = components?.FormattingToolbar.Button;

  return (
    <>
      {Button ? (
        <Button
          className="bn-toolbar-button"
          label="Create link"
          mainTooltip="Create link"
          icon={<LinkIcon />}
          onClick={openForm}
        />
      ) : (
        <button type="button" aria-label="Create link" onClick={openForm}>
          <LinkIcon />
        </button>
      )}
      {open && (
        <form className={styles.linkForm} onSubmit={submit}>
          <input
            className={styles.linkInput}
            type="text"
            inputMode="url"
            aria-label="Link URL"
            placeholder="Edit URL"
            ref={inputRef}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
            }}
          />
          <button className={styles.linkSubmit} type="submit">
            OK
          </button>
          <button
            className={styles.linkCancel}
            type="button"
            onClick={() => {
              setOpen(false);
              setError(null);
              editor.focus();
            }}
          >
            Cancel
          </button>
          {error !== null && (
            <span className={styles.linkError} role="alert">
              {error}
            </span>
          )}
        </form>
      )}
    </>
  );
}

function ParityFormattingToolbar() {
  const items = getFormattingToolbarItems().filter((item) => item.type !== CreateLinkButton);
  return (
    <FormattingToolbar>
      {items}
      <SafeLinkButton />
    </FormattingToolbar>
  );
}

function ParityLinkToolbar(props: LinkToolbarProps) {
  const editor = useBlockNoteEditor(editorSchema);
  const components = useComponentsContext();
  const { url, text, range, setToolbarOpen, setToolbarPositionFrozen } = props;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(url);
  const [error, setError] = useState<string | null>(null);
  const [lastUrl, setLastUrl] = useState(url);
  const inputRef = useRef<HTMLInputElement>(null);

  if (lastUrl !== url) {
    setLastUrl(url);
    setEditing(false);
    setValue(url);
    setError(null);
  }

  useEffect(() => {
    if (editing) {
      setToolbarPositionFrozen?.(true);
      inputRef.current?.focus();
    }
  }, [editing, setToolbarPositionFrozen]);

  function openEditor(): void {
    setValue(url);
    setError(null);
    setEditing(true);
  }

  function closeEditor(): void {
    setEditing(false);
    setError(null);
    setToolbarPositionFrozen?.(false);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const href = safeLinkHref(value);
    if (!href) {
      setError(LINK_ERROR);
      return;
    }
    editor.editLink(href, text, range.from);
    editor.focus();
    setEditing(false);
    setError(null);
    setToolbarPositionFrozen?.(false);
    setToolbarOpen?.(false);
  }

  const Button = components?.LinkToolbar.Button;
  const safeHref = safeLinkHref(url);

  return (
    <LinkToolbar {...props}>
      {Button ? (
        <>
          <Button
            className="bn-toolbar-button"
            label="Edit link"
            mainTooltip="Edit"
            onClick={openEditor}
          >
            Edit link
          </Button>
          {safeHref !== null && (
            <Button
              className="bn-toolbar-button"
              label="Open in new tab"
              mainTooltip="Open in new tab"
              icon={<LinkIcon />}
              onClick={() => window.open(safeHref, "_blank", "noopener,noreferrer")}
            />
          )}
          <Button
            className="bn-toolbar-button"
            label="Remove link"
            mainTooltip="Remove link"
            onClick={() => {
              editor.deleteLink(range.from);
              setToolbarOpen?.(false);
            }}
          >
            Remove link
          </Button>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={openEditor}
            onMouseDown={(event) => event.preventDefault()}
          >
            Edit link
          </button>
          <button
            type="button"
            onClick={() => {
              editor.deleteLink(range.from);
              setToolbarOpen?.(false);
            }}
          >
            Remove link
          </button>
        </>
      )}
      {editing && (
        <form className={styles.linkForm} onSubmit={submit}>
          <input
            className={styles.linkInput}
            type="text"
            inputMode="url"
            aria-label="Edit URL"
            placeholder="Edit URL"
            ref={inputRef}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
            }}
          />
          <button className={styles.linkSubmit} type="submit">
            OK
          </button>
          <button
            className={styles.linkCancel}
            type="button"
            onClick={() => {
              closeEditor();
              editor.focus();
            }}
          >
            Cancel
          </button>
          {error !== null && (
            <span className={styles.linkError} role="alert">
              {error}
            </span>
          )}
        </form>
      )}
    </LinkToolbar>
  );
}

function TurnIntoControl({ editor }: { editor: Editor }) {
  const items = useMemo(() => getTurnIntoItems(editor), [editor]);
  return (
    <label className={styles.turnInto}>
      <span className={styles.turnIntoLabel}>Turn into</span>
      <select
        className={styles.turnIntoSelect}
        aria-label="Turn into"
        defaultValue=""
        onChange={(event) => {
          const targetId = event.currentTarget.value;
          event.currentTarget.value = "";
          if (targetId) {
            turnIntoBlock(editor, targetId);
          }
        }}
      >
        <option value="">Turn into…</option>
        {items.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The BlockNote editor bound to one Y.Doc, following the app theme live. */
export function PageEditor({
  doc,
  provider,
  user,
  uploadFile,
  mentionPages,
  breadcrumbText,
}: PageEditorProps) {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [dialog, setDialog] = useState<EditorDialog | null>(null);
  const activeUser = user ?? DEFAULT_USER;
  const uploadFileRef = useRef(uploadFile);
  const mentionPagesRef = useRef<readonly MentionPage[]>(mentionPages ?? []);
  const breadcrumbTextRef = useRef(breadcrumbText ?? "");
  const openPagePicker = useCallback((mode: "link" | "child") => {
    setDialog({ kind: "page", mode });
  }, []);
  const openUrlDialog = useCallback((kind: "bookmark" | "embed") => {
    setDialog({ kind: "url", target: kind });
  }, []);
  const slashOptionsRef = useRef<SlashMenuOptions>({
    openPagePicker,
    openUrlDialog,
    breadcrumbText: breadcrumbTextRef.current,
  });

  useEffect(() => {
    uploadFileRef.current = uploadFile;
  }, [uploadFile]);

  useEffect(() => {
    mentionPagesRef.current = mentionPages ?? [];
  }, [mentionPages]);

  useEffect(() => {
    breadcrumbTextRef.current = breadcrumbText ?? "";
    slashOptionsRef.current = {
      openPagePicker,
      openUrlDialog,
      breadcrumbText: breadcrumbTextRef.current,
    };
  }, [breadcrumbText, openPagePicker, openUrlDialog]);

  const editor = useCreateBlockNote(
    {
      schema: editorSchema,
      extensions: [
        CollaborationExtension({
          fragment: doc.getXmlFragment(DOCUMENT_FRAGMENT),
          user: { name: activeUser.name, color: activeUser.color },
          ...(provider ? { provider } : {}),
        }),
      ],
      disableExtensions: ["history"],
      links: { isValidLink: isSafeLinkHref },
      pasteHandler: parityPasteHandler,
      ...(uploadFile
        ? {
            uploadFile: (file: File): Promise<string> => {
              const handler = uploadFileRef.current;
              return handler
                ? handler(file)
                : Promise.reject(new Error("Uploads are not available."));
            },
          }
        : {}),
    },
    [doc, provider],
  );

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readTheme()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    setTheme(readTheme());
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dissolving = false;
    const unsubscribe = editor.onChange((current, context) => {
      if (dissolving) {
        return;
      }
      const changes = context.getChanges();
      const touchesColumns = changes.some((change) => {
        const previous =
          change.type === "update" || change.type === "move" ? change.prevBlock : undefined;
        const currentParent = change.type === "move" ? change.currentParent : undefined;
        const prevParent = change.type === "move" ? change.prevParent : undefined;
        return (
          isColumnBlockType(change.block.type) ||
          isColumnBlockType(previous?.type) ||
          isColumnBlockType(currentParent?.type) ||
          isColumnBlockType(prevParent?.type)
        );
      });
      if (!touchesColumns) {
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = undefined;
        if (dissolving) return;
        const single = findSingleColumnLists(current.document as EditorBlock[])[0];
        if (!single) return;
        const remainingColumn = single.children[0];
        if (!remainingColumn) return;
        dissolving = true;
        try {
          current.replaceBlocks(
            [single.id],
            remainingColumn.children as Parameters<typeof current.replaceBlocks>[1],
          );
        } finally {
          dissolving = false;
        }
      }, 0);
    }, false);
    return () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      unsubscribe();
    };
  }, [editor]);

  useEffect(() => {
    syncTableOfContents(editor);
    const unsubscribe = editor.onChange((current) => {
      syncTableOfContents(current);
    });
    return unsubscribe;
  }, [editor]);

  useEffect(() => {
    if (!(import.meta.env.DEV || import.meta.env.VITE_E2E === "1")) {
      return;
    }
    window.__ooEditor = { editor, doc };
    return () => {
      if (window.__ooEditor?.editor === editor) {
        window.__ooEditor = undefined;
      }
    };
  }, [editor, doc]);

  return (
    <div className={`${styles.editor} ${columnStyles.columns}`}>
      <div className={styles.turnIntoRow}>
        <TurnIntoControl editor={editor} />
      </div>
      <BlockNoteView
        editor={editor}
        theme={theme}
        slashMenu={false}
        formattingToolbar={false}
        linkToolbar={false}
      >
        <EditorSlashMenu editor={editor} optionsRef={slashOptionsRef} />
        <EditorMentionMenu editor={editor} pagesRef={mentionPagesRef} />
        <FormattingToolbarController formattingToolbar={ParityFormattingToolbar} />
        <LinkToolbarController linkToolbar={ParityLinkToolbar} />
      </BlockNoteView>
      {dialog?.kind === "page" && (
        <PagePickerDialog
          mode={dialog.mode}
          pages={mentionPages ?? []}
          onSelect={(page) => {
            const mode = dialog.mode;
            setDialog(null);
            insertPageSelection(editor, mode, page);
            focusEditorSafely(editor);
          }}
          onClose={() => {
            setDialog(null);
            focusEditorSafely(editor);
          }}
        />
      )}
      {dialog?.kind === "url" && (
        <UrlBlockDialog
          kind={dialog.target}
          onSubmit={(values) => {
            const kind = dialog.target;
            setDialog(null);
            insertUrlBlock(editor, kind, values);
            focusEditorSafely(editor);
          }}
          onClose={() => {
            setDialog(null);
            focusEditorSafely(editor);
          }}
        />
      )}
    </div>
  );
}
