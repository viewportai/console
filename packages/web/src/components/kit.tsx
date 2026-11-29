import * as TabsPrimitive from "@radix-ui/react-tabs";
import {
  RiCheckLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiInformationLine,
  RiScissorsCutLine,
  RiToolsLine,
} from "@remixicon/react";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { describeError } from "../lib/app";
import { cn } from "../ui/cn";
import { Visible } from "./text";

export type Tone = "ok" | "warn" | "danger" | "info" | "muted" | "off" | "ink";

/** Dot plus text: the one status treatment (DESIGN 9.3). */
export function StatusLabel({
  tone,
  children,
  pulse,
  className,
}: {
  tone: Tone;
  children: ReactNode;
  pulse?: boolean;
  className?: string;
}) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap text-sm", className)}>
      <span className="dot" data-tone={tone} data-pulse={pulse || undefined} aria-hidden="true" />
      {children}
    </span>
  );
}

export function Pill({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cn("pill", className)} data-tone={tone === "off" || tone === "ink" ? "muted" : tone}>
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function CopyButton({
  value,
  label = "Copy",
  className,
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1400);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      aria-label={done ? "Copied" : label}
      title={done ? "Copied" : label}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(
          () => setDone(true),
          () => setDone(false),
        );
      }}
      className={cn(
        "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted transition-colors hover:bg-surface-2 hover:text-ink",
        className,
      )}
    >
      {done ? <RiCheckLine size={14} /> : <RiFileCopyLine size={14} />}
    </button>
  );
}

/** A fingerprint in full, in groups of 4 (DESIGN 4.4): `vpd_k3x9 qm2a 7fpd ...`. Copyable. */
export function Fingerprint({
  groups,
  className,
  copy = true,
  size = "md",
}: {
  groups: readonly string[];
  className?: string;
  copy?: boolean;
  size?: "sm" | "md" | "lg";
}) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", className)}>
      <span
        className={cn(
          "font-mono tracking-[0.02em] [word-spacing:0.25em] break-words",
          size === "sm" ? "text-[12px]" : size === "lg" ? "text-[15px]" : "text-[13px]",
        )}
      >
        {groups.join(" ")}
      </span>
      {copy && <CopyButton value={groups.join("")} label="Copy fingerprint" />}
    </span>
  );
}

/** An id or digest shortened for tables, full on hover and copy. */
export function ShortId({ value, keep = 12, className }: { value: string; keep?: number; className?: string }) {
  const short = value.length > keep + 1 ? `${value.slice(0, keep)}…` : value;
  return (
    <span className={cn("font-mono text-[12px] text-muted", className)} title={value}>
      {short}
    </span>
  );
}

/**
 * A truncated value (DESIGN 5.3): a labeled chip with the field, the digest of the original (copyable) and, when
 * known, the size kept. Never rendered as if complete.
 */
export function TruncatedChip({
  path,
  digest,
  kept,
  className,
}: {
  path: string;
  digest?: string;
  kept?: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1.5 rounded-[3px] border border-warning-line bg-warning-soft px-1.5 py-[2px] text-[11.5px] leading-none text-warning-ink",
        className,
      )}
      data-truncated={path}
    >
      <RiScissorsCutLine size={12} aria-hidden="true" />
      <span className="font-medium">Truncated</span>
      <span className="font-mono">{path === "event" ? "fields" : path}</span>
      {kept && <span className="text-warning-ink/80">{kept} kept</span>}
      {digest && (
        <>
          <span className="truncate font-mono text-warning-ink/80" title={digest}>
            {digest.slice(0, 19)}…
          </span>
          <CopyButton value={digest} label="Copy digest of the original" className="h-4 w-4 hover:bg-transparent" />
        </>
      )}
    </span>
  );
}

