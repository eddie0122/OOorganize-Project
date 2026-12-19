// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeControl } from "../src/theme/ThemeControl.js";
import {
  readThemePreference,
  resolveTheme,
  THEME_STORAGE_KEY,
  writeThemePreference,
} from "../src/theme/theme.js";
import { DARK_QUERY, stubMatchMedia } from "./support.js";

/** Runs the real `public/theme-init.js` against the current globals. */
function runThemeInitScript(): void {
  const source = readFileSync(new NodeURL("../public/theme-init.js", import.meta.url), "utf8");
  new Function(source)();
}

function renderedTheme(): string | null {
  return document.documentElement.getAttribute("data-theme");
}

describe("theme preference helpers", () => {
  it("defaults to system when nothing is stored", () => {
    expect(readThemePreference()).toBe("system");
  });

  it("accepts the three known values", () => {
    for (const value of ["light", "dark", "system"] as const) {
      localStorage.setItem(THEME_STORAGE_KEY, value);
      expect(readThemePreference()).toBe(value);
    }
  });

  it("falls back to system on garbage", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "purple");
    expect(readThemePreference()).toBe("system");
  });

  it("falls back to system when storage throws on read", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {},
    });
    expect(readThemePreference()).toBe("system");
  });

  it("never crashes when storage throws on write", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("storage blocked");
      },
    });
    expect(() => writeThemePreference("dark")).not.toThrow();
  });

  it("resolves system against the OS state and honours explicit choices", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
  });
});

describe("theme control", () => {
  beforeEach(() => {
    // OS asks for a light scheme unless a test flips it.
    stubMatchMedia({ [DARK_QUERY]: false });
  });

  it("defaults to system and follows the OS", () => {
    const media = stubMatchMedia({ [DARK_QUERY]: false });
    render(<ThemeControl />);
    expect(screen.getByRole("button", { name: "System theme" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(renderedTheme()).toBe("light");
    // A dark OS flips the resolved theme while the preference stays system.
    media.setMatches(DARK_QUERY, true);
    expect(renderedTheme()).toBe("dark");
    media.setMatches(DARK_QUERY, false);
    expect(renderedTheme()).toBe("light");
  });

  it("choosing dark sets data-theme and saves the preference", () => {
    render(<ThemeControl />);
    fireEvent.click(screen.getByRole("button", { name: "Dark theme" }));
    expect(renderedTheme()).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(screen.getByRole("button", { name: "Dark theme" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "System theme" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  it("choosing light wins over a dark OS", () => {
    stubMatchMedia({ [DARK_QUERY]: true });
    render(<ThemeControl />);
    fireEvent.click(screen.getByRole("button", { name: "Light theme" }));
    expect(renderedTheme()).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  it("applies a stored preference on mount", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    render(<ThemeControl />);
    expect(renderedTheme()).toBe("dark");
  });

  it("falls back to system on garbage storage", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "not-a-theme");
    render(<ThemeControl />);
    expect(screen.getByRole("button", { name: "System theme" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(renderedTheme()).toBe("light");
  });

  it("does not crash when storage throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
    });
    render(<ThemeControl />);
    expect(renderedTheme()).toBe("light");
    // The click still applies the theme even though the write fails.
    fireEvent.click(screen.getByRole("button", { name: "Dark theme" }));
    expect(renderedTheme()).toBe("dark");
  });
});

describe("public/theme-init.js", () => {
  it("applies the stored light preference", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    stubMatchMedia({ [DARK_QUERY]: true });
    runThemeInitScript();
    expect(renderedTheme()).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  it("applies the stored dark preference", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    stubMatchMedia({ [DARK_QUERY]: false });
    runThemeInitScript();
    expect(renderedTheme()).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("follows the OS for the system preference", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "system");
    stubMatchMedia({ [DARK_QUERY]: true });
    runThemeInitScript();
    expect(renderedTheme()).toBe("dark");
    document.documentElement.removeAttribute("data-theme");
    stubMatchMedia({ [DARK_QUERY]: false });
    runThemeInitScript();
    expect(renderedTheme()).toBe("light");
  });

  it("falls back to the OS for garbage and blocked storage", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "garbage");
    stubMatchMedia({ [DARK_QUERY]: true });
    runThemeInitScript();
    expect(renderedTheme()).toBe("dark");

    document.documentElement.removeAttribute("data-theme");
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {},
    });
    runThemeInitScript();
    expect(renderedTheme()).toBe("dark");
  });

  it("agrees with theme.ts on the storage key and the values", () => {
    // The init script must read the same key the app writes.
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    stubMatchMedia({ [DARK_QUERY]: false });
    runThemeInitScript();
    expect(renderedTheme()).toBe("dark");
    // And a value written by the app must resolve identically.
    localStorage.removeItem(THEME_STORAGE_KEY);
    writeThemePreference("light");
    runThemeInitScript();
    expect(renderedTheme()).toBe("light");
  });
});
