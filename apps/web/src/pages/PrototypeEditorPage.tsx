import { useMemo } from "react";
import * as Y from "yjs";
import { PageEditor } from "../editor/PageEditor.js";
import styles from "./PrototypeEditorPage.module.css";

/** Prototype route that exercises the shared editor schema on a local document. */
export default function PrototypeEditorPage() {
  const doc = useMemo(() => new Y.Doc(), []);

  return (
    <div className={styles.page}>
      <PageEditor doc={doc} />
    </div>
  );
}
