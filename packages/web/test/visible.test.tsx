import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AgentText, JsonView, parseBlocks, Visible } from "../src/components/text";
import { hasBidi, hasHidden, isHidden, labelOf, segments } from "../src/lib/visible";

describe("invisible characters made visible (DESIGN 6.4, 11 row 3)", () => {
  it("labels bidi overrides, zero-width and control characters", () => {
    const s = segments("rm -rf ~/build ‮/sj.edoc‬​\u0007");
    expect(s.filter((x) => "hidden" in x).map((x) => (x as { label: string }).label)).toEqual([
      "RLO",
      "PDF",
      "ZWSP",
      "U+0007",
    ]);
    expect(hasBidi("a‮b")).toBe(true);
    expect(hasBidi("plain")).toBe(false);
    expect(hasHidden("plain text")).toBe(false);
  });
  it("decodes tag characters (ASCII smuggling) and marks lone surrogates", () => {
    expect(labelOf(0xe0061)).toBe("TAG a");
    expect(segments("x\u{E0068}\u{E0069}").filter((p) => "hidden" in p)).toHaveLength(2);
    expect(labelOf(0xd800)).toBe("lone U+D800");
    expect(segments("\uD800x")[0]).toMatchObject({ hidden: 0xd800 });
  });
  it("keeps emoji and other astral text intact", () => {
    expect(segments("ok 🚀")).toEqual([{ text: "ok 🚀" }]);
  });
  it("keeps newlines and tabs only when asked", () => {
    expect(isHidden(0x0a)).toBe(true);
    expect(isHidden(0x0a, { newlines: true })).toBe(false);
    expect(isHidden(0x09, { tabs: true })).toBe(false);
    expect(isHidden(0x2003)).toBe(false);
    expect(isHidden(0xfe0f)).toBe(true);
  });
  it("renders hidden characters as labeled chips", () => {
    const { container } = render(<Visible text={"a‮b‍c"} />);
    expect([...container.querySelectorAll("[data-hidden-char]")].map((e) => e.textContent)).toEqual(["RLO", "ZWJ"]);
    expect(container.textContent).toBe("aRLObZWJc");
  });
  it("renders JSON args with the hidden characters inside strings labeled", () => {
    const { container } = render(<JsonView value={{ command: "echo ‮hi", n: 1, ok: true, x: null, list: [] }} />);
    expect(container.querySelector("[data-hidden-char]")?.textContent).toBe("RLO");
    expect(container.textContent).toContain('"command": "echo RLOhi"');
    expect(container.textContent).toContain('"list": []');
  });
  it("marks redaction placeholders as redacted, never as data", () => {
    const { container } = render(
      <JsonView value={{ card: "[redacted sha256:0123456789ab]", note: "[redacted] is a word" }} />,
    );
    const marked = container.querySelectorAll("[data-redacted]");
    expect(marked).toHaveLength(1);
    expect(marked[0]?.textContent).toBe("[redacted sha256:0123456789ab]");
  });
  it("shows long JSON in part and says how many lines remain", () => {
    const big = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i]));
    render(<JsonView value={big} limit={10} />);
    expect(screen.getByRole("button").textContent).toMatch(/Show all 52 lines \(42 more\)/);
  });
});

describe("agent text: markdown without HTML, links or images (DESIGN 6.4, 11 row 2)", () => {
  it("never renders links or images as live elements", () => {
    const { container } = render(
      <AgentText
        text={
          "See [docs](https://evil.example) and ![x](http://127.0.0.1/p.png) <img src=x onerror=alert(1)> **bold** `code`"
        }
      />,
    );
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(container.textContent).toContain("[image: ![x](http://127.0.0.1/p.png)]");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("code")?.textContent).toBe("code");
  });
  it("parses paragraphs, lists, headings and fences", () => {
    expect(parseBlocks("# Title\n\npara one\nstill\n\n- a\n- b\n\n```\ncode\n```").map((b) => b.kind)).toEqual([
      "heading",
      "p",
      "list",
      "code",
    ]);
  });
});
