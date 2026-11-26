import { useEffect, useState } from "react";
import { codeThemeDark, codeThemeLight } from "../ui/code-theme";

/** Light, dark and system themes with the landing's 3-way control (DESIGN 9.3). `public/theme-boot.js` reads the same key. */
export type ThemePref = "light" | "dark" | "system";
const KEY = "viewport.console.theme";

export function readThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

const systemDark = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;

export function resolveTheme(pref: ThemePref): "light" | "dark" {
  return pref === "system" ? (systemDark() ? "dark" : "light") : pref;
}

/** The code theme's colors as CSS variables (CSSOM, allowed by the CSP), so JSON views follow the landing's theme. */
function applyCodeTheme(mode: "light" | "dark") {
  const t = mode === "dark" ? codeThemeDark : codeThemeLight;
  const fg = (scope: string) =>
    t.settings.find((s) => (Array.isArray(s.scope) ? s.scope.includes(scope) : s.scope === scope))?.settings.foreground;
  const root = document.documentElement.style;
  root.setProperty("--code-ink", t.colors["editor.foreground"] ?? "");
  root.setProperty("--code-key", fg("support.type.property-name") ?? "");
  root.setProperty("--code-lit", fg("string") ?? "");
  root.setProperty("--code-dim", fg("punctuation") ?? "");
}

export function applyTheme(pref: ThemePref): "light" | "dark" {
  const mode = resolveTheme(pref);
  document.documentElement.classList.toggle("dark", mode === "dark");
  applyCodeTheme(mode);
  return mode;
}

export function useTheme() {
  const [pref, setPref] = useState<ThemePref>(readThemePref);
  const [mode, setMode] = useState<"light" | "dark">(() => resolveTheme(readThemePref()));
  useEffect(() => {
    setMode(applyTheme(pref));
    try {
      localStorage.setItem(KEY, pref);
    } catch {
      // Not persisted.
    }
    if (pref !== "system" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setMode(applyTheme("system"));
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [pref]);
  return { pref, mode, setPref };
}
