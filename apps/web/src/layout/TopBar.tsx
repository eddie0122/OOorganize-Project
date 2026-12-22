import { useEffect, useRef, useState } from "react";
import { useLocation, useMatch, useNavigate } from "react-router";
import { AuthApiError, signOut as signOutRequest } from "../api/auth.js";
import { useOptionalAuth } from "../auth/AuthProvider.js";
import { MenuIcon } from "../icons.js";
import { ThemeControl } from "../theme/ThemeControl.js";
import styles from "./TopBar.module.css";

interface TopBarProps {
  /** Whether the sidebar is currently visible; drives aria-expanded. */
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
}

const FALLBACK_ERROR = "Could not sign out. Please try again.";

/** The top bar: sidebar toggle, the current page name, account controls and the theme control. */
export function TopBar({ sidebarOpen, onToggleSidebar }: TopBarProps) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const auth = useOptionalAuth();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  // Take the id from the router: it decodes safely (malformed escapes stay
  // raw) and matches case-insensitively, exactly like the page route.
  const pageMatch = useMatch("/p/:pageId");
  const pageName = pathname === "/" ? "Home" : (pageMatch?.params.pageId ?? "Not found");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleSignOut(): Promise<void> {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await signOutRequest();
      auth?.signedOut();
      if (!mountedRef.current) return;
      navigate("/sign-in", { replace: true });
    } catch (caught) {
      if (!mountedRef.current) return;
      setError((caught instanceof AuthApiError ? caught.message : null) ?? FALLBACK_ERROR);
    } finally {
      if (mountedRef.current) {
        setPending(false);
      }
    }
  }

  const session = auth?.state.status === "signed-in" ? auth.state.session : null;
  const displayName =
    session !== null
      ? session.user.name !== null && session.user.name.trim().length > 0
        ? session.user.name
        : session.user.email
      : null;

  return (
    <header className={styles.topBar}>
      <button
        type="button"
        className={styles.toggleButton}
        onClick={onToggleSidebar}
        aria-label={sidebarOpen ? "Close sidebar" : "Open sidebar"}
        aria-expanded={sidebarOpen}
        aria-controls={sidebarOpen ? "sidebar" : undefined}
      >
        <MenuIcon />
      </button>
      <span className={styles.pageName}>{pageName}</span>
      {session !== null && (
        <div className={styles.account}>
          <span className={styles.accountText}>
            <span className={styles.workspaceName}>{session.workspace.name}</span>
            <span className={styles.userName}>{displayName}</span>
          </span>
          <button
            type="button"
            className={styles.signOut}
            onClick={() => void handleSignOut()}
            disabled={pending}
          >
            {pending ? "Signing out…" : "Sign out"}
          </button>
          {error !== null && (
            <span className={styles.error} role="alert">
              {error}
            </span>
          )}
        </div>
      )}
      <ThemeControl />
    </header>
  );
}
