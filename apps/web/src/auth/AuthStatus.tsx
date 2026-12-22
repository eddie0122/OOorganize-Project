import { useAuth } from "./AuthProvider.js";
import styles from "./AuthStatus.module.css";

/** Full-page status shown while the auth state is loading. */
export function AuthLoadingView() {
  return (
    <div className={styles.page}>
      <p className={styles.status} role="status">
        Checking sign-in…
      </p>
    </div>
  );
}

/** Full-page retryable error shown when auth status cannot be loaded. */
export function AuthErrorView({ message }: { readonly message: string }) {
  const { retry } = useAuth();
  return (
    <div className={styles.page}>
      <div className={styles.panel}>
        <p className={styles.error} role="alert">
          {message}
        </p>
        <button type="button" className={styles.retry} onClick={retry}>
          Retry
        </button>
      </div>
    </div>
  );
}
