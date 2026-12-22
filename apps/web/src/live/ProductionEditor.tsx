import { WebSocketStatus } from "@hocuspocus/provider";
import { canonicalUuid, installMergeRepair } from "@ooorganize/editor";
import { useCallback, useEffect, useMemo, useState } from "react";
import * as Y from "yjs";
import type { AuthUser } from "../api/auth.js";
import { FileApiError, fileUrl, uploadFileForPage } from "../api/files.js";
import { PageEditor, type PageEditorUser } from "../editor/PageEditor.js";
import { PageProvider } from "./PageProvider.js";
import styles from "./ProductionEditor.module.css";

export type ProductionEditorPhase = "connecting" | "connected" | "reconnecting" | "failed";

type FailureKind = "auth" | "connection";

export interface ProductionEditorProps {
  pageId: string;
  user: PageEditorUser;
}

interface LiveSession {
  doc: Y.Doc;
  provider: PageProvider;
}

interface LiveState {
  key: string;
  phase: ProductionEditorPhase;
  failure: FailureKind | null;
  session: LiveSession | null;
}

const USER_COLORS = [
  "#3e6b8c",
  "#b45309",
  "#7c3aed",
  "#0f766e",
  "#be123c",
  "#2563eb",
  "#4d7c0f",
  "#c2410c",
] as const;

const STATUS_TEXT: Record<Exclude<ProductionEditorPhase, "failed">, string> = {
  connecting: "Connecting…",
  connected: "Connected",
  reconnecting: "Reconnecting…",
};

const AUTH_FAILURE_MESSAGE = "You do not have access to this page, or it no longer exists.";
const CONNECTION_FAILURE_MESSAGE =
  "Could not connect to the live editor. Check your connection and try again.";
const UPLOAD_FAILURE_MESSAGE = "Could not upload this file. Please try again.";

function nonEmptyText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function hashText(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Derives a safe display name and deterministic palette color from the signed-in user. */
export function editorUserFromAuth(user: AuthUser | null): PageEditorUser {
  const name = nonEmptyText(user?.name) ?? nonEmptyText(user?.email) ?? "User";
  const colorKey =
    nonEmptyText(user?.id) ?? nonEmptyText(user?.email) ?? nonEmptyText(user?.name) ?? "local-user";
  const color = USER_COLORS[hashText(colorKey) % USER_COLORS.length] ?? USER_COLORS[0];
  return { name, color };
}

/** Same-origin WebSocket URL for the collaborative document endpoint. */
export function collabUrl(protocol: string, host: string): string {
  return `${protocol === "https:" ? "wss:" : "ws:"}//${host}/collab`;
}

/** Stable Yjs document name for a route page id. */
export function collabDocumentName(pageId: string): string {
  return canonicalUuid(pageId) ?? pageId;
}

const INITIAL_STATE: Omit<LiveState, "key"> = {
  phase: "connecting",
  failure: null,
  session: null,
};

/**
 * Authenticated production live editor host. Creates a Y.Doc and PageProvider
 * per page id and attempt, mounts PageEditor only after the first sync, keeps
 * the editor mounted across reconnects and exposes a retryable safe failure.
 */
export function ProductionEditor({ pageId, user }: ProductionEditorProps) {
  const [attempt, setAttempt] = useState(0);
  const currentKey = `${pageId}\u0000${attempt}`;
  const [live, setLive] = useState<LiveState>({ key: currentKey, ...INITIAL_STATE });
  const uploadFile = useCallback(
    async (file: File): Promise<string> => {
      try {
        const uploaded = await uploadFileForPage(file, pageId);
        return fileUrl(uploaded.id);
      } catch (caught) {
        if (caught instanceof FileApiError) {
          throw caught;
        }
        throw new Error(UPLOAD_FAILURE_MESSAGE);
      }
    },
    [pageId],
  );

  useEffect(() => {
    let cancelled = false;
    let failed = false;
    let merged = false;
    setLive({ key: currentKey, ...INITIAL_STATE });

    const doc = new Y.Doc();
    const stopMergeRepair = installMergeRepair(doc);
    let provider: PageProvider;
    try {
      provider = new PageProvider({
        name: collabDocumentName(pageId),
        document: doc,
        url: collabUrl(window.location.protocol, window.location.host),
      });
    } catch {
      stopMergeRepair();
      doc.destroy();
      if (!cancelled) {
        setLive({ key: currentKey, phase: "failed", failure: "connection", session: null });
      }
      return () => {
        cancelled = true;
      };
    }

    const setPhase = (phase: ProductionEditorPhase): void => {
      if (cancelled) return;
      setLive((previous) => (previous.key === currentKey ? { ...previous, phase } : previous));
    };

    const fail = (kind: FailureKind): void => {
      if (cancelled || failed) return;
      failed = true;
      provider.configuration.websocketProvider.disconnect();
      setLive({ key: currentKey, phase: "failed", failure: kind, session: null });
    };

    const onSynced = ({ state }: { state: boolean }): void => {
      if (cancelled || failed || !state) return;
      merged = true;
      setLive((previous) =>
        previous.key === currentKey
          ? {
              ...previous,
              phase: "connected",
              failure: null,
              session: previous.session ?? { doc, provider },
            }
          : previous,
      );
    };

    const onStatus = ({ status }: { status: WebSocketStatus }): void => {
      if (cancelled || failed || !merged) return;
      setPhase(status === WebSocketStatus.Connected ? "connected" : "reconnecting");
    };

    const onClose = (): void => {
      if (cancelled || failed) return;
      if (merged) {
        setPhase("reconnecting");
        return;
      }
      fail("connection");
    };

    const onAuthenticationFailed = (): void => {
      fail("auth");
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
  }, [currentKey, pageId]);

  const view: LiveState = live.key === currentKey ? live : { key: currentKey, ...INITIAL_STATE };
  const awarenessProvider = useMemo(
    () =>
      view.session?.provider.awareness != null
        ? { awareness: view.session.provider.awareness }
        : undefined,
    [view.session],
  );

  return (
    <div className={styles.host}>
      {view.phase !== "failed" && (
        <p className={styles.status} role="status">
          {STATUS_TEXT[view.phase]}
        </p>
      )}
      {view.phase === "failed" && (
        <div className={styles.failure}>
          <p className={styles.error} role="alert">
            {view.failure === "auth" ? AUTH_FAILURE_MESSAGE : CONNECTION_FAILURE_MESSAGE}
          </p>
          <button
            type="button"
            className={styles.retry}
            onClick={() => setAttempt((count) => count + 1)}
          >
            Retry
          </button>
        </div>
      )}
      {view.session && (
        <PageEditor
          doc={view.session.doc}
          provider={awarenessProvider}
          user={user}
          uploadFile={uploadFile}
        />
      )}
    </div>
  );
}
