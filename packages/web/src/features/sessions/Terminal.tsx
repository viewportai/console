import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal as XTerm } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { useApp } from "../../lib/app";
import { installCspSafeStyleElements } from "../../lib/csp-styles";
import { readThemePref, resolveTheme } from "../../lib/theme";
import type { EventRecordLike } from "./model";
import { forTerminal, outputBytes, toBase64Url } from "./model";
import { InputBatcher, OperatorInputGate, PipeLineEditor } from "./terminal-input";

// xterm writes CSS into <style> elements; route them through constructable sheets so `style-src 'self'` holds.
installCspSafeStyleElements();

const LIGHT: ITheme = {
  background: "#ffffff",
  foreground: "#232420",
  cursor: "#232420",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(35, 36, 32, 0.16)",
  black: "#232420",
  red: "#b42335",
  green: "#157a55",
  yellow: "#8a5a0b",
  blue: "#285e9c",
  magenta: "#7c3f73",
  cyan: "#1d6a73",
  white: "#d9d9d2",
  brightBlack: "#66665f",
  brightRed: "#c8323f",
  brightGreen: "#1b8d63",
  brightYellow: "#a06b12",
  brightBlue: "#3471b5",
  brightMagenta: "#924b87",
  brightCyan: "#227c86",
  brightWhite: "#f2f2ee",
};

const DARK: ITheme = {
  background: "#1c1c1a",
  foreground: "#ecece6",
  cursor: "#ecece6",
  cursorAccent: "#1c1c1a",
  selectionBackground: "rgba(236, 236, 230, 0.2)",
  black: "#1c1c1a",
  red: "#ef6b77",
  green: "#5fcf9f",
  yellow: "#e0a866",
  blue: "#7fb0e6",
  magenta: "#d098c6",
  cyan: "#71c4cc",
  white: "#d6d6cf",
  brightBlack: "#85857e",
  brightRed: "#f58a94",
  brightGreen: "#7fe0b6",
  brightYellow: "#ecbe86",
  brightBlue: "#9cc4ee",
  brightMagenta: "#dcb0d4",
  brightCyan: "#8fd4da",
  brightWhite: "#ffffff",
};

/**
 * The session's raw output in a real terminal emulator (DESIGN 5.3). Terminal safety: only keystrokes and pastes
 * a controller made reach `session.input` (see `OperatorInputGate`); for viewers, and for sessions that ended, the
 * input path is not connected at all. Links are plain text, OSC 52 clipboard writes are not supported, and the
 * emulator's window reports are off.
 */
