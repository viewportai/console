import { RiCheckboxCircleLine, RiLinkM, RiLoader4Line, RiShieldKeyholeLine } from "@remixicon/react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { DaemonView, PairingPreview } from "@viewportai/console/client";
import { useEffect, useRef, useState } from "react";
import { ErrorState, Fingerprint, KV, KVList, Notice, PageHeader } from "../../components/kit";
import { Visible } from "../../components/text";
import { describeError, useApp } from "../../lib/app";
import { clearCaptured, onFragment, readCaptured } from "../../lib/fragment";
import { qk } from "../../lib/queries";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";

export interface PairResultData {
  daemon: DaemonView;
  daemon_fingerprint: string[];
  console_fingerprint: string[];
  warnings: string[];
}

type Step =
  | { step: "empty" }
  | { step: "previewing" }
  | { step: "invalid"; error: unknown }
  | { step: "confirm"; preview: PairingPreview }
  | { step: "pairing"; preview: PairingPreview; since: number }
  | { step: "failed"; preview: PairingPreview; error: unknown }
  | { step: "done"; result: PairResultData };

/** What a failed pairing means, in the words DESIGN 4.4 and 4.7 give. */
export function pairFailure(error: unknown): { title: string; body: string; retry: boolean } {
  const e = describeError(error);
  const claimed = JSON.stringify((error as { details?: unknown })?.details ?? "");
  if (e.message.includes("pair_not_confirmed") || claimed.includes("pair_not_confirmed"))
    return {
      title: "Not confirmed on the daemon",
      body: "The daemon's operator refused or did not confirm in time (an unverified reason). The link is still unused until it expires: try again with the same link.",
      retry: true,
    };
  if (e.message.includes("pair_offer_invalid") || claimed.includes("pair_offer_invalid"))
    return {
      title: "This link is used or expired",
      body: "If you did not use it, run `viewport-daemon peers ls` on the daemon and revoke anything you don't recognize.",
      retry: false,
    };
  if (e.code === "console.pair_target_forbidden")
    return { title: "Console will not dial that address", body: e.message, retry: false };
  return { title: "Pairing failed", body: e.message, retry: true };
}

/**
 * `/pair` (DESIGN 4.2 to 4.4). The fragment was read and stripped from history before the router started. The
 * confirmation data is computed on the server from the link with nothing dialed; the admin compares full
 * fingerprints in groups of 4 (per-group confirmation when the daemon runs with `--confirm`) before Console dials.
 */
