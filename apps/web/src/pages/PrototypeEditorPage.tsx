import { installMergeRepair } from "@ooorganize/editor";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import * as Y from "yjs";
import { PageEditor } from "../editor/PageEditor.js";
import styles from "./PrototypeEditorPage.module.css";

/** Prototype route that exercises the shared editor schema on a local document. */
export default function PrototypeEditorPage() {
  const doc = useMemo(() => new Y.Doc(), []);
  const navigate = useNavigate();

  useEffect(() => installMergeRepair(doc), [doc]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function createPage(): Promise<void> {
    setCreating(true);
    setError(null);
    try {
      const response = await fetch("/api/prototype/pages", { method: "POST" });
      if (!response.ok) {
        throw new Error(`The page could not be created (${response.status}).`);
      }
      const body = (await response.json()) as { id?: unknown };
      if (typeof body.id !== "string") {
        throw new Error("The server did not return a page id.");
      }
      navigate(`/prototype/page/${body.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The page could not be created.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className={styles.page}>
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.button}
          onClick={() => void createPage()}
          disabled={creating}
        >
          New prototype page
        </button>
        {error !== null && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </div>
      <PageEditor doc={doc} />
    </div>
  );
}
