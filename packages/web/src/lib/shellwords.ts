/**
 * Split a command line the way a POSIX shell splits words, without running a shell: single quotes keep everything
 * literally, double quotes keep spaces and allow `\"`, `\\`, `\$` and `` \` `` escapes, a backslash outside quotes
 * escapes the next character. Operators (`&&`, `|`, `;`, `>`) are not interpreted: they stay plain words, and the
 * start form offers "Run through a shell" for them.
 */
export type ShellWords = { ok: true; words: string[] } | { ok: false; error: string };

export function shellWords(input: string): ShellWords {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < input.length && '"\\$`\n'.includes(input[i + 1]!)) {
        const next = input[++i]!;
        if (next !== "\n") word += next;
      } else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\") {
      if (i + 1 === input.length) return { ok: false, error: "Trailing backslash: escape a character or quote it." };
      const next = input[++i]!;
      if (next !== "\n") {
        word += next;
        inWord = true;
      }
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (quote) return { ok: false, error: `Unclosed ${quote === "'" ? "single" : "double"} quote.` };
  if (inWord) words.push(word);
  return { ok: true, words };
}

/** Shell operators that only mean something to a shell: a hint to offer "Run through a shell". */
export const hasShellSyntax = (input: string): boolean => /&&|\|\||[|;<>$`*?~]|\$\(/.test(input);

/** The argv a command session starts with: parsed words, or `sh -c <text>` when run through a shell. */
export function commandArgv(text: string, viaShell: boolean): ShellWords {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "Enter a command." };
  if (viaShell) return { ok: true, words: ["sh", "-c", trimmed] };
  const parsed = shellWords(trimmed);
  if (parsed.ok && !parsed.words[0]) return { ok: false, error: "Enter a command." };
  return parsed;
}

/** One word as a shell would need it typed, for the argv preview. */
export function quoteWord(word: string): string {
  if (word !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}
