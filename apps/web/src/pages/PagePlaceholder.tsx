import { useParams } from "react-router";
import styles from "./PagePlaceholder.module.css";

/** Stands in for the page editor until it is built. */
export function PagePlaceholder() {
  const { pageId } = useParams();
  const id = pageId ?? "";
  return (
    <div className={styles.page}>
      <h1 className={styles.heading}>Page {id}</h1>
      <p className={styles.note}>The editor is not built yet.</p>
    </div>
  );
}
