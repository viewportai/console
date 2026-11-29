import { RiAddLine, RiComputerLine, RiDeleteBinLine, RiLinkM, RiServerLine } from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import type { DaemonView } from "@viewportai/console/client";
import { useMemo, useState } from "react";
import {
  CopyButton,
  Dialog,
  Empty,
  ErrorState,
  Fingerprint,
  KV,
  KVList,
  Notice,
  PageHeader,
  Pill,
  SectionTitle,
  SkeletonRows,
} from "../../components/kit";
import { ConnectionLabel, connectionInfo } from "../../components/status";
import { Visible } from "../../components/text";
import { describeError, useApp } from "../../lib/app";
import { groupFingerprint } from "../../lib/fingerprint";
import { setCaptured } from "../../lib/fragment";
import { daemonsQuery, qk, sessionsQuery } from "../../lib/queries";
import { formatDuration, formatTime, relativeTime } from "../../lib/time";
import { Button } from "../../ui/button";
import { PairResult, type PairResultData } from "../pair/PairPage";

/** The isolation warning: plain, conditional, and never claiming a sandbox the daemon does not enforce. */
export function isolationWarning(d: Pick<DaemonView, "child_isolation" | "name" | "daemon_id">): string | undefined {
  if (d.child_isolation !== "none") return undefined;
  return `Agents on ${d.name ?? d.daemon_id} run without isolation. If they run as the same OS user, they can read the daemon's home and this Console's key.`;
}

/** Paired daemons (DESIGN 4, 9.2): connection, role, runners, fingerprint; pair by link or this machine. */
export function DaemonsPage() {
  const { client, perms } = useApp();
  const daemons = useQuery(daemonsQuery(client));
  const sessions = useQuery(sessionsQuery(client, { status: "starting,running,waiting_input,waiting_approval" }));
  const navigate = useNavigate();
  const queries = useQueryClient();
  const [paste, setPaste] = useState(false);
  const [link, setLink] = useState("");
  const [local, setLocal] = useState<{ busy: boolean; error?: unknown; result?: PairResultData }>({ busy: false });
  const running = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of sessions.data?.sessions ?? []) m.set(s.daemon_id, (m.get(s.daemon_id) ?? 0) + 1);
    return m;
  }, [sessions.data]);

  const pairLocal = async () => {
    setLocal({ busy: true });
    try {
      const result = await client.daemons.pairLocal();
      await queries.invalidateQueries({ queryKey: qk.daemons });
      setLocal({ busy: false, result });
    } catch (error) {
      setLocal({ busy: false, error });
    }
  };

  const openPaste = () => {
    const fragment = link.trim().split("#")[1];
    if (!fragment) return;
    // The link's secret never goes into the URL bar: hand the fragment to /pair in memory.
    setCaptured("/pair", fragment);
    setPaste(false);
    setLink("");
    void navigate({ to: "/pair" });
  };

  return (
    <div>
      <PageHeader
        title="Daemons"
        meta={<span>Machines that run your agents, paired with this Console.</span>}
        actions={
          perms.admin && (
            <>
              <Button variant="secondary" size="sm" onClick={() => setPaste(true)}>
                <RiLinkM size={15} /> Paste link
              </Button>
              <Button size="sm" loading={local.busy} onClick={() => void pairLocal()}>
                <RiComputerLine size={15} /> Pair this machine
              </Button>
            </>
          )
        }
      />
      {local.error ? (
        <div className="px-4 pt-4 md:px-6">
          <PairLocalError error={local.error} />
        </div>
      ) : null}
      {daemons.isPending ? (
        <SkeletonRows rows={3} />
      ) : daemons.error ? (
        <div className="p-4 md:p-6">
          <ErrorState error={daemons.error} />
        </div>
      ) : daemons.data.length === 0 ? (
        <Empty
          icon={<RiServerLine size={18} />}
          title="No daemons paired"
          action={
            perms.admin && (
              <Button size="sm" onClick={() => setPaste(true)}>
                <RiAddLine size={15} /> Pair a daemon
              </Button>
            )
          }
        >
          On another machine run <code className="font-mono text-[12px] text-ink">viewport-daemon pair</code> and open
          the link it prints here.
        </Empty>
      ) : (
        <>
          <div className="hidden h-8 items-center gap-x-6 border-b border-border px-6 text-xs font-medium text-muted md:grid md:grid-cols-[minmax(180px,1.2fr)_110px_minmax(200px,1fr)_minmax(160px,1fr)_90px]">
            <span>Daemon</span>
            <span>Console's role</span>
            <span>Connection</span>
            <span>Runners</span>
            <span className="text-right">Sessions</span>
          </div>
          <ul className="divide-y divide-border border-b border-border" data-testid="daemons">
            {daemons.data.map((d) => (
              <DaemonRow key={d.daemon_id} d={d} running={running.get(d.daemon_id) ?? 0} />
            ))}
          </ul>
        </>
      )}
      <Dialog
        open={paste}
        onClose={() => setPaste(false)}
        title="Pair a daemon from a link"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setPaste(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={!link.includes("#")} onClick={openPaste}>
              Review
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            openPaste();
          }}
        >
          <label htmlFor="pairlink" className="label">
            The link <span className="font-mono">viewport-daemon pair</span> printed
          </label>
          <input
            id="pairlink"
            className="field font-mono text-[12.5px]"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://console.example/pair#v=1&k=..."
            autoComplete="off"
            spellCheck={false}
          />
          <p className="mt-2 text-xs text-muted">
            Nothing is dialed until you confirm the fingerprints on the next screen.
          </p>
        </form>
      </Dialog>
      <Dialog open={!!local.result} onClose={() => setLocal({ busy: false })} title="Paired this machine's daemon">
        {local.result && <PairResult result={local.result} />}
      </Dialog>
    </div>
  );
}

