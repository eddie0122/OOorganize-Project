import { useLocation, useMatch } from "react-router";
import { MenuIcon } from "../icons.js";
import { ThemeControl } from "../theme/ThemeControl.js";
import styles from "./TopBar.module.css";

interface TopBarProps {
  /** Whether the sidebar is currently visible; drives aria-expanded. */
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
}

/** The top bar: sidebar toggle, the current page name and the theme control. */
export function TopBar({ sidebarOpen, onToggleSidebar }: TopBarProps) {
  const { pathname } = useLocation();
  // Take the id from the router: it decodes safely (malformed escapes stay
  // raw) and matches case-insensitively, exactly like the page route.
  const pageMatch = useMatch("/p/:pageId");
  const pageName = pathname === "/" ? "Home" : (pageMatch?.params.pageId ?? "Not found");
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
      <ThemeControl />
    </header>
  );
}
