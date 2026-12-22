import { type FormEvent, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { AuthApiError, setupOwner } from "../api/auth.js";
import { useAuth } from "./AuthProvider.js";
import styles from "./SetupPage.module.css";

const FALLBACK_ERROR = "Could not create the account. Please try again.";

/** First-run owner setup: creates the owner account and signs in. */
export function SetupPage() {
  const { authenticated, retry } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      controllerRef.current?.abort();
    },
    [],
  );

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      const session = await setupOwner({ email, name, password, workspaceName }, controller.signal);
      if (controller.signal.aborted) return;
      authenticated(session);
      navigate("/", { replace: true });
    } catch (caught) {
      if (controller.signal.aborted) return;
      const authError = caught instanceof AuthApiError ? caught : null;
      setError(authError?.message ?? FALLBACK_ERROR);
      if (authError?.status === 409) {
        retry();
      }
    } finally {
      if (!controller.signal.aborted) {
        setPending(false);
      }
    }
  }

  return (
    <main className={styles.page}>
      <div className={styles.card}>
        <h1 className={styles.heading}>Set up your workspace</h1>
        <p className={styles.lead}>Create the owner account for this workspace.</p>
        <form className={styles.form} onSubmit={(event) => void handleSubmit(event)}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="setup-email">
              Email
            </label>
            <input
              id="setup-email"
              className={styles.input}
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="setup-name">
              Name
            </label>
            <input
              id="setup-name"
              className={styles.input}
              type="text"
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="setup-password">
              Password
            </label>
            <input
              id="setup-password"
              className={styles.input}
              type="password"
              minLength={8}
              autoComplete="new-password"
              required
              aria-describedby="setup-password-hint"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <p id="setup-password-hint" className={styles.hint}>
              Password must be at least 8 characters.
            </p>
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="setup-workspace">
              Workspace name
            </label>
            <input
              id="setup-workspace"
              className={styles.input}
              type="text"
              placeholder="My workspace"
              value={workspaceName}
              onChange={(event) => setWorkspaceName(event.target.value)}
            />
          </div>
          {error !== null && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <button type="submit" className={styles.submit} disabled={pending}>
            {pending ? "Creating account…" : "Create owner account"}
          </button>
        </form>
      </div>
    </main>
  );
}
