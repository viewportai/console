/**
 * Resolve once the page is a real, visible navigation: not being prerendered and not hidden. A browser may
 * prerender or prefetch a link it expects the user to open; a single-use sign-in link must not be spent by that.
 */
type Doc = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> & { prerendering?: boolean };

export function whenVisible(doc: Doc = document): Promise<void> {
  const ready = () => !doc.prerendering && doc.visibilityState === "visible";
  if (ready()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!ready()) return;
      doc.removeEventListener("prerenderingchange", check);
      doc.removeEventListener("visibilitychange", check);
      resolve();
    };
    doc.addEventListener("prerenderingchange", check);
    doc.addEventListener("visibilitychange", check);
  });
}
