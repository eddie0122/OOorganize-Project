/**
 * Client for `GET /api/health`. The server does not exist yet; when it does it
 * answers 200 `{"status":"ok","database":"ok","version":"0.0.0"}` or 503
 * `{"status":"error","database":"unreachable","version":"0.0.0"}`. A body that
 * is not that JSON counts as `unreachable`, because the Vite dev server can
 * answer with HTML.
 */

export type HealthResult = "connected" | "database-error" | "unreachable";

const HEALTH_PATH = "/api/health";
const HEALTH_TIMEOUT_MS = 5000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseHealthBody(body: unknown): HealthResult {
  if (!isRecord(body)) {
    return "unreachable";
  }
  if (body.status === "ok" && body.database === "ok") {
    return "connected";
  }
  if (body.status === "error" && body.database === "unreachable") {
    return "database-error";
  }
  return "unreachable";
}

/**
 * Fetches the health endpoint. Never rejects: network errors, the 5 s timeout
 * and unexpected bodies (including the dev server's HTML page) are all
 * reported as `unreachable`.
 */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  const abortFromParent = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", abortFromParent, { once: true });
    }
  }
  try {
    const response = await fetch(HEALTH_PATH, { signal: controller.signal });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // Not JSON: the dev server answered with its HTML page, or the body is
      // truncated or malformed. Treat it as "not our server".
      return "unreachable";
    }
    return parseHealthBody(body);
  } catch {
    // Network error, timeout or abort.
    return "unreachable";
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", abortFromParent);
  }
}
