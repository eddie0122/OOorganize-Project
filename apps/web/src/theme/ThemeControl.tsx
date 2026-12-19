import { useEffect, useState } from "react";
import { MonitorIcon, MoonIcon, SunIcon } from "../icons.js";
import styles from "./ThemeControl.module.css";
import {
  applyTheme,
  readThemePreference,
  resolveTheme,
  systemPrefersDark,
  type ThemePreference,
  writeThemePreference,
} from "./theme.js";

interface ThemeOption {
  value: ThemePreference;
  label: string;
  Icon: typeof SunIcon;
}

const THEME_OPTIONS: ThemeOption[] = [
  { value: "light", label: "Light theme", Icon: SunIcon },
  { value: "dark", label: "Dark theme", Icon: MoonIcon },
  { value: "system", label: "System theme", Icon: MonitorIcon },
];

/**
 * Lets the user pick light, dark or system theme. The choice is saved under
 * `oo.theme` and the resolved theme is applied to the document root; `system`
 * follows the operating system live.
 */
export function ThemeControl() {
  const [preference, setPreferenceState] = useState(readThemePreference);

  // Apply the resolved theme whenever the preference changes.
  useEffect(() => {
    applyTheme(resolveTheme(preference, systemPrefersDark()));
  }, [preference]);

  // While the preference is `system`, follow the operating system live.
  useEffect(() => {
    if (preference !== "system") return;
    const mediaQueryList = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) =>
      applyTheme(resolveTheme("system", event.matches));
    mediaQueryList.addEventListener("change", onChange);
    return () => mediaQueryList.removeEventListener("change", onChange);
  }, [preference]);

  function select(next: ThemePreference) {
    setPreferenceState(next);
    writeThemePreference(next);
  }

  return (
    <fieldset className={styles.themeControl} aria-label="Theme">
      {THEME_OPTIONS.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          className={preference === value ? `${styles.option} ${styles.selected}` : styles.option}
          onClick={() => select(value)}
          aria-label={label}
          aria-pressed={preference === value}
        >
          <Icon />
        </button>
      ))}
    </fieldset>
  );
}
