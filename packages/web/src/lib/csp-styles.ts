/**
 * xterm.js writes CSS into `<style>` elements it creates (row sizes, theme colors, scrollbar). Console's CSP has
 * `style-src 'self'` with no `'unsafe-inline'`, which blocks every inline style block (DESIGN 10, 11 row 2). This
 * routes text written to a `<style>` element into a constructable stylesheet adopted by the document instead: the
 * CSSOM is not inline markup, so the CSP allows it, and nothing parses attacker-controlled HTML.
 *
 * Only code in Console's own bundle creates style elements (React never does from data), so this widens nothing:
 * any script that could call it could already use the CSSOM directly.
 */
let installed = false;

export function cspSafeStyleElementsSupported(): boolean {
  return (
    typeof CSSStyleSheet !== "undefined" &&
    "replaceSync" in CSSStyleSheet.prototype &&
    typeof document !== "undefined" &&
    "adoptedStyleSheets" in document
  );
}

export function installCspSafeStyleElements(doc: Document = document): boolean {
  if (installed) return true;
  if (!cspSafeStyleElementsSupported()) return false;
  const sheets = new WeakMap<HTMLStyleElement, CSSStyleSheet>();
  const texts = new WeakMap<HTMLStyleElement, string>();
  const nativeText = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!;
  Object.defineProperty(HTMLStyleElement.prototype, "textContent", {
    configurable: true,
    enumerable: true,
    get(this: HTMLStyleElement) {
      return texts.has(this) ? texts.get(this) : nativeText.get!.call(this);
    },
    set(this: HTMLStyleElement, value: string | null) {
      const text = value ?? "";
      let sheet = sheets.get(this);
      if (!sheet) {
        sheet = new CSSStyleSheet();
        sheets.set(this, sheet);
        doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
      }
      sheet.replaceSync(text);
      texts.set(this, text);
    },
  });
  // A connected `<style>` is checked by the CSP even while empty, so managed elements never enter the document:
  // they stay detached and only feed their adopted sheet.
  const managed = new WeakSet<Node>();
  const nativeCreate = Document.prototype.createElement;
  Document.prototype.createElement = function createElement(
    this: Document,
    tag: string,
    options?: ElementCreationOptions,
  ) {
    const el = nativeCreate.call(this, tag, options);
    if (el instanceof HTMLStyleElement) managed.add(el);
    return el;
  } as typeof Document.prototype.createElement;
  const nativeAppend = Node.prototype.appendChild;
  Node.prototype.appendChild = function appendChild<T extends Node>(this: Node, child: T): T {
    if (managed.has(child)) return child;
    return nativeAppend.call(this, child) as T;
  };
  const nativeInsert = Node.prototype.insertBefore;
  Node.prototype.insertBefore = function insertBefore<T extends Node>(this: Node, child: T, ref: Node | null): T {
    if (managed.has(child)) return child;
    return nativeInsert.call(this, child, ref) as T;
  };
  const nativeRemove = Element.prototype.remove;
  HTMLStyleElement.prototype.remove = function remove(this: HTMLStyleElement) {
    const sheet = sheets.get(this);
    if (sheet) {
      doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== sheet);
      sheets.delete(this);
      texts.delete(this);
    }
    nativeRemove.call(this);
  };
  installed = true;
  return true;
}
