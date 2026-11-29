import { type ReactNode, useMemo, useState } from "react";
import { type JsonLine, jsonLines, quote } from "../lib/json";
import { segments, type VisibleOptions } from "../lib/visible";
import { cn } from "../ui/cn";

/**
 * Untrusted text, rendered as text with hidden characters labeled (DESIGN 6.4, 11 rows 2 and 3). Every string a
 * daemon, agent, HITL gate or results file controls goes through this or `JsonView`, never through HTML.
 */
export function Visible({ text, className, newlines, tabs }: { text: string; className?: string } & VisibleOptions) {
  const parts = useMemo(() => segments(text, { newlines, tabs }), [text, newlines, tabs]);
  return (
    <span className={className}>
      {parts.map((p, i) =>
        "hidden" in p ? (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
            key={i}
            className="hidden-char"
            title={`Hidden character U+${p.hidden.toString(16).toUpperCase().padStart(4, "0")}`}
            data-hidden-char={p.label}
          >
            {p.label}
          </span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
          <span key={i}>{p.text}</span>
        ),
      )}
    </span>
  );
}

const LINE_LIMIT = 400;

/** A HITL redaction placeholder (`[redacted]`, `[redacted sha256:<hex>]`, `[redacted hmac:<hex>]`): never shown as if it were the value. */
export const REDACTED = /^\[redacted( [a-z0-9]+:[0-9a-f]{6,128})?\]$/;
const REDACTED_ANYWHERE = /\[redacted(?: [a-z0-9]+:[0-9a-f]{6,128})?\]/g;

/**
 * A string split into its text and the redaction placeholders inside it. A redactor can blank part of a string
 * (`authorization=[redacted]`): the placeholder is flagged even then, so nobody reads the rest as the whole value.
 */
export function redactionSegments(text: string): { text: string; redacted: boolean }[] {
  const out: { text: string; redacted: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(REDACTED_ANYWHERE)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), redacted: false });
    out.push({ text: m[0], redacted: true });
    at = m.index + m[0].length;
  }
  if (at < text.length || out.length === 0) out.push({ text: text.slice(at), redacted: false });
  return out;
}

function Line({ line, redacted, redactedTitle }: { line: JsonLine; redacted: boolean; redactedTitle: string }) {
  return (
    <>
      {line.map((tok, i) => {
        const key = `${i}:${tok.t}`;
        if (tok.t === "ws") return <span key={key}>{tok.v}</span>;
        if (tok.t === "k")
          return (
            <span key={key} className="k">
              <Visible text={quote(tok.v)} />
            </span>
          );
        if (tok.t === "s" && redacted && REDACTED.test(tok.v))
          return (
            <span key={key} className="redacted" data-redacted title={redactedTitle}>
              {tok.v}
            </span>
          );
        if (tok.t === "s" && redacted && redactionSegments(tok.v).some((p) => p.redacted)) {
          // Part of the string is hidden: the visible text stays a string, each placeholder is flagged.
          const inner = quote(tok.v).slice(1, -1);
          return (
            <span key={key} className="s" data-partly-redacted>
              &quot;
              {redactionSegments(inner).map((p, j) =>
                p.redacted ? (
                  // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
                  <span key={j} className="redacted" data-redacted title={redactedTitle}>
                    {p.text}
                  </span>
                ) : (
                  // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
                  <Visible key={j} text={p.text} />
                ),
              )}
              &quot;
            </span>
          );
        }
        if (tok.t === "s")
          return (
            <span key={key} className="s">
              <Visible text={quote(tok.v)} />
            </span>
          );
        return (
          <span key={key} className={tok.t}>
            {tok.v}
          </span>
        );
      })}
    </>
  );
}

/**
 * Pretty-printed JSON in the landing's warm monochrome code theme, with hidden characters labeled. Long values show
 * the first 400 lines and say how many more there are: the full value is one click away, never silently cut.
 */