function PairLocalError({ error }: { error: unknown }) {
  const e = describeError(error);
  if (e.code === "console.forbidden" || /local_pairing|forbidden/i.test(e.message))
    return (
      <Notice tone="warn" title="This daemon does not allow local pairing">
        Run <code className="font-mono">viewport-daemon pair</code> on it and paste the link instead.
      </Notice>
    );
  return <ErrorState error={error} />;
}

function DaemonRow({ d, running }: { d: DaemonView; running: number }) {
  const warn = isolationWarning(d);
  const info = connectionInfo(d);
  return (
    <li>
      <Link
        to="/daemons/$daemonId"
        params={{ daemonId: d.daemon_id }}
        className="grid grid-cols-1 gap-x-6 gap-y-1.5 px-4 py-3.5 hover:bg-surface-2/40 md:grid-cols-[minmax(180px,1.2fr)_110px_minmax(200px,1fr)_minmax(160px,1fr)_90px] md:items-center md:px-6"
        data-daemon={d.daemon_id}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="dot" data-tone={info.tone} aria-hidden="true" />
          <span className="min-w-0">
            <span className="block truncate font-medium">
              <Visible text={d.name ?? d.daemon_id} />
            </span>
            <span className="block truncate font-mono text-[11.5px] text-muted" title={d.daemon_id}>
              {groupFingerprint(d.daemon_id).slice(0, 2).join(" ")}…
            </span>
          </span>
        </span>
        <span>
          <Pill tone={d.role === "controller" ? "muted" : "info"}>{d.role}</Pill>
        </span>
        <span className="min-w-0 text-sm">
          <ConnectionLabel daemon={d} />
          {d.connection.status === "refused" && (
            <span className="block truncate text-xs text-muted">retrying with backoff</span>
          )}
        </span>
        <span className="truncate font-mono text-[12px] text-muted">
          {d.runners.length ? d.runners.map((r) => r.name).join(", ") : "runners appear when online"}
        </span>
        <span className="text-sm text-muted md:text-right">{running} running</span>
        {warn && (
          <span className="md:col-span-5">
            <span className="inline-flex items-start gap-1.5 text-xs text-warning-ink" data-isolation="none">
              <span className="dot mt-[5px] !h-1.5 !w-1.5" data-tone="warn" /> <Visible text={warn} />
            </span>
          </span>
        )}
      </Link>
    </li>
  );
}

