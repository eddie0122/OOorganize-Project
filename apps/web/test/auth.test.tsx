// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import {
  AuthApiError,
  createAccount,
  fetchAuthStatus,
  fetchMe,
  setupOwner,
  signIn,
  signOut,
} from "../src/api/auth.js";
import { AuthProvider, useOptionalAuth } from "../src/auth/AuthProvider.js";
import {
  DARK_QUERY,
  MOBILE_QUERY,
  stubAppFetch,
  stubJsonResponse,
  stubMatchMedia,
  TEST_OWNER_SESSION,
} from "./support.js";

// Keep the auth routing tests away from BlockNote and websocket internals.
vi.mock("../src/pages/PrototypeEditorPage.js", () => ({
  default: () => <p>Prototype editor</p>,
}));
vi.mock("../src/pages/PrototypePage.js", () => ({
  default: () => <p>Prototype page</p>,
}));

const OWNER_EMAIL = "owner@example.com";
const OWNER_PASSWORD = "correct horse battery";
const MEMBER_PASSWORD = "member-password";

function renderApp(initialEntries: string[] = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

function change(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function authErrorBody(status: number, code: string, message: string) {
  return {
    object: "error",
    status,
    code,
    message,
    request_id: "test",
  };
}

function expectNoStoredSecrets(): void {
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
  expect(document.cookie).not.toContain("oo_session");
}

function authProbeCalls(stub: ReturnType<typeof stubAppFetch>) {
  return stub.calls.filter(
    (candidate) => candidate.path === "/api/auth/status" || candidate.path === "/api/auth/me",
  );
}

function OutsideRouterProbe() {
  const auth = useOptionalAuth();
  return <p data-testid="auth-status">{auth?.state.status ?? "none"}</p>;
}

beforeEach(() => {
  stubMatchMedia({ [MOBILE_QUERY]: false, [DARK_QUERY]: false });
});

describe("first-run setup", () => {
  it("creates the owner, signs in, and stores no secrets", async () => {
    const stub = stubAppFetch({
      setupRequired: true,
      session: null,
      overrides: {
        "POST /api/auth/setup": () => stubJsonResponse(TEST_OWNER_SESSION, 201),
      },
    });
    renderApp(["/"]);
    expect(
      await screen.findByRole("heading", { name: "Set up your workspace", level: 1 }),
    ).toBeDefined();
    expect(screen.queryByRole("banner")).toBeNull();

    change("Email", OWNER_EMAIL);
    change("Name", "Olivia Owner");
    change("Password", OWNER_PASSWORD);
    change("Workspace name", "Test Workspace");
    fireEvent.click(screen.getByRole("button", { name: "Create owner account" }));

    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(await screen.findByText("Server connected")).toBeDefined();

    const call = stub.calls.find((candidate) => candidate.path === "/api/auth/setup");
    expect(call).toBeDefined();
    expect(call?.method).toBe("POST");
    expect(call?.body).toEqual({
      email: OWNER_EMAIL,
      name: "Olivia Owner",
      password: OWNER_PASSWORD,
      workspaceName: "Test Workspace",
    });
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.credentials).toBe("same-origin");
    expectNoStoredSecrets();
  });

  it("omits blank optional setup fields from the request body", async () => {
    const stub = stubAppFetch({
      setupRequired: true,
      session: null,
      overrides: {
        "POST /api/auth/setup": () => stubJsonResponse(TEST_OWNER_SESSION, 201),
      },
    });
    renderApp(["/setup"]);
    await screen.findByRole("heading", { name: "Set up your workspace", level: 1 });
    change("Email", OWNER_EMAIL);
    change("Password", OWNER_PASSWORD);
    change("Name", "   ");
    change("Workspace name", "  ");
    fireEvent.click(screen.getByRole("button", { name: "Create owner account" }));
    await screen.findByRole("heading", { name: "Home", level: 1 });

    const call = stub.calls.find((candidate) => candidate.path === "/api/auth/setup");
    expect(call?.body).toEqual({ email: OWNER_EMAIL, password: OWNER_PASSWORD });
  });

  it("retries into sign-in when setup was already completed", async () => {
    const stub = stubAppFetch({
      setupRequired: true,
      session: null,
      overrides: {
        "POST /api/auth/setup": () => {
          stub.setSetupRequired(false);
          return stubJsonResponse(
            authErrorBody(409, "conflict_error", "Setup has already been completed."),
            409,
          );
        },
      },
    });
    renderApp(["/"]);
    await screen.findByRole("heading", { name: "Set up your workspace", level: 1 });
    change("Email", OWNER_EMAIL);
    change("Password", OWNER_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Create owner account" }));

    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();
    const statusCalls = stub.calls.filter((candidate) => candidate.path === "/api/auth/status");
    expect(statusCalls.length).toBeGreaterThanOrEqual(2);
  });
});

describe("sign-in", () => {
  it("signs in from /sign-in and lands on Home without storing secrets", async () => {
    const stub = stubAppFetch({
      setupRequired: false,
      session: null,
      overrides: {
        "POST /api/auth/sign-in": () => stubJsonResponse(TEST_OWNER_SESSION),
      },
    });
    renderApp(["/"]);
    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();
    expect(screen.queryByRole("banner")).toBeNull();

    change("Email", OWNER_EMAIL);
    change("Password", OWNER_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    const call = stub.calls.find((candidate) => candidate.path === "/api/auth/sign-in");
    expect(call?.method).toBe("POST");
    expect(call?.body).toEqual({ email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.credentials).toBe("same-origin");
    expectNoStoredSecrets();
  });

  it("shows the generic 401 message and stays on /sign-in", async () => {
    const stub = stubAppFetch({
      setupRequired: false,
      session: null,
      overrides: {
        "POST /api/auth/sign-in": () =>
          stubJsonResponse(authErrorBody(401, "unauthorized", "Invalid email or password."), 401),
      },
    });
    renderApp(["/sign-in"]);
    await screen.findByRole("heading", { name: "Sign in", level: 1 });
    change("Email", OWNER_EMAIL);
    change("Password", "wrong-password");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Invalid email or password.");
    expect(screen.getByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Home", level: 1 })).toBeNull();
    expect(stub.calls.some((candidate) => candidate.path === "/api/auth/sign-in")).toBe(true);
    expectNoStoredSecrets();
  });

  it("shows a safe message when the server cannot be reached", async () => {
    stubAppFetch({
      setupRequired: false,
      session: null,
      overrides: {
        "POST /api/auth/sign-in": () => {
          throw new TypeError("Failed to fetch");
        },
      },
    });
    renderApp(["/sign-in"]);
    await screen.findByRole("heading", { name: "Sign in", level: 1 });
    change("Email", OWNER_EMAIL);
    change("Password", OWNER_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Could not reach the server. Check your connection and try again.",
    );
    expect(alert.textContent).not.toContain("Failed to fetch");
  });
});

describe("auth guards", () => {
  it.each(["/", "/p/abc-123"])("redirects signed-out %s to /sign-in", async (entry) => {
    stubAppFetch({ setupRequired: false, session: null });
    renderApp([entry]);
    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();
  });

  it.each(["/", "/p/abc-123"])("redirects setup-required %s to /setup", async (entry) => {
    stubAppFetch({ setupRequired: true, session: null });
    renderApp([entry]);
    expect(
      await screen.findByRole("heading", { name: "Set up your workspace", level: 1 }),
    ).toBeDefined();
  });

  it("redirects setup-required /sign-in to /setup", async () => {
    stubAppFetch({ setupRequired: true, session: null });
    renderApp(["/sign-in"]);
    expect(
      await screen.findByRole("heading", { name: "Set up your workspace", level: 1 }),
    ).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Sign in", level: 1 })).toBeNull();
  });

  it("redirects setup-complete signed-out /setup to /sign-in", async () => {
    stubAppFetch({ setupRequired: false, session: null });
    renderApp(["/setup"]);
    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();
  });

  it.each(["/sign-in", "/setup"])("redirects signed-in visitors away from %s", async (entry) => {
    stubAppFetch();
    renderApp([entry]);
    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
  });

  it.each([
    ["/prototype/editor", "Prototype editor"],
    ["/prototype/page/abc", "Prototype page"],
  ])("keeps %s unguarded when signed out without probing auth", async (entry, expectedText) => {
    const stub = stubAppFetch({ setupRequired: false, session: null });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderApp([entry]);
      expect(await screen.findByText(expectedText)).toBeDefined();
      expect(screen.getByRole("banner")).toBeDefined();
      expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "Set up your workspace" })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(authProbeCalls(stub)).toHaveLength(0);
      expect(stub.eventSources).toHaveLength(0);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("resumes auth probing on production routes after leaving a prototype route", async () => {
    const stub = stubAppFetch({ setupRequired: false, session: null });
    renderApp(["/prototype/editor"]);
    expect(await screen.findByText("Prototype editor")).toBeDefined();
    expect(authProbeCalls(stub)).toHaveLength(0);

    fireEvent.click(screen.getByRole("link", { name: "Home" }));
    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();
    await waitFor(() =>
      expect(stub.calls.some((candidate) => candidate.path === "/api/auth/status")).toBe(true),
    );
    expect(stub.calls.some((candidate) => candidate.path === "/api/auth/me")).toBe(true);
  });

  it("keeps a signed-in state when navigating into a prototype route", async () => {
    const stub = stubAppFetch();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Link to="/prototype/editor">Open prototype</Link>
        <App />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(authProbeCalls(stub)).toHaveLength(2);

    fireEvent.click(screen.getByRole("link", { name: "Open prototype" }));
    expect(await screen.findByText("Prototype editor")).toBeDefined();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeDefined();
    expect(screen.getAllByText("Test Workspace").length).toBeGreaterThan(0);
    expect(screen.queryByRole("alert")).toBeNull();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(authProbeCalls(stub)).toHaveLength(2);
  });

  it("probes auth normally when AuthProvider renders outside a Router", async () => {
    const stub = stubAppFetch();
    render(
      <AuthProvider>
        <OutsideRouterProbe />
      </AuthProvider>,
    );
    expect(await screen.findByText("signed-in")).toBeDefined();
    expect(stub.calls.some((candidate) => candidate.path === "/api/auth/status")).toBe(true);
    expect(stub.calls.some((candidate) => candidate.path === "/api/auth/me")).toBe(true);
  });
});

describe("sign-out", () => {
  it("shows user and workspace info, signs out, and returns to /sign-in", async () => {
    const stub = stubAppFetch();
    renderApp(["/"]);
    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(screen.getAllByText("Test Workspace").length).toBeGreaterThan(0);
    expect(screen.getByText("Olivia Owner")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeDefined();

    const call = stub.calls.find((candidate) => candidate.path === "/api/auth/sign-out");
    expect(call?.method).toBe("POST");
    expect(call?.credentials).toBe("same-origin");
    expect(call?.headers.authorization).toBeUndefined();
    expectNoStoredSecrets();
  });

  it("shows an alert and stays signed in when sign-out fails", async () => {
    stubAppFetch({
      overrides: {
        "POST /api/auth/sign-out": () =>
          stubJsonResponse(
            authErrorBody(500, "internal_server_error", "Something went wrong."),
            500,
          ),
      },
    });
    renderApp(["/"]);
    await screen.findByRole("heading", { name: "Home", level: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Something went wrong.");
    expect(screen.getByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeDefined();
  });
});

describe("member accounts", () => {
  it("lets an owner create a member account", async () => {
    const created = {
      user: {
        id: "user-member",
        email: "member@example.com",
        name: "Mia Member",
        avatarUrl: null,
      },
      membership: { workspaceId: "workspace-test", role: "member" },
    };
    const stub = stubAppFetch({
      overrides: {
        "POST /api/auth/accounts": () => stubJsonResponse(created, 201),
      },
    });
    renderApp(["/"]);
    expect(await screen.findByRole("heading", { name: "Create member account" })).toBeDefined();
    change("Email", "member@example.com");
    change("Name", "Mia Member");
    change("Password", MEMBER_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByText("Account created for member@example.com")).toBeDefined();
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("");

    const call = stub.calls.find((candidate) => candidate.path === "/api/auth/accounts");
    expect(call?.method).toBe("POST");
    expect(call?.body).toEqual({
      email: "member@example.com",
      name: "Mia Member",
      password: MEMBER_PASSWORD,
    });
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.credentials).toBe("same-origin");
    expectNoStoredSecrets();
  });

  it("hides the member account form from members", async () => {
    stubAppFetch({
      session: {
        ...TEST_OWNER_SESSION,
        membership: { workspaceId: "workspace-test", role: "member" },
      },
    });
    renderApp(["/"]);
    await screen.findByRole("heading", { name: "Home", level: 1 });
    expect(screen.queryByRole("heading", { name: "Create member account" })).toBeNull();
  });

  it.each([
    [403, "restricted_resource", "You do not have permission to perform this action."],
    [409, "conflict_error", "An account with this email already exists."],
    [400, "validation_error", "Invalid request body."],
  ])("shows the server error for account creation (%i)", async (status, code, message) => {
    stubAppFetch({
      overrides: {
        "POST /api/auth/accounts": () =>
          stubJsonResponse(authErrorBody(status, code, message), status),
      },
    });
    renderApp(["/"]);
    await screen.findByRole("heading", { name: "Create member account" });
    change("Email", "member@example.com");
    change("Password", MEMBER_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(screen.queryByText(/Account created for/)).toBeNull();
  });

  it("shows a safe network error for account creation", async () => {
    stubAppFetch({
      overrides: {
        "POST /api/auth/accounts": () => {
          throw new TypeError("socket hang up");
        },
      },
    });
    renderApp(["/"]);
    await screen.findByRole("heading", { name: "Create member account" });
    change("Email", "member@example.com");
    change("Password", MEMBER_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Could not reach the server. Check your connection and try again.",
    );
    expect(alert.textContent).not.toContain("socket");
  });
});

describe("auth failures and retry", () => {
  it("shows a safe error with Retry and recovers on retry", async () => {
    let fail = true;
    const stub = stubAppFetch({
      overrides: {
        "GET /api/auth/status": () => {
          if (fail) {
            throw new TypeError("Failed to fetch");
          }
          return stubJsonResponse({ setupRequired: false });
        },
      },
    });
    renderApp(["/"]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Could not reach the server. Check your connection and try again.",
    );
    expect(alert.textContent).not.toContain("Failed to fetch");

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Home", level: 1 })).toBeDefined();
    expect(stub.calls.filter((candidate) => candidate.path === "/api/auth/status").length).toBe(2);
  });

  it("treats a non-JSON auth response as an error, not signed-out", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/auth/me": () => new Response("<html>oops</html>", { status: 200 }),
      },
    });
    renderApp(["/"]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The server returned an unexpected response.");
    expect(screen.queryByRole("heading", { name: "Sign in", level: 1 })).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  it("aborts auth requests on unmount without updating state", async () => {
    let capturedSignal: AbortSignal | null | undefined;
    stubAppFetch({
      overrides: {
        "GET /api/auth/status": (call) => {
          capturedSignal = call.signal;
          return new Promise<Response>((_resolve, reject) => {
            call.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
      },
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const view = renderApp(["/"]);
      await waitFor(() => expect(capturedSignal).toBeDefined());
      expect(capturedSignal?.aborted).toBe(false);
      view.unmount();
      expect(capturedSignal?.aborted).toBe(true);
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("auth API client", () => {
  it("returns null from fetchMe only on 401 and sends same-origin credentials", async () => {
    const stub = stubAppFetch({ session: null });
    expect(await fetchMe()).toBeNull();
    expect(stub.calls[0]?.path).toBe("/api/auth/me");
    expect(stub.calls[0]?.credentials).toBe("same-origin");
    expect(stub.calls[0]?.headers.authorization).toBeUndefined();
  });

  it("throws typed safe errors from fetchMe for 5xx, network and invalid responses", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/auth/me": () =>
          stubJsonResponse(
            authErrorBody(500, "internal_server_error", "Something went wrong."),
            500,
          ),
      },
    });
    await expect(fetchMe()).rejects.toMatchObject({
      name: "AuthApiError",
      kind: "http",
      status: 500,
      code: "internal_server_error",
      message: "Something went wrong.",
    });

    stubAppFetch({
      overrides: {
        "GET /api/auth/me": () => {
          throw new TypeError("offline");
        },
      },
    });
    const networkError = await fetchMe().catch((caught: unknown) => caught);
    expect(networkError).toBeInstanceOf(AuthApiError);
    expect(networkError).toMatchObject({ kind: "network", status: null });
    expect((networkError as AuthApiError).message).not.toContain("offline");

    stubAppFetch({
      overrides: {
        "GET /api/auth/me": () => new Response("not-json", { status: 200 }),
      },
    });
    await expect(fetchMe()).rejects.toMatchObject({ kind: "invalid-response" });

    stubAppFetch({
      overrides: {
        "GET /api/auth/me": () => stubJsonResponse({ hello: "world" }),
      },
    });
    await expect(fetchMe()).rejects.toMatchObject({ kind: "invalid-response" });
  });

  it("validates auth status shapes and uses safe fallbacks for non-JSON errors", async () => {
    stubAppFetch({
      overrides: {
        "GET /api/auth/status": () => stubJsonResponse({ setupRequired: "yes" }),
      },
    });
    await expect(fetchAuthStatus()).rejects.toMatchObject({ kind: "invalid-response" });

    stubAppFetch({
      overrides: {
        "GET /api/auth/status": () => new Response("oops", { status: 500 }),
      },
    });
    await expect(fetchAuthStatus()).rejects.toMatchObject({
      kind: "http",
      status: 500,
      code: "http_error",
      message: "The request failed with status 500.",
    });
  });

  it("sends every auth request with same-origin credentials and JSON POST bodies", async () => {
    const stub = stubAppFetch({
      overrides: {
        "POST /api/auth/setup": () => stubJsonResponse(TEST_OWNER_SESSION, 201),
        "POST /api/auth/sign-in": () => stubJsonResponse(TEST_OWNER_SESSION),
        "POST /api/auth/accounts": () =>
          stubJsonResponse(
            { user: TEST_OWNER_SESSION.user, membership: TEST_OWNER_SESSION.membership },
            201,
          ),
        "POST /api/auth/sign-out": () => stubJsonResponse({ ok: true }),
      },
    });
    await fetchAuthStatus();
    await setupOwner({ email: OWNER_EMAIL, password: OWNER_PASSWORD });
    await signIn({ email: OWNER_EMAIL, password: OWNER_PASSWORD });
    await createAccount({ email: "member@example.com", password: MEMBER_PASSWORD });
    await signOut();

    expect(stub.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /api/auth/status",
      "POST /api/auth/setup",
      "POST /api/auth/sign-in",
      "POST /api/auth/accounts",
      "POST /api/auth/sign-out",
    ]);
    for (const call of stub.calls) {
      expect(call.credentials).toBe("same-origin");
      expect(call.headers.authorization).toBeUndefined();
      if (call.method === "POST") {
        expect(call.headers["content-type"]).toBe("application/json");
      }
    }
    expect(stub.calls[1]?.body).toEqual({ email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(stub.calls[2]?.body).toEqual({ email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(stub.calls[3]?.body).toEqual({
      email: "member@example.com",
      password: MEMBER_PASSWORD,
    });
  });
});
