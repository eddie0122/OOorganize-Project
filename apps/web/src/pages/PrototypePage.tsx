import { WebSocketStatus } from "@hocuspocus/provider";
import { canonicalUuid, installMergeRepair } from "@ooorganize/editor";
import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router";
import * as Y from "yjs";
import { PageEditor } from "../editor/PageEditor.js";
import { PageProvider } from "../live/PageProvider.js";
import styles from "./PrototypePage.module.css";

type Phase = "connecting" | "connected" | "reconnecting" | "not-found";

const PHASE_TEXT: Record<Phase, string> = {
  connecting: "Connecting…",
  connected: "Connected",
  reconnecting: "Reconnecting",
  "not-found": "Page not found",
};

interface LiveSession {
  doc: Y.Doc;
  provider: PageProvider;
}

/** Live prototype page: syncs one Y.Doc with the server and mounts the editor after the first sync. */
export default function PrototypePage() {
  const { pageId = "" } = useParams();
  const documentName = canonicalUuid(pageId) ?? pageId;
  const [phase, setPhase] = useState<Phase>("connecting");
  const [session, setSession] = useState<LiveSession | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPhase("connecting");
    setSession(null);

    const doc = new Y.Doc();
    const stopMergeRepair = installMergeRepair(doc);
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${window.location.host}/collab`;
    const provider = new PageProvider({ name: documentName, document: doc, url });
    let merged = false;

    const onSynced = ({ state }: { state: boolean }) => {
      if (cancelled || !state) {
        return;
      }
      merged = true;
      setPhase("connected");
      setSession((current) => current ?? { doc, provider });
    };
    const onStatus = ({ status }: { status: WebSocketStatus }) => {
      if (cancelled) {
        return;
      }
      if (!merged) {
        setPhase("connecting");
      } else if (status !== WebSocketStatus.Connected) {
        setPhase("reconnecting");
      }
    };
    const onClose = () => {
      if (!cancelled && merged) {
        setPhase("reconnecting");
      }
    };
    const onAuthenticationFailed = () => {
      if (cancelled) {
        return;
      }
      provider.configuration.websocketProvider.disconnect();
      setSession(null);
      setPhase("not-found");
    };

    provider.on("synced", onSynced);
    provider.on("status", onStatus);
    provider.on("close", onClose);
    provider.on("authenticationFailed", onAuthenticationFailed);

    return () => {
      cancelled = true;
      provider.off("synced", onSynced);
      provider.off("status", onStatus);
      provider.off("close", onClose);
      provider.off("authenticationFailed", onAuthenticationFailed);
      stopMergeRepair();
      provider.destroy();
      doc.destroy();
    };
  }, [documentName]);

  const collaborationProvider = useMemo(
    () =>
      session?.provider.awareness != null ? { awareness: session.provider.awareness } : undefined,
    [session],
  );

  return (
    <div className={styles.page}>
      <p className={styles.status} role="status">
        {PHASE_TEXT[phase]}
      </p>
      {phase === "not-found" && <h1 className={styles.heading}>Page not found</h1>}
      {session && <PageEditor doc={session.doc} provider={collaborationProvider} />}
    </div>
  );
}
