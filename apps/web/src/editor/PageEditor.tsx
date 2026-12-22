import { CollaborationExtension, type CollaborationOptions } from "@blocknote/core/yjs";
import "@blocknote/mantine/style.css";
import { BlockNoteView } from "@blocknote/mantine";
import { useCreateBlockNote } from "@blocknote/react";
import { DOCUMENT_FRAGMENT, type EditorBlock, editorSchema } from "@ooorganize/editor";
import { useEffect, useState } from "react";
import type * as Y from "yjs";
import columnStyles from "./columns.module.css";
import styles from "./PageEditor.module.css";
import { EditorSlashMenu } from "./slashMenu.js";

type Editor = typeof editorSchema.BlockNoteEditor;
type Theme = "light" | "dark";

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
}

const DEFAULT_USER: PageEditorUser = { name: "Local user", color: "#3e6b8c" };

function readTheme(): Theme {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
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

/** The BlockNote editor bound to one Y.Doc, following the app theme live. */
export function PageEditor({ doc, provider, user }: PageEditorProps) {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const activeUser = user ?? DEFAULT_USER;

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
      <BlockNoteView editor={editor} theme={theme} slashMenu={false}>
        <EditorSlashMenu editor={editor} />
      </BlockNoteView>
    </div>
  );
}
