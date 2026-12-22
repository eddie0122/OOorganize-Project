import { type FormEvent, useEffect, useRef, useState } from "react";
import { AuthApiError, createAccount } from "../api/auth.js";
import { useOptionalAuth } from "./AuthProvider.js";
import styles from "./OwnerAccountSection.module.css";

const FALLBACK_ERROR = "Could not create the account. Please try again.";

/**
 * Owner-only convenience form for creating a member account. Visibility is UX
 * only; the server still enforces permission. Hidden for members, signed-out
 * visitors and renders without a provider.
 */
export function OwnerAccountSection() {
  const auth = useOptionalAuth();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<string | null>(null);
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
    setStatus(null);
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      const created = await createAccount({ email, name, password }, controller.signal);
      if (controller.signal.aborted) return;
      setStatus(`Account created for ${created.user.email}`);
      setEmail("");
      setName("");
      setPassword("");
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError((caught instanceof AuthApiError ? caught.message : null) ?? FALLBACK_ERROR);
    } finally {
      if (!controller.signal.aborted) {
        setPending(false);
      }
    }
  }

  if (
    auth === null ||
    auth.state.status !== "signed-in" ||
    auth.state.session.membership.role !== "owner"
  ) {
    return null;
  }

  return (
    <section className={styles.section} aria-labelledby="create-member-heading">
      <h2 id="create-member-heading" className={styles.heading}>
        Create member account
      </h2>
      <form className={styles.form} onSubmit={(event) => void handleSubmit(event)}>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="member-email">
            Email
          </label>
          <input
            id="member-email"
            className={styles.input}
            type="email"
            autoComplete="off"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="member-name">
            Name
          </label>
          <input
            id="member-name"
            className={styles.input}
            type="text"
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="member-password">
            Password
          </label>
          <input
            id="member-password"
            className={styles.input}
            type="password"
            minLength={8}
            autoComplete="new-password"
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
        {status !== null && (
          <p className={styles.status} role="status">
            {status}
          </p>
        )}
        <button type="submit" className={styles.submit} disabled={pending}>
          {pending ? "Creating account…" : "Create account"}
        </button>
      </form>
    </section>
  );
}
