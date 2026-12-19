import { HocuspocusProvider } from "@hocuspocus/provider";
import * as decoding from "lib0/decoding";
import * as Y from "yjs";

interface PageProviderState {
  streaming: boolean;
  unacknowledged: Uint8Array[];
  offlineHandler: (() => void) | undefined;
}

const states = new WeakMap<PageProvider, PageProviderState>();

function stateOf(provider: PageProvider): PageProviderState {
  let state = states.get(provider);
  if (!state) {
    state = { streaming: false, unacknowledged: [], offlineHandler: undefined };
    states.set(provider, state);
  }
  return state;
}

const REPLAY_ORIGIN = Symbol("oo-page-provider-replay");
const MAX_UNACKNOWLEDGED = 200;

const SYNC_MESSAGE = 0;
const SYNC_UPDATE = 2;

function isUpdateMessage(data: unknown): boolean {
  if (!(data instanceof ArrayBuffer || data instanceof Uint8Array)) {
    return false;
  }
  const decoder = decoding.createDecoder(new Uint8Array(data as ArrayBuffer));
  decoding.readVarString(decoder); // document name
  return (
    decoding.readVarUint(decoder) === SYNC_MESSAGE && decoding.readVarUint(decoder) === SYNC_UPDATE
  );
}

/**
 * Keeps local edits that have not been acknowledged yet and sends them before
 * the sync handshake on reconnect. Otherwise offline edits inside content that
 * someone else moved would arrive after the server has already applied the
 * move and be treated as deliberate deletions.
 */
export class PageProvider extends HocuspocusProvider {
  constructor(configuration: ConstructorParameters<typeof HocuspocusProvider>[0]) {
    super(configuration);
    if (typeof window !== "undefined" && "addEventListener" in window) {
      const state = stateOf(this);
      state.offlineHandler = () => {
        state.streaming = false;
        this.configuration.websocketProvider.webSocket?.close();
      };
      window.addEventListener("offline", state.offlineHandler);
    }
  }

  override documentUpdateHandler(update: Uint8Array, origin: unknown): void {
    if (origin === this) {
      return;
    }
    const state = stateOf(this);
    state.unacknowledged.push(update);
    if (state.unacknowledged.length > MAX_UNACKNOWLEDGED) {
      state.unacknowledged = [Y.mergeUpdates(state.unacknowledged)];
    }
    if (!state.streaming) {
      this.incrementUnsyncedChanges();
      return;
    }
    super.documentUpdateHandler(update, origin);
  }

  override startSync(): void {
    const state = stateOf(this);
    let merged: Uint8Array | undefined;
    if (state.unacknowledged.length === 1) {
      merged = state.unacknowledged[0];
    } else if (state.unacknowledged.length > 1) {
      merged = Y.mergeUpdates(state.unacknowledged);
    }
    if (merged !== undefined) {
      super.documentUpdateHandler(merged, REPLAY_ORIGIN);
    }
    super.startSync();
    if (merged !== undefined) {
      // super.startSync resets the counter to 1; count the replayed update too.
      this.incrementUnsyncedChanges();
    }
    state.streaming = true;
  }

  /**
   * Updates that arrive before the server's full state are parts of changes whose other parts are
   * still missing here. Applying them could show a block without content, which merge repair would
   * fill with an empty paragraph. The full state that follows contains them.
   */
  override onMessage(event: MessageEvent): void {
    if (!this.isSynced && isUpdateMessage(event.data)) {
      return;
    }
    super.onMessage(event);
  }

  override onClose(): void {
    stateOf(this).streaming = false;
    super.onClose();
  }

  override destroy(): void {
    const state = stateOf(this);
    if (state.offlineHandler && typeof window !== "undefined") {
      window.removeEventListener("offline", state.offlineHandler);
    }
    state.offlineHandler = undefined;
    super.destroy();
  }

  override decrementUnsyncedChanges(): void {
    super.decrementUnsyncedChanges();
    if (this.unsyncedChanges === 0) {
      stateOf(this).unacknowledged = [];
    }
  }
}
