import { describe, expect, it } from "vitest";
import { shortReason } from "../src/features/sessions/NewSessionPage";
import { commandArgv, hasShellSyntax, quoteWord, shellWords } from "../src/lib/shellwords";

describe("shell words for command sessions", () => {
  it("keeps quoted text as one word", () => {
    expect(shellWords("echo 'hello from console' && ls")).toEqual({
      ok: true,
      words: ["echo", "hello from console", "&&", "ls"],
    });
    expect(shellWords('printf "a \\"b\\" c\\n" x')).toEqual({ ok: true, words: ["printf", 'a "b" c\\n', "x"] });
    expect(shellWords("a\\ b  c")).toEqual({ ok: true, words: ["a b", "c"] });
    expect(shellWords("say ''")).toEqual({ ok: true, words: ["say", ""] });
    expect(shellWords("  npm   test ")).toEqual({ ok: true, words: ["npm", "test"] });
  });
  it("rejects incomplete escapes and empty executable names", () => {
    expect(shellWords(`echo ${String.fromCharCode(92)}`).ok).toBe(false);
    expect(commandArgv("'' arg", false).ok).toBe(false);
    expect(shellWords(`echo foo${String.fromCharCode(92, 10)}bar`)).toEqual({
      ok: true,
      words: ["echo", "foobar"],
    });
  });
  it("keeps unicode, escapes and empty strings exactly, as the argv the daemon receives", () => {
    expect(shellWords("echo 'héllo wörld' 日本語 🚀")).toEqual({
      ok: true,
      words: ["echo", "héllo wörld", "日本語", "🚀"],
    });
    // Inside double quotes a backslash before an ordinary character stays; outside quotes it escapes the character.
    expect(shellWords('grep "a\\b" \\x')).toEqual({ ok: true, words: ["grep", "a\\b", "x"] });
    expect(shellWords(`printf '%s\\n' "" x`)).toEqual({ ok: true, words: ["printf", "%s\\n", "", "x"] });
    expect(shellWords(`it"'"s`)).toEqual({ ok: true, words: ["it's"] });
    expect(shellWords("a\tb").ok).toBe(true);
  });
  it("reports an unclosed quote", () => {
    expect(shellWords("echo 'oops")).toEqual({ ok: false, error: "Unclosed single quote." });
    expect(shellWords('echo "oops')).toEqual({ ok: false, error: "Unclosed double quote." });
  });
  it("runs through sh -c when asked, and notices shell syntax", () => {
    expect(commandArgv("echo hi && ls | wc -l", true)).toEqual({
      ok: true,
      words: ["sh", "-c", "echo hi && ls | wc -l"],
    });
    expect(commandArgv("   ", false)).toEqual({ ok: false, error: "Enter a command." });
    expect(commandArgv("''x", false)).toEqual({ ok: true, words: ["x"] });
    expect(hasShellSyntax("echo hi && ls")).toBe(true);
    expect(hasShellSyntax("npm test")).toBe(false);
  });
  it("quotes words for the preview", () => {
    expect(quoteWord("npm")).toBe("npm");
    expect(quoteWord("hello from console")).toBe("'hello from console'");
    expect(quoteWord("it's")).toBe(`'it'\\''s'`);
    expect(quoteWord("")).toBe("''");
  });
});

describe("runner unavailability in a dropdown", () => {
  it("keeps the first sentence, cut to fit", () => {
    expect(shortReason("Not logged in. Run claude login on the daemon's machine, then restart.")).toBe(
      "Not logged in.",
    );
    expect(shortReason("x".repeat(80))).toHaveLength(60);
  });
});

describe("which start refusals belong under the working directory", () => {
  it("only those that carry details.cwd", async () => {
    const { isCwdRefusal } = await import("../src/features/sessions/NewSessionPage");
    const { ConsoleApiError } = await import("@viewportai/console/client");
    expect(isCwdRefusal(new ConsoleApiError(400, "daemon.invalid_request", "x", { cwd: "/Users" }))).toBe(true);
    expect(
      isCwdRefusal(
        new ConsoleApiError(400, "daemon.invalid_request", "x", {
          daemon: { code: "c", message: "m", details: { cwd: "/" } },
        }),
      ),
    ).toBe(true);
    // A sandbox or isolation message without a cwd stays in the general alert.
    expect(isCwdRefusal(new ConsoleApiError(422, "daemon.unavailable", "the sandbox is not installed", {}))).toBe(
      false,
    );
    expect(isCwdRefusal(new Error("isolation"))).toBe(false);
  });
});
