import { useState } from "react";
import { NavLink } from "react-router";
import { useOptionalAuth } from "../auth/AuthProvider.js";
import { HomeIcon, TrashIcon } from "../icons.js";
import { PageTreeSection, type PageTreeState } from "../tree/PageTree.js";
import styles from "./Sidebar.module.css";
import { SidebarCollections } from "./SidebarCollections.js";

interface SidebarProps {
  /** True when the sidebar renders as an overlay above the content. */
  mobile: boolean;
}

/** The navigation sidebar: app name, workspace name, Home link and the pages section. */
export function Sidebar({ mobile }: SidebarProps) {
  const auth = useOptionalAuth();
  const signedIn = auth?.state.status === "signed-in";
  const workspaceName =
    auth?.state.status === "signed-in" ? auth.state.session.workspace.name : null;
  const [treeState, setTreeState] = useState<PageTreeState>({
    pages: [],
    status: "loading",
  });

  return (
    <aside
      id="sidebar"
      className={mobile ? `${styles.sidebar} ${styles.overlay}` : styles.sidebar}
      aria-label="Sidebar"
    >
      <div className={styles.brand}>
        <span className={styles.appName}>OOorganize</span>
        {workspaceName !== null && <span className={styles.workspaceName}>{workspaceName}</span>}
      </div>
      <nav className={styles.nav} aria-label="Main">
        <NavLink
          to="/"
          end
          className={({ isActive }) =>
            isActive ? `${styles.link} ${styles.activeLink}` : styles.link
          }
        >
          <HomeIcon />
          <span>Home</span>
        </NavLink>
      </nav>
      <SidebarCollections
        enabled={signedIn}
        treePages={treeState.pages}
        treeStatus={treeState.status}
      />
      <section className={styles.section} aria-label="Pages">
        <PageTreeSection enabled={signedIn} onTreeStateChange={setTreeState} />
      </section>
      <nav className={styles.nav} aria-label="Trash">
        <NavLink
          to="/trash"
          end
          className={({ isActive }) =>
            isActive ? `${styles.link} ${styles.activeLink}` : styles.link
          }
        >
          <TrashIcon />
          <span>Trash</span>
        </NavLink>
      </nav>
    </aside>
  );
}
