import { Navigate, Outlet, useLocation } from "react-router";
import { useAuth } from "./AuthProvider.js";
import { AuthErrorView, AuthLoadingView } from "./AuthStatus.js";

/**
 * Guards the production shell routes. Setup-required visitors go to `/setup`,
 * signed-out visitors go to `/sign-in` with the intended in-app path kept in
 * router location state only.
 */
export function RequireAuth() {
  const { state } = useAuth();
  const location = useLocation();

  if (state.status === "loading") return <AuthLoadingView />;
  if (state.status === "error") return <AuthErrorView message={state.message} />;
  if (state.status === "setup-required") return <Navigate to="/setup" replace />;
  if (state.status === "signed-out") {
    return (
      <Navigate to="/sign-in" replace state={{ from: `${location.pathname}${location.search}` }} />
    );
  }
  return <Outlet />;
}
