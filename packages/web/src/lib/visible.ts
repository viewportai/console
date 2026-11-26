/**
 * Invisible and control characters made visible (DESIGN 6.4, 11 row 3). An injected `rm -rf` hidden by a bidi
 * override must show as such, so every untrusted string is split into plain text and labeled hidden characters.
 */

export type VisibleSegment = { text: string } | { hidden: number; label: string };

const NAMED: Record<number, string> = {
  173: "SHY",
  1564: "ALM",
  4447: "HF",
  4448: "HJF",
  6158: "MVS",
  8203: "ZWSP",
  8204: "ZWNJ",
  8205: "ZWJ",
  8206: "LRM",
  8207: "RLM",
  8232: "LS",
  8233: "PS",
  8234: "LRE",
  8235: "RLE",
  8236: "PDF",
  8237: "LRO",
  8238: "RLO",
  8288: "WJ",
  8289: "FA",
  8290: "IT",
  8291: "IS",
  8292: "IP",
  8294: "LRI",
  8295: "RLI",
  8296: "FSI",
  8297: "PDI",
  8298: "ISS",
  8299: "ASS",
  8300: "IAFS",
  8301: "AAFS",
  8302: "NADS",
  8303: "NODS",
  12644: "HF",
  65279: "BOM",
  65440: "HWHF",
  65529: "IAA",
  65530: "IAS",
  65531: "IAT",
  127: "DEL",
  9: "TAB",
  10: "LF",
  13: "CR",
  27: "ESC",
  0: "NUL",
};

/** Bidi controls: the characters that reorder what follows them. */
export const BIDI = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

export interface VisibleOptions {
  /** Keep line breaks as line breaks (prose). Default false: shown as LF. */
  newlines?: boolean;
  /** Keep tabs as tabs. Default false. */
  tabs?: boolean;
}

/** Whether a code point renders as nothing (or reorders text) and so must be shown as a label. */
export function isHidden(cp: number, options: VisibleOptions = {}): boolean {
  if (cp === 0x0a) return !options.newlines;
  if (cp === 0x0d) return !options.newlines;
  if (cp === 0x09) return !options.tabs;
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true; // C0, DEL, C1
  if (cp in NAMED) return true;
  if (cp >= 0x2000 && cp <= 0x200a) return false; // visible-width spaces
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true; // variation selectors
  if (cp >= 0xe0000 && cp <= 0xe007f) return true; // tag characters (ASCII smuggling)
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true; // variation selectors supplement
  if (cp >= 0xd800 && cp <= 0xdfff) return true; // lone surrogate
  if (cp >= 0xfff0 && cp <= 0xfff8) return true;
  return false;
}

/** The label a hidden code point shows as: a name, a decoded tag letter, or U+XXXX. */
export function labelOf(cp: number): string {
  const name = NAMED[cp];
  if (name) return name;
  if (cp >= 0xe0020 && cp <= 0xe007e) return `TAG ${String.fromCharCode(cp - 0xe0000)}`;
  if (cp >= 0xd800 && cp <= 0xdfff) return `lone U+${cp.toString(16).toUpperCase()}`;
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Split a string into plain runs and hidden characters, iterating by code point (lone surrogates included). */
export function segments(text: string, options: VisibleOptions = {}): VisibleSegment[] {
  const out: VisibleSegment[] = [];
  let run = "";
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    let width = 1;
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = (cp - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        width = 2;
      }
    }
    if (isHidden(cp, options)) {
      if (run) out.push({ text: run });
      run = "";
      out.push({ hidden: cp, label: labelOf(cp) });
    } else {
      run += text.slice(i, i + width);
    }
    i += width - 1;
  }
  if (run) out.push({ text: run });
  return out;
}

/** Whether the string holds anything `segments` would label. */
export function hasHidden(text: string, options: VisibleOptions = {}): boolean {
  return segments(text, options).some((s) => "hidden" in s);
}

/** Whether the string holds a bidi control (worth a warning above the args). */
export function hasBidi(text: string): boolean {
  for (const ch of text) if (BIDI.has(ch.codePointAt(0)!)) return true;
  return false;
}
