// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { fetchHealth } from "../src/api/health.js";
import { HomePage } from "../src/pages/HomePage.js";
import "./support.js";

const OK_BODY = { status: "ok", database: "ok", version: "0.0.0" };
const DB_ERROR_BODY = { status: "error", database: "unreachable", version: "0.0.0" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function htmlResponse(): Response {
  return new Response("<!doctype html><html><body>dev server</body></html>", { status: 200 });
}

type FetchAnswer = () => Response | Promise<Response>;

/**
 * Stubs `fetch` with an answer queue; extra calls repeat the last answer.
 * Returns the recorded calls so tests can assert the URL and the signal.
 */
function stubFetch(answers: FetchAnswer[]) {
  const calls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  let index = 0;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, signal: init?.signal });
    const next = index < answers.length ? index : answers.length - 1;
    index += 1;
    const answer = answers[next] ?? (() => jsonResponse(OK_BODY));
    return Promise.resolve(answer());
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

/** A fetch stub that never settles on its own; only an abort resolves it. */
function stubHangingFetch() {
  const calls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, signal: init?.signal });
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new Error("aborted"));
      });
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

describe("fetchHealth", () => {
  it("returns connected for a healthy 200 response", async () => {
    stubFetch([() => jsonResponse(OK_BODY)]);
    expect(await fetchHealth()).toBe("connected");
  });

  it("returns database-error for the 503 response", async () => {
    stubFetch([() => jsonResponse(DB_ERROR_BODY, 503)]);
    expect(await fetchHealth()).toBe("database-error");
  });

  it("returns unreachable on a network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    expect(await fetchHealth()).toBe("unreachable");
  });

  it("returns unreachable for an HTML 200 response from the dev server", async () => {
    stubFetch([htmlResponse]);
    expect(await fetchHealth()).toBe("unreachable");
  });

  it("returns unreachable for an unexpected JSON body", async () => {
    stubFetch([() => jsonResponse({ hello: "world" })]);
    expect(await fetchHealth()).toBe("unreachable");
  });

  it("times out after five seconds", async () => {
    stubHangingFetch();
    vi.useFakeTimers();
    const pending = fetchHealth();
    await vi.advanceTimersByTimeAsync(4999);
    // The request is still open just before the deadline.
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe("unreachable");
    // The timeout does not linger after the request settles.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops when the caller aborts", async () => {
    stubHangingFetch();
    const controller = new AbortController();
    const pending = fetchHealth(controller.signal);
    controller.abort();
    expect(await pending).toBe("unreachable");
  });
});

describe("home page status", () => {
  it("checks the server and then reports it connected", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );
    render(<HomePage />);
    expect(screen.getByRole("status").textContent).toBe("Checking server…");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    resolveFetch?.(jsonResponse(OK_BODY));
    expect(await screen.findByText("Server connected")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("reports the database error and offers Retry", async () => {
    stubFetch([() => jsonResponse(DB_ERROR_BODY, 503)]);
    render(<HomePage />);
    expect(
      await screen.findByText("Server is running, but the database is unreachable"),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  it("reports an unreachable server and offers Retry", async () => {
    stubFetch([htmlResponse]);
    render(<HomePage />);
    expect(await screen.findByText("Server not reachable")).toBeDefined();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  it("Retry restarts the request", async () => {
    const { calls, fetchMock } = stubFetch([
      () => jsonResponse(DB_ERROR_BODY, 503),
      () => jsonResponse(OK_BODY),
    ]);
    render(<HomePage />);
    expect(
      await screen.findByText("Server is running, but the database is unreachable"),
    ).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Server connected");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calls[1]?.url).toBe("/api/health");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("aborts the request on unmount", async () => {
    let capturedSignal: AbortSignal | null | undefined;
    let resolveFetch: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      }),
    );
    const view = render(<HomePage />);
    expect(capturedSignal?.aborted).toBe(false);
    view.unmount();
    expect(capturedSignal?.aborted).toBe(true);
    // Resolving after unmount must not throw.
    resolveFetch?.(jsonResponse(OK_BODY));
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });

  it("survives the StrictMode double mount", async () => {
    stubFetch([() => jsonResponse(OK_BODY), () => jsonResponse(OK_BODY)]);
    render(
      <StrictMode>
        <HomePage />
      </StrictMode>,
    );
    expect(await screen.findByText("Server connected")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