export function JsonView({
  value,
  className,
  wrap = true,
  limit = LINE_LIMIT,
  redacted = false,
  redactedTitle = "Redacted by the gate before it reached Console",
}: {
  value: unknown;
  /** The source says it redacted these values: only then does a placeholder render as redacted. */
  redacted?: boolean;
  /** What a placeholder's tooltip says hid it. */
  redactedTitle?: string;
  className?: string;
  wrap?: boolean;
  limit?: number;
}) {
  const lines = useMemo(() => jsonLines(value), [value]);
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(0, limit);
  return (
    <div className={cn("json", className)}>
      <pre className={cn("m-0", wrap ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : "overflow-x-auto")}>
        {shown.map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
          <div key={i}>
            <Line line={line} redacted={redacted} redactedTitle={redactedTitle} />
          </div>
        ))}
      </pre>
      {!all && lines.length > limit && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="mt-2 text-xs font-medium text-ink underline underline-offset-4"
        >
          Show all {lines.length.toLocaleString("en-US")} lines ({(lines.length - limit).toLocaleString("en-US")} more)
        </button>
      )}
    </div>
  );
}

/** Agent prose: a small, safe Markdown subset rendered as React elements. No HTML, no images, no live links. */
export function AgentText({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  return (
    <div className={cn("space-y-2 text-[14px] leading-relaxed [overflow-wrap:anywhere]", className)}>
      {blocks.map((b, i) => {
        const key = i;
        if (b.kind === "code")
          return (
            <pre
              key={key}
              className="json overflow-x-auto rounded-md border border-border bg-surface-2/50 px-3 py-2 text-[12px]"
            >
              <Visible text={b.text} newlines tabs />
            </pre>
          );
        if (b.kind === "list")
          return (
            <ul key={key} className="ml-4 list-disc space-y-0.5 marker:text-faint">
              {b.items.map((item, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: list items are positional
                <li key={j}>
                  <Inline text={item} />
                </li>
              ))}
            </ul>
          );
        if (b.kind === "heading")
          return (
            <p key={key} className="font-medium">
              <Inline text={b.text} />
            </p>
          );
        return (
          <p key={key} className="whitespace-pre-wrap">
            <Inline text={b.text} />
          </p>
        );
      })}
    </div>
  );
}

type Block =
  | { kind: "p"; text: string }
  | { kind: "code"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "heading"; text: string };

export function parseBlocks(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.split("\n");
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: "p", text: para.join("\n") });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) code.push(lines[i++]!);
      out.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      flush();
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*[-*]\s+/, ""));
      i--;
      out.push({ kind: "list", items });
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      flush();
      out.push({ kind: "heading", text: line.replace(/^#{1,6}\s+/, "") });
      continue;
    }
    if (line.trim() === "") flush();
    else para.push(line);
  }
  flush();
  return out;
}

/**
 * Inline code and bold. Links stay text (DESIGN 6.4: agent text never renders as links), and image syntax shows
 * as its alt text plus the URL, so nothing auto-loads.
 */
export function Inline({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(!\[[^\]\n]*\]\([^)\s]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null = re.exec(text);
  while (m !== null) {
    if (m.index > last) parts.push(<Visible key={`t${last}`} text={text.slice(last, m.index)} newlines tabs />);
    const tok = m[0];
    if (m[1])
      parts.push(
        <code key={`c${m.index}`} className="rounded-sm bg-surface-2 px-1 py-px font-mono text-[0.9em]">
          <Visible text={tok.slice(1, -1)} />
        </code>,
      );
    else if (m[2])
      parts.push(
        <strong key={`b${m.index}`} className="font-medium">
          <Visible text={tok.slice(2, -2)} />
        </strong>,
      );
    else
      parts.push(
        <span key={`i${m.index}`} className="text-muted" title="Images in agent text never load">
          [image: <Visible text={tok} />]
        </span>,
      );
    last = m.index + tok.length;
    m = re.exec(text);
  }
  if (last < text.length) parts.push(<Visible key={`t${last}`} text={text.slice(last)} newlines tabs />);
  return <>{parts}</>;
}
