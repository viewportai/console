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

/**
 * Input for a pipe (non-pty) session: there is no tty to echo or edit lines, so the browser does both. Keys build a
 * line that is echoed locally; Enter sends it with `\n`; Backspace edits it; Ctrl-C asks for an interrupt. Escape
 * sequences (arrows, function keys) have no meaning on a pipe and are dropped.
 */
export class PipeLineEditor {
  #line = "";
  #afterCR = false;

  /** Feed accepted operator data. Returns what to echo, the lines to send, and whether to interrupt. */
  feed(data: string): { echo: string; send: string[]; interrupt: boolean } {
    let echo = "";
    const send: string[] = [];
    let interrupt = false;
    if (data.startsWith("\x1b")) return { echo, send, interrupt };
    for (const ch of data) {
      const followsCR = this.#afterCR;
      this.#afterCR = ch === "\r";
      if (ch === "\n" && followsCR) continue;
      if (ch === "\r" || ch === "\n") {
        send.push(`${this.#line}\n`);
        this.#line = "";
        echo += "\r\n";
      } else if (ch === "\x7f" || ch === "\b") {
        if (this.#line) {
          this.#line = [...this.#line].slice(0, -1).join("");
          echo += "\b \b";
        }
      } else if (ch === "\x03") {
        this.#line = "";
        echo += "^C\r\n";
        interrupt = true;
      } else if (ch >= " " || ch === "\t") {
        this.#line += ch;
        echo += ch;
      }
    }
    return { echo, send, interrupt };
  }

  get pending(): string {
    return this.#line;
  }
}

/**
 * Keystrokes for a pty session, batched into one request per burst (paste, typing) instead of one per key: plain
 * characters wait up to 70 ms for company, while Enter, control keys and escape sequences (arrows, Ctrl-C) go at
 * once with whatever is buffered, so nothing interactive feels late.
 */
export class InputBatcher {
  #buffer = "";
  #timer: ReturnType<typeof setTimeout> | undefined;
  constructor(
    private readonly flush: (data: string) => void,
    private readonly delayMs = 70,
  ) {}

  push(data: string): void {
    this.#buffer += data;
    if (/[\u0000-\u001f\u007f]/.test(data)) {
      this.drain();
      return;
    }
    this.#timer ??= setTimeout(() => this.drain(), this.delayMs);
  }

  drain(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#buffer) return;
    const data = this.#buffer;
    this.#buffer = "";
    this.flush(data);
  }
}
