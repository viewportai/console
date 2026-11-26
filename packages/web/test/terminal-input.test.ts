import { describe, expect, it } from "vitest";
import { GESTURE_WINDOW_MS, isEmulatorReply, OperatorInputGate } from "../src/features/sessions/terminal-input";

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
