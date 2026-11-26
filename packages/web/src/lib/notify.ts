/**
 * Notifications (DESIGN 6.4): the title count and a favicon badge always; browser notifications only after the
 * user turns them on. Notification text is plain text (tool name and source), never agent-written content.
 */
const BASE_TITLE = "Viewport Console";
const PREF = "viewport.console.notify";

export function titleFor(pending: number, page?: string): string {
  const base = page ? `${page} · ${BASE_TITLE}` : BASE_TITLE;
  return pending > 0 ? `(${pending}) ${base}` : base;
}

/** The favicon with a count badge, as an SVG data URL (favicons are not script; `img-src` allows `data:`). */
export function faviconWithBadge(pending: number): string {
  const mark =
    '<g transform="translate(54 52) scale(0.80)"><g transform="translate(5 -7)"><g stroke="#1a1a1a" stroke-width="12" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M139 12 V52"/><path d="M139 12 L485 50 Q490 51 490 56 V398 Q490 404 484 403 L437 397"/><path d="M62 60 V102"/><path d="M62 60 L418 101 Q424 102 424 108 V447 Q424 453 418 452 L376 447"/><path d="M12 112 V465 Q12 471 18 472 L356 513 Q362 514 362 508 V154 Q362 148 356 147 L18 108 Q12 107 12 112Z"/></g><path d="M163 288 L201 292 Q206 293 206 298 V336 Q206 341 201 340 L163 336 Q158 335 158 330 V293 Q158 288 163 288Z" fill="#1a1a1a"/></g></g>';
  const label = pending > 99 ? "99+" : String(pending);
  const badge =
    pending > 0
      ? `<circle cx="384" cy="128" r="128" fill="#c2410c"/><text x="384" y="172" font-family="Arial,sans-serif" font-size="${label.length > 2 ? 120 : 150}" font-weight="700" text-anchor="middle" fill="#fff">${label}</text>`
      : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="114" fill="white"/>${mark}${badge}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function setFavicon(pending: number, doc: Document = document): void {
  let link = doc.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = doc.createElement("link");
    link.rel = "icon";
    doc.head.appendChild(link);
  }
  link.type = "image/svg+xml";
  link.href = pending > 0 ? faviconWithBadge(pending) : "/favicon.svg";
}

export type NotifyState = "unsupported" | "off" | "on" | "denied";

export function notifyState(): NotifyState {
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "denied") return "denied";
  let pref: string | null = null;
  try {
    pref = localStorage.getItem(PREF);
  } catch {
    // Off.
  }
  return pref === "on" && Notification.permission === "granted" ? "on" : "off";
}

export async function setNotify(on: boolean): Promise<NotifyState> {
  if (typeof Notification === "undefined") return "unsupported";
  if (on && Notification.permission !== "granted") {
    const result = await Notification.requestPermission();
    if (result !== "granted") return result === "denied" ? "denied" : "off";
  }
  try {
    localStorage.setItem(PREF, on ? "on" : "off");
  } catch {
    // Not persisted.
  }
  return notifyState();
}

/** Announce a new pending approval while the tab is hidden. Plain fields only. */
export function notifyApproval(item: { key: string; action: { tool_name: string }; source: { name: string } }) {
  if (notifyState() !== "on" || document.visibilityState === "visible") return;
  try {
    const n = new Notification(`Approval: ${item.action.tool_name.slice(0, 80)}`, {
      body: `${item.source.name.slice(0, 80)} is waiting for an answer.`,
      tag: item.key,
      silent: false,
    });
    n.onclick = () => {
      window.focus();
      window.location.assign(`/inbox/${encodeURIComponent(item.key)}`);
    };
  } catch {
    // Some browsers allow notifications only from a service worker.
  }
}
