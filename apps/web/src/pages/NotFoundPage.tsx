import { Link } from "react-router";
import styles from "./NotFoundPage.module.css";

/** Shown for any path that does not match a route. */
export function NotFoundPage() {
  return (
    <div className={styles.notFound}>
      <h1 className={styles.heading}>Page not found</h1>
      <p className={styles.note}>This page does not exist or was moved.</p>
      <p>
        <Link to="/">Go to Home</Link>
      </p>
    </div>
  );
}
