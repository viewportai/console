/**
 * The local-mode bearer session (DESIGN 3.5): held in `localStorage`, which is scoped to the exact origin (port
 * included), never in a cookie. Every access is guarded: storage can be unavailable (private windows, policies).
 */
const KEY = "viewport.console.session";

export function readSessionToken(): string | undefined {
  try {
    return localStorage.getItem(KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeSessionToken(token: string): void {
  try {
    localStorage.setItem(KEY, token);
  } catch {
    // Without storage the session lasts for this page only.
  }
}

export function clearSessionToken(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing stored.
  }
}

/** Read the sign-in token from a `/login#t=<token>` fragment and strip the fragment from history at once. */
export function takeFragmentParams(location: Location = window.location, history: History = window.history) {
  const hash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
  if (!hash) return new URLSearchParams();
  const params = new URLSearchParams(hash);
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  return params;
}