export function PairPage() {
  const { client, perms, me } = useApp();
  const queries = useQueryClient();
  const navigate = useNavigate();
  const [state, setState] = useState<Step>({ step: "empty" });
  const [link, setLink] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [compare, setCompare] = useState(false);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const started = useRef(false);

  const preview = async (raw: string) => {
    const full = `${window.location.origin}/pair#${raw}`;
    setLink(full);
    setState({ step: "previewing" });
    try {
      const p = await client.daemons.preview(full);
      setState({ step: "confirm", preview: p });
    } catch (error) {
      setState({ step: "invalid", error });
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const captured = readCaptured("/pair");
    if (captured && perms.admin) void preview(captured.raw);
  }, []);

  // A pair link opened in a tab already on /pair arrives as a hash change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: preview is stable enough for an event handler
  useEffect(
    () =>
      onFragment((path) => {
        const captured = path === "/pair" ? readCaptured("/pair") : undefined;
        if (captured && perms.admin) void preview(captured.raw);
      }),
    [perms.admin],
  );

  const pair = async (p: PairingPreview) => {
    if (!link) return;
    setState({ step: "pairing", preview: p, since: Date.now() });
    try {
      const result = await client.daemons.pair(link);
      clearCaptured("/pair");
      setLink(null);
      await queries.invalidateQueries({ queryKey: qk.daemons });
      setState({ step: "done", result });
    } catch (error) {
      setState({ step: "failed", preview: p, error });
    }
  };

  if (!perms.admin)
    return (
      <div>
        <PageHeader title="Pair a daemon" />
        <div className="p-4 md:p-6">
          <Notice tone="warn">
            Pairing needs an admin. Signed in as <span className="font-mono">{me.by}</span> ({me.role}).
          </Notice>
        </div>
      </div>
    );

  const groups =
    state.step === "confirm" || state.step === "pairing" || state.step === "failed"
      ? state.preview.daemon_fingerprint
      : [];
  const allChecked = !compare || groups.every((_, i) => checked.has(i));

  return (
    <div>
      <PageHeader
        title="Pair a daemon"
        crumbs={
          <>
            <Link to="/daemons" className="hover:text-ink">
              Daemons
            </Link>
            <span className="text-faint">/</span>
          </>
        }
      />
      <div className="mx-auto max-w-[760px] p-4 md:p-6">
        {state.step === "empty" && (
          <form
            className="rounded-lg border border-border p-5"
            onSubmit={(e) => {
              e.preventDefault();
              const frag = pasted.trim().split("#")[1];
              if (frag) void preview(frag);
            }}
          >
            <p className="flex items-center gap-2 font-medium">
              <RiLinkM size={16} /> Paste a pair link
            </p>
            <p className="mt-1 text-sm text-muted">
              On the daemon's machine, <code className="font-mono text-[12.5px] text-ink">viewport-daemon pair</code>{" "}
              prints a link. Open it here, or paste it.
            </p>
            <div className="mt-3 flex gap-2">
              <input
                className="field font-mono text-[12.5px]"
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder="https://console.example/pair#v=1&k=..."
                aria-label="Pair link"
                autoComplete="off"
                spellCheck={false}
              />
              <Button type="submit" disabled={!pasted.includes("#")}>
                Review
              </Button>
            </div>
          </form>
        )}
        {state.step === "previewing" && (
          <p className="flex items-center gap-2 text-sm text-muted">
            <RiLoader4Line size={15} className="animate-spin motion-reduce:animate-none" /> Reading the link
          </p>
        )}
        {state.step === "invalid" && (
          <div className="space-y-3">
            <ErrorState error={state.error} />
            <Button variant="secondary" size="sm" onClick={() => setState({ step: "empty" })}>
              Paste another link
            </Button>
          </div>
        )}
        {(state.step === "confirm" || state.step === "pairing" || state.step === "failed") && (
          <div className="rounded-lg border border-border" data-testid="pair-confirm">
            <div className="flex items-center gap-2.5 border-b border-border px-5 py-3.5">
              <RiShieldKeyholeLine size={17} />
              <h2 className="font-medium">Check before you pair</h2>
            </div>
            <dl className="m-0">
              <KV label="Name (from the link, unverified)">
                {state.preview.name ? (
                  <Visible text={state.preview.name} />
                ) : (
                  <span className="text-muted">none given</span>
                )}
              </KV>
              <KV label="Daemon fingerprint">
                <FingerprintGroups
                  groups={groups}
                  compare={compare}
                  checked={checked}
                  onToggle={(i) => setChecked((s) => toggle(s, i))}
                />
              </KV>
              <KV label="This Console">
                <Fingerprint groups={state.preview.console_fingerprint} />
              </KV>
              <KV label="Reach it via">
                {state.preview.targets.direct && (
                  <span className="block font-mono text-[12.5px]">
                    direct <Visible text={state.preview.targets.direct} />
                  </span>
                )}
                {state.preview.targets.relay && (
                  <span className="block font-mono text-[12.5px]">
                    relay <Visible text={state.preview.targets.relay} />
                  </span>
                )}
              </KV>
              <KV label="Role">Set by the daemon, shown after pairing</KV>
            </dl>
            <div className="space-y-3 border-t border-border px-5 py-4">
              <label className="flex items-start gap-2.5 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-ink"
                  checked={compare}
                  onChange={(e) => {
                    setCompare(e.target.checked);
                    setChecked(new Set());
                  }}
                />
                <span>
                  The daemon was started with <span className="font-mono">--confirm</span> and printed its fingerprint.
                  Compare every group with what it prints, and check each one.
                </span>
              </label>
              <p className="text-xs leading-relaxed text-muted">
                Compare all 26 characters. A prefix match proves nothing: whoever substituted a link can grind a key
                that matches the first few. Do not pair if anything differs.
              </p>
              {state.step === "pairing" && <WaitingForOperator since={state.since} />}
              {state.step === "failed" && <PairFailure error={state.error} />}
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <Button
                  variant="ghost"
                  onClick={() => {
                    clearCaptured("/pair");
                    void navigate({ to: "/daemons" });
                  }}
                  disabled={state.step === "pairing"}
                >
                  Cancel
                </Button>
                <Button
                  onClick={() => void pair(state.preview)}
                  loading={state.step === "pairing"}
                  disabled={!allChecked || (state.step === "failed" && !pairFailure(state.error).retry)}
                >
                  {state.step === "failed" ? "Try again" : "Pair"}
                </Button>
              </div>
            </div>
          </div>
        )}
        {state.step === "done" && (
          <div className="rounded-lg border border-border p-5" data-testid="pair-result">
            <PairResult result={state.result} />
            <div className="mt-5 flex justify-end">
              <Button asChild>
                <Link to="/daemons/$daemonId" params={{ daemonId: state.result.daemon.daemon_id }}>
                  Open daemon
                </Link>
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function toggle(s: Set<number>, i: number) {
  const n = new Set(s);
  if (n.has(i)) n.delete(i);
  else n.add(i);
  return n;
}

function FingerprintGroups({
  groups,
  compare,
  checked,
  onToggle,
}: {
  groups: string[];
  compare: boolean;
  checked: Set<number>;
  onToggle: (i: number) => void;
}) {
  if (!compare) return <Fingerprint groups={groups} size="lg" />;
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="fingerprint-groups">
      {groups.map((g, i) => (
        <label
          // biome-ignore lint/suspicious/noArrayIndexKey: a group's position is its identity
          key={`${i}:${g}`}
          className={cn(
            "inline-flex cursor-pointer items-center gap-1.5 rounded-[4px] border px-2 py-1 font-mono text-[14px]",
            checked.has(i) ? "border-success-line bg-success-soft text-success-ink" : "border-border-strong bg-surface",
          )}
        >
          <input
            type="checkbox"
            className="accent-ink"
            checked={checked.has(i)}
            onChange={() => onToggle(i)}
            aria-label={`Group ${i + 1} matches: ${g}`}
          />
          {g}
        </label>
      ))}
    </div>
  );
}

/** With `--confirm` the daemon holds Console's hello until its operator decides, for up to 120 s (DESIGN 4.4). */
function WaitingForOperator({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const s = Math.floor((now - since) / 1000);
  return (
    <p
      className="flex items-start gap-2 rounded-md bg-surface-2/60 px-3 py-2 text-sm"
      role="status"
      data-testid="pair-waiting"
    >
      <RiLoader4Line size={15} className="mt-0.5 shrink-0 animate-spin motion-reduce:animate-none" />
      <span>
        {s < 3 ? "Connecting to the daemon" : "Waiting for the operator to confirm on the daemon"}
        {s >= 3 && (
          <span className="text-muted">
            {" "}
            ({Math.max(0, 120 - s)} s left). If it was started without --confirm, this finishes by itself.
          </span>
        )}
      </span>
    </p>
  );
}

function PairFailure({ error }: { error: unknown }) {
  const f = pairFailure(error);
  return (
    <Notice tone="danger" title={f.title}>
      <Visible text={f.body} />
    </Notice>
  );
}

/** After pairing: both fingerprints again and the role from the daemon (DESIGN 4.4). */
export function PairResult({ result }: { result: PairResultData }) {
  return (
    <div className="space-y-4">
      <p className="flex items-center gap-2 font-medium text-success-ink">
        <RiCheckboxCircleLine size={18} /> Paired <Visible text={result.daemon.name ?? result.daemon.daemon_id} />
      </p>
      <KVList>
        <KV label="Daemon fingerprint">
          <Fingerprint groups={result.daemon_fingerprint} />
        </KV>
        <KV label="This Console">
          <Fingerprint groups={result.console_fingerprint} />
        </KV>
        <KV label="Console's role">{result.daemon.role}</KV>
      </KVList>
      {result.warnings.map((w) => (
        <Notice key={w} tone="warn">
          <Visible text={w} />
        </Notice>
      ))}
    </div>
  );
}
