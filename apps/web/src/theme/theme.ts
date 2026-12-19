/**
 * Theme state: the user preference (`light`, `dark` or `system`), how it is
 * stored and how it resolves to a concrete theme. `public/theme-init.js`
 * reads the same storage key and values before the first paint, so the two
 * must agree.
 */

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "oo.theme";

/** Reads the stored preference. Garbage and blocked storage fall back to `system`. */
export function readThemePreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") {
      return stored;
    }
    return "system";
  } catch {
    return "system";
  }
}

/** Stores the preference. Writes never crash, even when storage is blocked. */
export function writeThemePreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Blocked storage: the in-memory value still applies for this session.
  }
}

/** True when the operating system asks for a dark color scheme. */
export function systemPrefersDark(): boolean {
  return matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Resolves a preference plus the system state to a concrete theme. */
export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (preference === "system") {
    return systemDark ? "dark" : "light";
  }
  return preference;
}

/** Applies the resolved theme to the document root. */
export function applyTheme(resolved: ResolvedTheme): void {
  document.documentElement.setAttribute("data-theme", resolved);
  document.documentElement.style.colorScheme = resolved;
}