export function PageHeader({
  title,
  crumbs,
  actions,
  meta,
  className,
}: {
  title: ReactNode;
  crumbs?: ReactNode;
  actions?: ReactNode;
  meta?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("flex flex-col gap-3 border-b border-border px-4 py-3 md:px-6 md:py-4", className)}>
      {crumbs && <div className="flex min-w-0 items-center gap-1.5 text-sm text-muted">{crumbs}</div>}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="truncate text-[17px] font-medium tracking-[-0.01em]">{title}</h1>
          {meta && <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">{meta}</div>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}

export function Empty({
  icon,
  title,
  children,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-6 py-16 text-center", className)}>
      {icon && (
        <div className="mb-4 grid h-10 w-10 place-items-center rounded-md border border-border bg-surface text-muted">
          {icon}
        </div>
      )}
      <p className="text-[15px] font-medium">{title}</p>
      {children && <div className="mt-1.5 max-w-md text-sm leading-relaxed text-muted">{children}</div>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

/** An API error in plain words. `console.not_supported` gets its own state with the server's message verbatim. */
export function ErrorState({ error, className, retry }: { error: unknown; className?: string; retry?: () => void }) {
  const e = describeError(error);
  if (e.code === "console.not_supported") return <NotSupported message={e.message} className={className} />;
  if (e.code === "console.rate_limited" || e.status === 429) return <Busy className={className} retry={retry} />;
  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-3 rounded-md border border-danger-line bg-danger-soft px-4 py-3 text-sm text-danger-ink",
        className,
      )}
    >
      <RiErrorWarningLine size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="[overflow-wrap:anywhere]">
          <Visible text={e.message} />
        </p>
        <p className="mt-0.5 font-mono text-[11.5px] opacity-80">{e.code}</p>
      </div>
      {retry && (
        <button type="button" onClick={retry} className="shrink-0 text-sm font-medium underline underline-offset-4">
          Retry
        </button>
      )}
    </div>
  );
}

/** A per-principal read limit (429): a pause, not a failure. */
export function Busy({ className, retry }: { className?: string; retry?: () => void }) {
  return (
    <div
      role="status"
      className={cn("flex items-start gap-3 rounded-md border border-border bg-surface px-4 py-3 text-sm", className)}
      data-state="rate-limited"
    >
      <span className="dot mt-1.5" data-tone="muted" data-pulse aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">Console is busy</p>
        <p className="mt-0.5 text-muted">Too many reads at once from this session. It tries again in a moment.</p>
      </div>
      {retry && (
        <button type="button" onClick={retry} className="shrink-0 text-sm font-medium underline underline-offset-4">
          Try now
        </button>
      )}
    </div>
  );
}

export function NotSupported({ message, className }: { message: string; className?: string }) {
  return (
    <div
      className={cn("flex items-start gap-3 rounded-md border border-border bg-surface px-4 py-3 text-sm", className)}
      data-state="not-supported"
    >
      <RiToolsLine size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden="true" />
      <div>
        <p className="font-medium">Not supported yet</p>
        <p className="mt-0.5 text-muted [overflow-wrap:anywhere]">
          <Visible text={message} />
        </p>
      </div>
    </div>
  );
}

export function Notice({
  tone = "info",
  title,
  children,
  className,
  icon,
}: {
  tone?: "info" | "warn" | "danger" | "ok";
  title?: ReactNode;
  children?: ReactNode;
  className?: string;
  icon?: ReactNode;
}) {
  const tones = {
    info: "border-border bg-surface text-ink",
    warn: "border-warning-line bg-warning-soft text-warning-ink",
    danger: "border-danger-line bg-danger-soft text-danger-ink",
    ok: "border-success-line bg-success-soft text-success-ink",
  };
  return (
    <div
      role={tone === "danger" ? "alert" : undefined}
      className={cn("flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-sm", tones[tone], className)}
    >
      <span className="mt-[1px] shrink-0">
        {icon ?? (tone === "info" ? <RiInformationLine size={16} /> : <RiErrorWarningLine size={16} />)}
      </span>
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {title && <p className="font-medium">{title}</p>}
        {children && <div className={cn(title && "mt-0.5", "leading-relaxed")}>{children}</div>}
      </div>
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-sm bg-surface-2 motion-reduce:animate-none", className)} />;
}

export function SkeletonRows({ rows = 6 }: { rows?: number }) {
  return (
    <div className="space-y-3 p-4 md:p-6" aria-busy="true" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholders
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="h-3 w-3 rounded-full" />
          <Skeleton className="h-3 w-40" />
          <Skeleton className="h-3 flex-1" />
          <Skeleton className="h-3 w-16" />
        </div>
      ))}
    </div>
  );
}

