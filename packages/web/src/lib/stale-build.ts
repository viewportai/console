/**
 * A Console rebuilt while a tab is open removes the old hashed chunks, so the tab's next lazy import fails. The fix
 * is to reload once and pick up the new build. A marker in sessionStorage makes it one reload: if the import fails
 * again soon after, the page says so instead of looping.
 */
const KEY = "viewport.console.reloaded-for-update";
const WINDOW_MS = 30_000;

/** Whether an error is a failed dynamic import or module preload (a stale chunk), not an app error. */
export function isChunkError(error: unknown): boolean {
  if (error instanceof StaleBuildError) return true;
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|ChunkLoadError|is not a valid JavaScript MIME type/i.test(
    message,
  );
}

/** Raised when a reload already happened and the build still does not load: shown as "Console was updated". */
export class StaleBuildError extends Error {
  override readonly name = "StaleBuildError";
  constructor() {
    super("Console was updated. Reload to continue.");
  }
}

interface ReloadDeps {
  storage: Pick<Storage, "getItem" | "setItem"> | undefined;
  reload: () => void;
  now: () => number;
}

const browserDeps = (): ReloadDeps => {
  let storage: ReloadDeps["storage"];
  try {
    storage = window.sessionStorage;
  } catch {
    storage = undefined;
  }
  return { storage, reload: () => window.location.reload(), now: () => Date.now() };
};

/** Reload once for a new build. False when a reload already happened within the window (or storage is unusable). */
export function reloadOnce(deps: ReloadDeps = browserDeps()): boolean {
  try {
    const last = Number(deps.storage?.getItem(KEY) ?? 0);
    if (!deps.storage || (last && deps.now() - last < WINDOW_MS)) return false;
    deps.storage.setItem(KEY, String(deps.now()));
  } catch {
    return false;
  }
  deps.reload();
  return true;
}

/** `import()` for a lazy screen: on a stale chunk, reload once; after that, fail with `StaleBuildError`. */
export function importWithReload<T>(load: () => Promise<T>, deps?: ReloadDeps): () => Promise<T> {
  return () =>
    load().catch((error: unknown) => {
      if (!isChunkError(error)) throw error;
      if (reloadOnce(deps)) return new Promise<T>(() => {}); // the page is reloading
      throw new StaleBuildError();
    });
}

/** Vite's own preload failures (`vite:preloadError`) take the same path. */
export function installPreloadErrorHandler(win: Window = window, deps?: ReloadDeps): () => void {
  const handler = (event: Event) => {
    if (reloadOnce(deps)) event.preventDefault();
  };
  win.addEventListener("vite:preloadError", handler);
  return () => win.removeEventListener("vite:preloadError", handler);
}
