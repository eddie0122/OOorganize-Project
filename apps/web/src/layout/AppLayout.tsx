import { useCallback, useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router";
import styles from "./AppLayout.module.css";
import { Sidebar } from "./Sidebar.js";
import { TopBar } from "./TopBar.js";

/** Viewports at or below this width treat the sidebar as an overlay. */
const MOBILE_QUERY = "(max-width: 767px)";
const SIDEBAR_STORAGE_KEY = "oo.sidebar";

/** Reads the remembered desktop sidebar state. Garbage falls back to expanded. */
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "collapsed";
  } catch {
    return false;
  }
}

/** Remembers the desktop sidebar state. Writes never crash. */
function writeCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "collapsed" : "expanded");
  } catch {
    // Blocked storage: the in-memory state still applies for this session.
  }
}

/**
 * The application shell: top bar, sidebar and the routed page. The desktop
 * sidebar collapses and the state is remembered in localStorage. Below 768 px
 * the sidebar starts closed and opens over the content with a backdrop;
 * Escape, a backdrop click and navigation close it without touching the
 * remembered desktop state.
 */
export function AppLayout() {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [isMobile, setIsMobile] = useState(() => window.matchMedia(MOBILE_QUERY).matches);
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();

  // Track whether the viewport is small enough for the overlay behaviour.
  // A width change also resets the overlay; on mobile the sidebar starts closed.
  useEffect(() => {
    const mediaQueryList = window.matchMedia(MOBILE_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      setIsMobile(event.matches);
      setMobileOpen(false);
    };
    mediaQueryList.addEventListener("change", onChange);
    return () => mediaQueryList.removeEventListener("change", onChange);
  }, []);

  // Any navigation closes the mobile overlay. Depending on the whole location
  // object also covers tapping the link for the page you are already on: that
  // navigation replaces the current entry and produces a new location.
  // biome-ignore lint/correctness/useExhaustiveDependencies: close on every location change
  useEffect(() => {
    setMobileOpen(false);
  }, [location]);

  const toggleSidebar = useCallback(() => {
    if (isMobile) {
      setMobileOpen((open) => !open);
      return;
    }
    setCollapsed((value) => {
      const next = !value;
      writeCollapsed(next);
      return next;
    });
  }, [isMobile]);

  // Ctrl+\ (Cmd+\ on macOS) toggles the sidebar. The check prefers event.code
  // so it also works on layouts where the key types something else (a Korean
  // keyboard types ₩). IME composition, held keys and AltGr (which reports
  // ctrlKey plus altKey) are ignored.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.altKey || event.repeat) return;
      if (event.code !== "Backslash" && event.key !== "\\") return;
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      toggleSidebar();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar]);

  // Escape closes the mobile overlay.
  useEffect(() => {
    if (!mobileOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setMobileOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileOpen]);

  const sidebarVisible = isMobile ? mobileOpen : !collapsed;

  return (
    <div className={styles.shell}>
      <TopBar sidebarOpen={sidebarVisible} onToggleSidebar={toggleSidebar} />
      <div className={styles.body}>
        {sidebarVisible && <Sidebar mobile={isMobile} />}
        {isMobile && mobileOpen && (
          // Decorative overlay: Escape and the toggle button cover the keyboard.
          <div
            className={styles.backdrop}
            onClick={() => setMobileOpen(false)}
            aria-hidden="true"
          />
        )}
        <main className={styles.content}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