/** Underlined tabs, like the landing's run illustration. */
export function Tabs({ className, ...props }: ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root className={className} {...props} />;
}

export function TabList({ className, ...props }: ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      className={cn("scrollbar-thin flex items-end gap-5 overflow-x-auto border-b border-border", className)}
      {...props}
    />
  );
}

export function Tab({ className, ...props }: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        "-mb-px inline-flex h-10 shrink-0 items-center gap-1.5 border-b-2 border-transparent text-sm text-muted transition-colors hover:text-ink data-[state=active]:border-ink data-[state=active]:font-medium data-[state=active]:text-ink",
        className,
      )}
      {...props}
    />
  );
}

export const TabPanel = TabsPrimitive.Content;

/** A segmented control (attempts, filters). */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  className,
  as = "radio",
}: {
  value: T;
  options: readonly { value: T; label: ReactNode; count?: number }[];
  onChange: (v: T) => void;
  label: string;
  className?: string;
  /** `tab` when it switches between views of the same list (role tablist / tab, aria-selected). */
  as?: "radio" | "tab";
}) {
  const box = cn("inline-flex h-8 items-center rounded-md border border-border bg-surface-2/60 p-0.5", className);
  const buttonClass = (on: boolean) =>
    cn(
      "inline-flex h-[26px] items-center gap-1.5 rounded-[3px] px-2.5 text-[13px] text-muted transition-colors hover:text-ink",
      on && "bg-surface text-ink shadow-xs",
    );
  const content = (o: (typeof options)[number]) => (
    <>
      {o.label}
      {o.count !== undefined && (
        <span className={cn("font-mono text-[11px]", value === o.value ? "text-muted" : "text-faint")}>{o.count}</span>
      )}
    </>
  );
  if (as === "tab")
    return (
      <div role="tablist" aria-label={label} className={box}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={value === o.value}
            onClick={() => onChange(o.value)}
            className={buttonClass(value === o.value)}
          >
            {content(o)}
          </button>
        ))}
      </div>
    );
  return (
    <div role="radiogroup" aria-label={label} className={box}>
      {options.map((o) => (
        // biome-ignore lint/a11y/useSemanticElements: a segmented control styled as buttons
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={buttonClass(value === o.value)}
        >
          {content(o)}
        </button>
      ))}
    </div>
  );
}

/**
 * A modal on the native `<dialog>` (focus trap, Escape, inert background) with no style injection, so it works
 * under the strict CSP where scroll-lock libraries that write `<style>` tags would not.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  footer,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    } else if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={cn("vdialog", className)}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      aria-labelledby="dialog-title"
    >
      {open && (
        <div className="flex max-h-[min(80dvh,720px)] flex-col">
          <div className="border-b border-border px-5 py-3.5">
            <h2 id="dialog-title" className="text-[15px] font-medium">
              {title}
            </h2>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          {footer && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
              {footer}
            </div>
          )}
        </div>
      )}
    </dialog>
  );
}

/** A labeled row in a key-value list (`dl`). */
export function KV({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-1 border-t border-border px-4 py-2.5 first:border-t-0 sm:grid-cols-[180px_1fr] sm:gap-4",
        className,
      )}
    >
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="m-0 min-w-0 text-sm [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export function KVList({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={cn("m-0 rounded-md border border-border bg-surface", className)}>{children}</dl>;
}

export function SectionTitle({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-2.5 flex items-center justify-between gap-3">
      <h2 className="text-xs font-medium tracking-[0.04em] text-muted">{children}</h2>
      {actions}
    </div>
  );
}
