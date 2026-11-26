import { takeFragmentParams } from "./session-token";

/**
 * Secrets in URL fragments (`/login#t=`, `/pair#v=1&k=..&s=..`) are read once, before the router starts, and
 * stripped from history at once (DESIGN 4.2 step 1, 11 row 13). Screens read them from here, never from the URL.
 */
let captured: { path: string; params: URLSearchParams; raw: string } | undefined;

export function captureFragment(location: Location = window.location, history: History = window.history): void {
  if (!location.hash || location.hash === "#") return;
  const raw = location.hash.slice(1);
  const path = location.pathname;
  captured = { path, params: takeFragmentParams(location, history), raw };
}

/** The fragment captured for `path` on this page load, if any. */
export function readCaptured(path: string): { params: URLSearchParams; raw: string } | undefined {
  if (!captured || captured.path !== path) return undefined;
  return { params: captured.params, raw: captured.raw };
}

/** Forget it once used (a finished sign-in or pairing must not replay). */
export function clearCaptured(): void {
  captured = undefined;
}

/** Test hook. */
export function setCaptured(path: string, raw: string): void {
  captured = { path, params: new URLSearchParams(raw), raw };
}
