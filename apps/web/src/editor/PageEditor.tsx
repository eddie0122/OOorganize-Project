import { CollaborationExtension, type CollaborationOptions } from "@blocknote/core/yjs";
import "@blocknote/mantine/style.css";
import { BlockNoteView } from "@blocknote/mantine";
import { useCreateBlockNote } from "@blocknote/react";
import { DOCUMENT_FRAGMENT, editorSchema } from "@ooorganize/editor";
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

export interface PageEditorProps {
  doc: Y.Doc;
  provider?: CollaborationOptions["provider"];
}

function readTheme(): Theme {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/** The BlockNote editor bound to one Y.Doc, following the app theme live. */
export function PageEditor({ doc, provider }: PageEditorProps) {
  const [theme, setTheme] = useState<Theme>(readTheme);

  const editor = useCreateBlockNote(
    {
      schema: editorSchema,
      extensions: [
        CollaborationExtension({
          fragment: doc.getXmlFragment(DOCUMENT_FRAGMENT),
          user: { name: "Local user", color: "#3e6b8c" },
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
