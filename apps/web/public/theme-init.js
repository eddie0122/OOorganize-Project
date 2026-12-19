/*
 * Sets the theme before the first paint so the page never flashes the wrong
 * theme. Must stay in sync with src/theme/theme.ts: the storage key and the
 * accepted values. Loaded as a plain blocking script from index.html because
 * the server sends a content policy that blocks inline scripts.
 */
(() => {
  var STORAGE_KEY = "oo.theme";
  var preference = "system";
  var stored;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") {
      preference = stored;
    }
  } catch {
    // Storage can be blocked; fall back to the system preference.
  }
  var dark = preference === "dark";
  if (preference === "system") {
    try {
      dark = matchMedia("(prefers-color-scheme: dark)").matches;
    } catch {
      dark = false;
    }
  }
  var resolved = dark ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", resolved);
  document.documentElement.style.colorScheme = resolved;
})();
