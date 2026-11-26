// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching terminal escape sequences is the point
/**
 * Terminal safety (DESIGN 5.3): only keystrokes and pastes a controller made reach `session.input`. The emulator's
 * own replies to terminal queries (device attributes, cursor position, status reports, color and mode queries,
 * focus reports) are produced by the emulator while it parses agent output, so an agent could otherwise make the
 * browser "type" for it. Two independent checks guard the path:
 *
 * 1. A gesture gate: data is forwarded only while a user input event (keydown, paste, composition, input) on the
 *    terminal is being handled, or within a short window after it for IME composition.
 * 2. A reply filter: data shaped like an emulator reply is dropped even inside that window.
 */

/** Emulator reply shapes: DA1/DA2/DA3, CPR, DSR, DECRQM, window reports, OSC and DCS replies, focus in/out. */
const REPLY_PATTERNS: readonly RegExp[] = [
  /^\x1b\[[?>=]?[\d;]*c$/, // device attributes (primary, secondary, tertiary)
  /^\x1b\[\??\d+;\d+R$/, // cursor position report
  /^\x1b\[\??\d*n$/, // device status report
  /^\x1b\[\??[\d;]*\$y$/, // DECRQM mode report
  /^\x1b\[[\d;]*t$/, // window manipulation reports
  /^\x1b\[[IO]$/, // focus in / focus out reports
  /^\x1b\].*(\x07|\x1b\\)$/s, // OSC replies (colors, clipboard)
  /^\x1bP.*\x1b\\$/s, // DCS replies (DECRQSS, XTGETTCAP)
  /^\x1b\[>[\d;]*[a-z]?$/i, // xterm version (XTVERSION) style replies
];

export function isEmulatorReply(data: string): boolean {
  return REPLY_PATTERNS.some((p) => p.test(data));
}

/** How long after a user input event data still counts as typed (IME composition commits on a timer). */
export const GESTURE_WINDOW_MS = 40;

export class OperatorInputGate {
  #until = 0;
  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Call from the terminal textarea's keydown, paste, compositionend, beforeinput and input listeners. */
  gesture(): void {
    this.#until = this.now() + GESTURE_WINDOW_MS;
  }

  /** Whether `data` from the emulator's onData is operator input to forward. */
  accept(data: string): boolean {
    if (data.length === 0) return false;
    if (this.now() > this.#until) return false;
    return !isEmulatorReply(data);
  }
}