export function DaemonDetailPage() {
  const { daemonId } = useParams({ from: "/daemons/$daemonId" });
  const { client, perms, me } = useApp();
  const queries = useQueryClient();
  const navigate = useNavigate();
  const daemons = useQuery(daemonsQuery(client));
  const d = daemons.data?.find((x) => x.daemon_id === daemonId);
  const [name, setName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [remove, setRemove] = useState<{
    open: boolean;
    busy?: boolean;
    result?: { left: boolean; command?: string };
    error?: unknown;
  }>({ open: false });

  if (daemons.isPending) return <SkeletonRows rows={4} />;
  if (!d) return <Empty icon={<RiServerLine size={18} />} title="No such daemon" />;
  const warn = isolationWarning(d);
  const info = connectionInfo(d);

  return (
    <div>
      <PageHeader
        crumbs={
          <>
            <Link to="/daemons" className="hover:text-ink">
              Daemons
            </Link>
            <span className="text-faint">/</span>
          </>
        }
        title={<Visible text={d.name ?? d.daemon_id} className="daemon-name" />}
        meta={
          <>
            <ConnectionLabel daemon={d} />
            <Pill tone="muted">{d.role}</Pill>
            {d.version && (
              <span className="font-mono text-[12.5px]">
                daemon <Visible text={d.version} />
              </span>
            )}
          </>
        }
        actions={
          perms.admin && (
            <Button variant="secondary" size="sm" onClick={() => setRemove({ open: true })}>
              <RiDeleteBinLine size={15} /> Remove
            </Button>
          )
        }
      />
      <div className="grid gap-6 p-4 md:p-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          {warn && (
            <Notice tone="warn" title="No child isolation">
              <Visible text={warn} />
            </Notice>
          )}
          {d.connection.status === "refused" && (
            <Notice tone="danger" title="Refused (unverified)">
              {d.connection.reason.details?.reject &&
              (d.connection.reason.details.reject as { code?: string }).code === "daemon.peer_unknown" ? (
                <>
                  The daemon refused this Console (unauthenticated message). If you revoked it, remove it here; if not,
                  check the relay.
                </>
              ) : (
                <>
                  <Visible text={d.connection.reason.message} /> The reason comes from an unauthenticated message, so
                  Console keeps the pairing and retries.
                </>
              )}
            </Notice>
          )}
          {d.quota.over && (
            <Notice tone="warn" title="Over quota">
              {d.quota.reason ?? "Console stopped caching for this daemon."}
            </Notice>
          )}
          <KVList>
            <KV label="Name">
              {perms.admin ? (
                <form
                  className="flex items-center gap-2"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setSaving(true);
                    const saved = name;
                    try {
                      await client.daemons.update(d.daemon_id, { name: (saved ?? "").trim() || null });
                      await queries.invalidateQueries({ queryKey: qk.daemons });
                      // Keep anything typed while the save was in flight.
                      setName((current) => (current === saved ? null : current));
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  <input
                    className="field h-8"
                    value={name ?? d.name ?? ""}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={128}
                    aria-label="Name"
                  />
                  {name !== null && (
                    <Button size="sm" type="submit" loading={saving}>
                      Save
                    </Button>
                  )}
                </form>
              ) : (
                <Visible text={d.name ?? ""} />
              )}
              {d.name_from_daemon && d.name_from_daemon !== d.name && (
                <span className="mt-1 block text-xs text-muted">
                  The daemon calls itself <Visible text={d.name_from_daemon} /> (an unverified label).
                </span>
              )}
            </KV>
            <KV label="Daemon fingerprint">
              <Fingerprint groups={groupFingerprint(d.daemon_id)} />
            </KV>
            <KV label="This Console">
              <Fingerprint groups={me.console.fingerprint} />
            </KV>
            <KV label="Console's role">
              {d.role}
              {d.role === "viewer" && (
                <span className="block text-xs text-muted">
                  This daemon paired Console as a viewer, so nobody can control it through Console.
                </span>
              )}
            </KV>
            <KV label="Connection">
              {info.label}
              <span className="block text-xs text-muted" data-testid="last-seen">
                {d.online || d.connection.status === "online"
                  ? "online now"
                  : d.last_seen_at
                    ? `last seen ${formatTime(d.last_seen_at)}`
                    : "never seen"}
              </span>
            </KV>
            <KV label="Reach it via">
              <span className="block font-mono text-[12px]">direct {d.targets.direct ?? "none"}</span>
              <span className="block font-mono text-[12px]">relay {d.targets.relay ?? "none"}</span>
            </KV>
            <KV label="Paired">{relativeTime(d.paired_at)}</KV>
            <KV label="Clock skew">
              {d.clock_skew_ms === 0
                ? "none measured"
                : `${d.clock_skew_ms > 0 ? "+" : "-"}${formatDuration(Math.abs(d.clock_skew_ms))}`}
            </KV>
            <KV label="Child isolation">{d.child_isolation ?? "not reported"}</KV>
            <KV label="Protocol">{d.protocol ?? "unknown"}</KV>
          </KVList>
        </div>
        <div className="min-w-0">
          <SectionTitle>Runners</SectionTitle>
          {d.runners.length === 0 ? (
            <p className="text-sm text-muted">Runners are listed when the daemon is online.</p>
          ) : (
            <div className="rounded-md border border-border">
              <table className="vt">
                <thead>
                  <tr>
                    <th>Runner</th>
                    <th>Status</th>
                    <th>Capabilities</th>
                  </tr>
                </thead>
                <tbody>
                  {d.runners.map((r) => (
                    <tr key={r.name}>
                      <td className="font-mono text-[12.5px]">
                        <Visible text={r.name} />
                      </td>
                      <td>
                        {r.available ? (
                          <span className="text-success-ink">available</span>
                        ) : (
                          // Long daemon reasons stay inside the cell: two lines, the full text on hover.
                          <span className="line-clamp-2 max-w-[360px] text-muted" title={r.reason ?? undefined}>
                            unavailable
                            {r.reason && (
                              <>
                                : <Visible text={r.reason} />
                              </>
                            )}
                          </span>
                        )}
                      </td>
                      <td className="text-xs text-muted">
                        {Object.entries(r.capabilities)
                          .filter(([, v]) => v)
                          .map(([k]) => k.replace("_", " "))
                          .join(", ")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="mt-4">
            <Button asChild variant="secondary" size="sm">
              <Link to="/sessions" search={(p) => ({ ...p, daemon: d.daemon_id })}>
                Sessions on this daemon
              </Link>
            </Button>
          </div>
        </div>
      </div>
      <Dialog
        open={remove.open}
        onClose={() => setRemove({ open: false })}
        title={remove.result ? "Removed" : "Remove this daemon?"}
        footer={
          remove.result ? (
            <Button size="sm" onClick={() => void navigate({ to: "/daemons" })}>
              Done
            </Button>
          ) : (
            <>
              <Button variant="ghost" size="sm" onClick={() => setRemove({ open: false })}>
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                loading={remove.busy}
                onClick={async () => {
                  setRemove({ open: true, busy: true });
                  try {
                    const result = await client.daemons.remove(d.daemon_id);
                    await queries.invalidateQueries({ queryKey: qk.daemons });
                    setRemove({ open: true, result });
                  } catch (error) {
                    setRemove({ open: true, error });
                  }
                }}
              >
                Remove
              </Button>
            </>
          )
        }
      >
        {remove.result ? (
          remove.result.left ? (
            <p className="text-sm">The daemon removed Console from its peers too. Nothing else to do.</p>
          ) : (
            <div className="space-y-2 text-sm">
              <p>
                The daemon was not reachable, so it still trusts this Console's key. Run this on the daemon's machine:
              </p>
              <div className="flex items-center gap-2 rounded-md border border-border bg-surface-2/60 px-3 py-2">
                <code className="min-w-0 flex-1 break-all font-mono text-[12.5px]">{remove.result.command}</code>
                <CopyButton value={remove.result.command ?? ""} label="Copy command" />
              </div>
            </div>
          )
        ) : (
          <div className="space-y-2 text-sm">
            <p>
              {d.connection.status === "online"
                ? "Console tells the daemon to forget it (peer.leave), then deletes the pairing and its relay token."
                : "The daemon is not online: Console deletes the pairing here, and shows the command to revoke Console on the daemon."}
            </p>
            {remove.error ? <ErrorState error={remove.error} /> : null}
          </div>
        )}
      </Dialog>
    </div>
  );
}
