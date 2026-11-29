import { describe, expect, it, vi } from "vitest";
import { forTerminal } from "../src/features/sessions/model";
import {
  GESTURE_WINDOW_MS,
  InputBatcher,
  isEmulatorReply,
  OperatorInputGate,
  PipeLineEditor,
} from "../src/features/sessions/terminal-input";

describe("terminal safety: only operator keystrokes reach session.input (DESIGN 5.3)", () => {
  it("recognizes the emulator's replies to terminal queries", () => {
    for (const reply of [
      "\u001b[?1;2c",
      "\u001b[>0;276;0c",
      "\u001b[12;40R",
      "\u001b[0n",
      "\u001b[?2004;1$y",
      "\u001b[8;24;80t",
      "\u001b[I",
      "\u001b[O",
      "\u001b]11;rgb:ffff/ffff/ffff\u0007",
      "\u001bP1$r0m\u001b\\",
    ])
      expect(isEmulatorReply(reply), JSON.stringify(reply)).toBe(true);
    for (const key of ["a", "ls -la\r", "\u001b[A", "\u001b[1;5D", "\u0003", "\u001bOP"])
      expect(isEmulatorReply(key), JSON.stringify(key)).toBe(false);
  });

  it("forwards data only during a user input gesture, and never a reply even then", () => {
    let t = 1000;
    const gate = new OperatorInputGate(() => t);
    expect(gate.accept("x")).toBe(false); // no gesture: an agent-triggered reply or anything else
    gate.gesture();
    expect(gate.accept("x")).toBe(true);
    expect(gate.accept("\u001b[?1;2c")).toBe(false);
    expect(gate.accept("")).toBe(false);
    t += GESTURE_WINDOW_MS + 1;
    expect(gate.accept("x")).toBe(false);
  });
});

describe("pipe sessions: readable output and line input", () => {
  it("turns bare LF into CR LF for stdout and stderr, never for pty", () => {
    expect(forTerminal("stdout", "a\nb\r\nc\n")).toBe("a\r\nb\r\nc\r\n");
    expect(forTerminal("pty", "a\nb")).toBe("a\nb");
    expect([...(forTerminal("stderr", new Uint8Array([0x61, 0x0a, 0x0d, 0x0a])) as Uint8Array)]).toEqual([
      0x61, 0x0d, 0x0a, 0x0d, 0x0a,
    ]);
    const clean = new Uint8Array([0x61, 0x62]);
    expect(forTerminal("stdout", clean)).toBe(clean);
  });

  it("edits a line locally, echoes it, and sends it with \\n on Enter", () => {
    const e = new PipeLineEditor();
    expect(e.feed("hel")).toEqual({ echo: "hel", send: [], interrupt: false });
    expect(e.feed("x\x7f")).toEqual({ echo: "x\b \b", send: [], interrupt: false });
    expect(e.pending).toBe("hel");
    expect(e.feed("lo\r")).toEqual({ echo: "lo\r\n", send: ["hello\n"], interrupt: false });
    expect(e.feed("\x1b[A")).toEqual({ echo: "", send: [], interrupt: false });
    expect(e.feed("\x7f")).toEqual({ echo: "", send: [], interrupt: false });
    expect(e.feed("ab\x03")).toEqual({ echo: "ab^C\r\n", send: [], interrupt: true });
    expect(e.feed("one\ntwo\n")).toEqual({ echo: "one\r\ntwo\r\n", send: ["one\n", "two\n"], interrupt: false });
  });

  it("treats pasted CR LF as one Enter, even across input chunks", () => {
    const e = new PipeLineEditor();
    expect(e.feed("one\r\ntwo\r").send).toEqual(["one\n", "two\n"]);
    expect(e.feed("\nthree\n").send).toEqual(["three\n"]);
  });

  it("batches pty keystrokes into one request per burst", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const b = new InputBatcher((d) => sent.push(d), 25);
    b.push("l");
    b.push("s");
    b.push("\r");
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(30);
    expect(sent).toEqual(["ls\r"]);
    b.push("x");
    b.drain();
    b.drain();
    expect(sent).toEqual(["ls\r", "x"]);
    vi.useRealTimers();
  });
});
