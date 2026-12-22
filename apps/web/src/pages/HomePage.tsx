import { useEffect, useState } from "react";
import { fetchHealth, type HealthResult } from "../api/health.js";
import { OwnerAccountSection } from "../auth/OwnerAccountSection.js";
import styles from "./HomePage.module.css";

type HealthState = HealthResult | "checking";

const STATUS_TEXT: Record<HealthState, string> = {
  checking: "Checking server…",
  connected: "Server connected",
  "database-error": "Server is running, but the database is unreachable",
  unreachable: "Server not reachable",
};

/** The home page: a heading plus the live server health from /api/health. */
export function HomePage() {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<HealthState>("checking");

  // Every attempt (including Retry) restarts the request; unmount aborts it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is a refetch trigger
  useEffect(() => {
    const controller = new AbortController();
    setStatus("checking");
    fetchHealth(controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setStatus(result);
      }
    });
    return () => controller.abort();
  }, [attempt]);

  const canRetry = status === "database-error" || status === "unreachable";

  return (
    <div className={styles.home}>
      <h1 className={styles.heading}>Home</h1>
      <p className={styles.status} role="status">
        {STATUS_TEXT[status]}
      </p>
      {canRetry && (
        <button
          type="button"
          className={styles.retry}
          onClick={() => setAttempt((count) => count + 1)}
        >
          Retry
        </button>
      )}
      <OwnerAccountSection />
    </div>
  );
}
