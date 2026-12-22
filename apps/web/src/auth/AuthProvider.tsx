import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useInRouterContext, useLocation } from "react-router";
import { AuthApiError, fetchAuthStatus, fetchMe, type SessionInfo } from "../api/auth.js";

export type AuthState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "setup-required" }
  | { readonly status: "signed-out" }
  | { readonly status: "signed-in"; readonly session: SessionInfo };

export interface AuthContextValue {
  readonly state: AuthState;
  retry(): void;
  authenticated(session: SessionInfo): void;
  signedOut(): void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const UNEXPECTED_ERROR_MESSAGE = "Something went wrong while checking sign-in. Please try again.";

function errorMessage(error: unknown): string {
  return error instanceof AuthApiError ? error.message : UNEXPECTED_ERROR_MESSAGE;
}

function isPrototypePath(pathname: string): boolean {
  return pathname === "/prototype" || pathname.startsWith("/prototype/");
}

/**
 * Resolves the current auth state once on mount and again on retry. Only a
 * 401 from `/api/auth/me` counts as signed out; outages become a retryable
 * error state. The context value and actions are stable between renders.
 *
 * On `/prototype` and `/prototype/*` routes it makes no auth requests and
 * settles an unresolved loading/error state to signed out; resolved states
 * (including signed-in) are left untouched. Production routes probe normally.
 */
function AuthProviderCore({
  isPrototypeRoute,
  children,
}: {
  readonly isPrototypeRoute: boolean;
  readonly children: ReactNode;
}) {
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is a refetch trigger
  useEffect(() => {
    if (isPrototypeRoute) {
      setState((current) =>
        current.status === "loading" || current.status === "error"
          ? { status: "signed-out" }
          : current,
      );
      return;
    }

    const controller = new AbortController();
    setState({ status: "loading" });

    async function resolve(): Promise<void> {
      try {
        const status = await fetchAuthStatus(controller.signal);
        if (controller.signal.aborted) return;
        if (status.setupRequired) {
          setState({ status: "setup-required" });
          return;
        }
        const session = await fetchMe(controller.signal);
        if (controller.signal.aborted) return;
        setState(session === null ? { status: "signed-out" } : { status: "signed-in", session });
      } catch (error) {
        if (controller.signal.aborted) return;
        setState({ status: "error", message: errorMessage(error) });
      }
    }

    void resolve();
    return () => controller.abort();
  }, [attempt, isPrototypeRoute]);

  const retry = useCallback(() => {
    setAttempt((count) => count + 1);
  }, []);

  const authenticated = useCallback((session: SessionInfo) => {
    setState({ status: "signed-in", session });
  }, []);

  const signedOut = useCallback(() => {
    setState({ status: "signed-out" });
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ state, retry, authenticated, signedOut }),
    [state, retry, authenticated, signedOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

function RouterAwareAuthProvider({ children }: { readonly children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <AuthProviderCore isPrototypeRoute={isPrototypePath(pathname)}>{children}</AuthProviderCore>
  );
}

export function AuthProvider({ children }: { readonly children: ReactNode }) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <RouterAwareAuthProvider>{children}</RouterAwareAuthProvider>;
  }
  return <AuthProviderCore isPrototypeRoute={false}>{children}</AuthProviderCore>;
}

/** The auth context; throws when rendered outside an AuthProvider. */
export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) {
    throw new Error("useAuth must be used inside AuthProvider.");
  }
  return value;
}

/** The auth context or `null` outside an AuthProvider, for optional shell consumers. */
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}
