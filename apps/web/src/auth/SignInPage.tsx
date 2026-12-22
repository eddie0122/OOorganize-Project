import { type FormEvent, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { AuthApiError, signIn } from "../api/auth.js";
import { useAuth } from "./AuthProvider.js";
import styles from "./SignInPage.module.css";

const FALLBACK_ERROR = "Could not sign in. Please try again.";

interface SignInLocationState {
  readonly from?: unknown;
}

function safeReturnPath(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const { from } = state as SignInLocationState;
  if (typeof from !== "string" || !from.startsWith("/") || from.startsWith("//")) return null;
  if (from === "/sign-in" || from === "/setup") return null;
  return from;
}

/** Email and password sign-in for an existing account. */
export function SignInPage() {
  const { authenticated } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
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
      const session = await signIn({ email, password }, controller.signal);
      if (controller.signal.aborted) return;
      authenticated(session);
      navigate(safeReturnPath(location.state) ?? "/", { replace: true });
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError((caught instanceof AuthApiError ? caught.message : null) ?? FALLBACK_ERROR);
    } finally {
      if (!controller.signal.aborted) {
        setPending(false);
      }
    }
  }

  return (
    <main className={styles.page}>
      <div className={styles.card}>
        <h1 className={styles.heading}>Sign in</h1>
        <form className={styles.form} onSubmit={(event) => void handleSubmit(event)}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="sign-in-email">
              Email
            </label>
            <input
              id="sign-in-email"
              className={styles.input}
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="sign-in-password">
              Password
            </label>
            <input
              id="sign-in-password"
              className={styles.input}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          {error !== null && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <button type="submit" className={styles.submit} disabled={pending}>
            {pending ? "Signing in…" : "Sign in"}
          </button>
        </form>
      </div>
    </main>
  );
}