export default function Terminal({
  outputs,
  outputRewinds,
  pty: detectedPty,
  version,
  daemonId,
  sessionId,
  interactive,
}: {
  /** The stream's `output` events in seq order (append-only between rewinds). */
  outputs: readonly EventRecordLike[];
  outputRewinds: number;
  /** A pty session (raw output, keystrokes, resize) or a pipe session (CR LF output, line input with local echo). */
  pty: boolean;
  version: number;
  daemonId: string;
  sessionId: string;
  interactive: boolean;
}) {
  const { client } = useApp();
  const [inputMode, setInputMode] = useState<"auto" | "pipe" | "pty">("auto");
  const pty = inputMode === "auto" ? detectedPty : inputMode === "pty";
  const [inputError, setInputError] = useState<string | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<XTerm | null>(null);
  const written = useRef<{ count: number; rewinds: number }>({ count: 0, rewinds: 0 });
  const [size, setSize] = useState<{ cols: number; rows: number } | null>(null);

  // Create the emulator once.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const t = new XTerm({
      convertEol: false,
      cursorBlink: false,
      disableStdin: true,
      fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
      fontSize: 12.5,
      lineHeight: 1.25,
      scrollback: 10_000,
      theme: resolveTheme(readThemePref()) === "dark" ? DARK : LIGHT,
      allowProposedApi: false,
      // Every window report and manipulation stays off (the defaults, stated).
      windowOptions: {},
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(el);
    term.current = t;
    // A fresh emulator: the next write pass starts from the first output.
    written.current = { count: 0, rewinds: -1 };
    const doFit = () => {
      try {
        fit.fit();
        setSize({ cols: t.cols, rows: t.rows });
      } catch {
        // Not laid out yet.
      }
    };
    doFit();
    const ro = new ResizeObserver(doFit);
    ro.observe(el);
    const onTheme = new MutationObserver(() => {
      t.options.theme = document.documentElement.classList.contains("dark") ? DARK : LIGHT;
    });
    onTheme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      ro.disconnect();
      onTheme.disconnect();
      t.dispose();
      term.current = null;
    };
  }, []);

  // Write output incrementally in seq order. A hole filled below what was written (a rewind) means a rewrite.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the stream's change signal
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    const w = written.current;
    if (w.rewinds !== outputRewinds) {
      t.reset();
      w.count = 0;
      w.rewinds = outputRewinds;
    }
    for (let i = w.count; i < outputs.length; i++) {
      const event = outputs[i]!.event;
      t.write(forTerminal(event.stream, outputBytes(event)));
    }
    w.count = outputs.length;
  }, [outputs, outputRewinds, version]);

  // Operator input: connected only for controllers on a live session.
  useEffect(() => {
    const t = term.current;
    if (!t || !interactive) return;
    t.options.disableStdin = false;
    const gate = new OperatorInputGate();
    // Listen on the host in the capture phase: it runs before xterm's own listeners on its textarea, which
    // emit onData synchronously inside the same event.
    const textarea = host.current;
    const mark = () => gate.gesture();
    const events = ["keydown", "paste", "compositionend", "beforeinput", "input"] as const;
    for (const e of events) textarea?.addEventListener(e, mark, { capture: true });
    let lastSize = "";
    let sending = Promise.resolve();
    const report = (error: unknown) =>
      setInputError(error instanceof Error ? error.message : "Input could not be delivered.");
    const send = (data: string) => {
      sending = sending
        .then(async () => {
          await client.sessions.input(daemonId, sessionId, { data_b64: toBase64Url(data) });
          setInputError(null);
        })
        .catch(report);
    };
    const batcher = new InputBatcher(send);
    const editor = new PipeLineEditor();
    const onData = t.onData((data) => {
      if (!gate.accept(data)) return;
      if (!pty) {
        // A pipe has no tty: echo and edit the line here, send it whole with \n on Enter.
        const { echo, send: lines, interrupt } = editor.feed(data);
        if (echo) t.write(echo);
        for (const line of lines) send(line);
        if (interrupt) void client.sessions.interrupt(daemonId, sessionId).catch(report);
        return;
      }
      batcher.push(data);
      // The remote pty follows the controller's window once they type (pipes have no window to resize).
      const key = `${t.cols}x${t.rows}`;
      if (key !== lastSize) {
        lastSize = key;
        void client.sessions.resize(daemonId, sessionId, t.cols, t.rows).catch(report);
      }
    });
    return () => {
      batcher.drain();
      onData.dispose();
      for (const e of events) textarea?.removeEventListener(e, mark, { capture: true });
      t.options.disableStdin = true;
    };
  }, [interactive, pty, client, daemonId, sessionId]);

  const hasOutput = outputs.length > 0;
  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {inputError && (
        <div role="alert" className="px-4 py-2 text-sm text-danger-ink">
          Input failed: {inputError.replace(/\.$/, "")}. Check the session before sending again.
        </div>
      )}
      {interactive && (
        <label className="flex items-center gap-2 border-b border-border px-4 py-1.5 text-xs text-muted">
          Input mode
          <select
            aria-label="Terminal input mode"
            className="field w-auto"
            value={inputMode}
            onChange={(e) => setInputMode(e.target.value as "auto" | "pipe" | "pty")}
          >
            <option value="auto">From output ({detectedPty ? "terminal" : "line input"})</option>
            <option value="pipe">Line input (pipes)</option>
            <option value="pty">Keystrokes (PTY)</option>
          </select>
          {outputs.length === 0 && <span>No output yet; choose the mode used to start this session.</span>}
        </label>
      )}
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-1.5 text-[11.5px] text-muted md:px-6">
        <span>
          {!interactive
            ? "Read only."
            : pty
              ? "Click the terminal and type: keystrokes go to the session."
              : "Click the terminal and type a line: Enter sends it to the program's input."}
        </span>
        {size && (
          <span className="font-mono">
            {size.cols}×{size.rows}
          </span>
        )}
      </div>
      <div
        ref={host}
        className="term-host min-h-0 flex-1 bg-surface"
        data-testid="terminal"
        data-interactive={interactive || undefined}
      />
      {!hasOutput && (
        <p className="pointer-events-none absolute inset-x-0 top-1/2 text-center text-sm text-muted">
          No terminal output in this session.
        </p>
      )}
    </div>
  );
}
