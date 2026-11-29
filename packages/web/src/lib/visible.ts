import {
  HIDDEN_CHARS,
  hasHidden as sharedHasHidden,
  visibleText as sharedVisibleText,
  visibleSegments,
} from "@viewportai/evals-viewer";

/**
 * Invisible and control characters made visible (DESIGN 6.4, 11 row 3), from the evals viewer's shared table, so
 * Console and the viewer mark exactly the same characters: an injected `rm -rf` hidden by a bidi override shows as
 * such in a session, an approval and an eval run alike. This module only adapts the shape Console's components use.
 */
export type VisibleSegment = { text: string } | { hidden: number; label: string };

export interface VisibleOptions {
  /** Keep LF and TAB as layout (prose, code). Every other hidden character is still marked. */
  newlines?: boolean;
  /** Same as `newlines`: the shared table keeps both together. */
  tabs?: boolean;
}

const shared = (o: VisibleOptions) => ({ keepNewlines: Boolean(o.newlines || o.tabs) });

export function segments(text: string, options: VisibleOptions = {}): VisibleSegment[] {
  return visibleSegments(text, shared(options)).map((s) =>
    s.kind === "hidden" ? { hidden: s.code, label: s.label } : { text: s.text },
  );
}

export const hasHidden = (text: string, options: VisibleOptions = {}): boolean =>
  sharedHasHidden(text, shared(options));

/** Plain text with hidden characters as `⟨NAME⟩`, for places that take a string (options, titles). */
export const visibleText = (text: string): string => sharedVisibleText(text);

const BIDI_RANGES = HIDDEN_CHARS.filter((r) => r.kind === "bidi");

/** Whether the string holds a bidi control (worth a warning above the args). */
export function hasBidi(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (BIDI_RANGES.some((r) => code >= r.from && code <= r.to)) return true;
  }
  return false;
}

/**
 * Shorten a long path in the middle, keeping its start and its last segments ("/Users/me/…/app/src"), so the
 * part that tells paths apart stays visible. Code points are counted, so a surrogate pair is never split.
 */
export function middleTruncate(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const keep = max - 1;
  const tail = Math.ceil(keep * 0.6);
  return `${chars.slice(0, keep - tail).join("")}…${chars.slice(chars.length - tail).join("")}`;
}
