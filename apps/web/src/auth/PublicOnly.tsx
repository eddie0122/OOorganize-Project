import { Navigate, Outlet } from "react-router";
import { useAuth } from "./AuthProvider.js";
import { AuthErrorView, AuthLoadingView } from "./AuthStatus.js";

export type PublicOnlyMode = "setup" | "sign-in";

interface PublicOnlyProps {
  /** Which public auth page this wrapper guards. */
  readonly mode: PublicOnlyMode;
}

/**
 * Guards `/setup` and `/sign-in`: signed-in users go home, setup-required
 * users belong on `/setup`, and completed-setup signed-out users belong on
 * `/sign-in`.
 */
export function PublicOnly({ mode }: PublicOnlyProps) {
  const { state } = useAuth();

  if (state.status === "loading") return <AuthLoadingView />;
  if (state.status === "error") return <AuthErrorView message={state.message} />;
  if (state.status === "signed-in") return <Navigate to="/" replace />;
  if (state.status === "setup-required") {
    return mode === "setup" ? <Outlet /> : <Navigate to="/setup" replace />;
  }
  return mode === "sign-in" ? <Outlet /> : <Navigate to="/sign-in" replace />;
}
