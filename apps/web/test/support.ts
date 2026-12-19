/**
 * Helpers shared by the web app's component tests. The root Vitest config
 * keeps the default `node` environment; tests that need a DOM select
 * happy-dom with a `// @vitest-environment happy-dom` comment at the top.
 */
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

/** The viewport query the app shell uses to decide overlay behaviour. */
export const MOBILE_QUERY = "(max-width: 767px)";
/** The query the theme code uses to follow the operating system. */
export const DARK_QUERY = "(prefers-color-scheme: dark)";

// Every test file that imports this module gets the reset: unmount rendered
// components, drop stubbed globals and fake timers, clear storage and remove
// the theme attributes the components set on <html>.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.colorScheme = "";
});

type MediaQueryChangeListener = (event: MediaQueryListEvent) => void;

/** A controllable stand-in for one `matchMedia` result. */
export interface MediaQueryMock {
  media: string;
  matches: boolean;
  addEventListener(type: "change", listener: MediaQueryChangeListener): void;
  removeEventListener(type: "change", listener: MediaQueryChangeListener): void;
  /** Flips `matches` and notifies listeners, like a real viewport change. */
  setMatches(matches: boolean): void;
}

function createMediaQueryMock(media: string, matches: boolean): MediaQueryMock {
  const listeners = new Set<MediaQueryChangeListener>();
  const mock: MediaQueryMock = {
    media,
    matches,
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
    setMatches: (next) => {
      mock.matches = next;
      const event = { matches: next } as MediaQueryListEvent;
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
  return mock;
}

/**
 * Replaces `matchMedia` with controllable mocks. In happy-dom `window` is
 * `globalThis`, so one stub covers bare and `window.` calls. Returns a
 * helper for flipping a query's state after render.
 */
export function stubMatchMedia(initialMatches: Record<string, boolean>): {
  setMatches: (query: string, matches: boolean) => void;
} {
  const mocks = new Map<string, MediaQueryMock>();
  const select = (query: string): MediaQueryMock => {
    let mock = mocks.get(query);
    if (!mock) {
      mock = createMediaQueryMock(query, initialMatches[query] ?? false);
      mocks.set(query, mock);
    }
    return mock;
  };
  vi.stubGlobal("matchMedia", select);
  return {
    setMatches: (query, matches) => {
      select(query).setMatches(matches);
    },
  };
}
