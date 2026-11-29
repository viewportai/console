import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { useTenant } from "../../app/tenant";
import { ErrorState, Notice, PageHeader } from "../../components/kit";
import { Visible } from "../../components/text";
import { canControlDaemon, describeError, useApp } from "../../lib/app";
import { daemonsQuery } from "../../lib/queries";
import { commandArgv, hasShellSyntax, quoteWord } from "../../lib/shellwords";
import { visibleText } from "../../lib/visible";
import { Button } from "../../ui/button";
import { rememberTerminal } from "./model";

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

/**
 * Start a session (DESIGN 5.4). One idempotency key per form submission: a double click or a retried request
 * starts one session. `env` is never offered (secrets do not travel this way).
 */
export function NewSessionPage() {
  const { client, perms } = useApp();
  const tenantFilter = useTenant();
  const search = useSearch({ from: "/sessions/new" });
  const navigate = useNavigate();
  const daemons = useQuery(daemonsQuery(client));
  const usable = useMemo(
    () => (daemons.data ?? []).filter((d) => canControlDaemon(perms, d.role) && d.connection.status === "online"),
    [daemons.data, perms],
  );
  const [daemonId, setDaemonId] = useState(search.daemon ?? "");
  const daemon = usable.find((d) => d.daemon_id === daemonId) ?? usable[0];
  const [runner, setRunner] = useState("");
  const runnerInfo = daemon?.runners.find((r) => r.name === runner) ?? daemon?.runners.find((r) => r.available);
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [command, setCommand] = useState("");
  const [name, setName] = useState("");
  const [model, setModel] = useState("");
  const [tenant, setTenant] = useState(tenantFilter ?? "");
  const [terminal, setTerminal] = useState(false);
  const [viaShell, setViaShell] = useState(false);
  const [key, setKey] = useState(newKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // A refusal about the working directory shows under that field; every other error in the general alert.
  const cwdRefusal = error && isCwdRefusal(error) ? describeError(error) : undefined;
  const isCommand = runnerInfo?.name === "command";
  const argv = useMemo(() => commandArgv(command, viaShell), [command, viaShell]);
  const unavailable = (daemon?.runners ?? []).filter((r) => !r.available);

  // A different intent gets a new key; the same intent, submitted twice, keeps it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key follows the form's content
  useEffect(
    () => setKey(newKey()),
    [daemon?.daemon_id, runnerInfo?.name, cwd, prompt, command, viaShell, name, model, tenant, terminal],
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!daemon || !runnerInfo || busy) return;
    if (isCommand && !argv.ok) return;
    setBusy(true);
    setError(null);
    try {
      const [cmd, ...args] = argv.ok ? argv.words : [];
      const session = await client.sessions.start(daemon.daemon_id, {
        runner: runnerInfo.name,
        cwd: cwd.trim(),
        idempotency_key: key,
        ...(isCommand
          ? { ...(cmd ? { command: cmd } : {}), ...(args.length ? { args } : {}) }
          : prompt.trim()
            ? { prompt }
            : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(model.trim() && !isCommand ? { model: model.trim() } : {}),
        ...(tenant.trim() ? { tenant: tenant.trim() } : {}),
        // Always explicit: an absent `terminal` lets the daemon pick a pty.
        terminal: Boolean(terminal && runnerInfo.capabilities.terminal),
      });
      rememberTerminal(session.id, Boolean(terminal && runnerInfo.capabilities.terminal));
      await navigate({
        to: "/sessions/$daemonId/$sessionId",
        params: { daemonId: daemon.daemon_id, sessionId: session.id },
      });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  if (!perms.control)
    return (
      <div>
        <PageHeader title="Start a session" />
        <div className="p-4 md:p-6">
          <Notice>Your role can watch sessions but not start them.</Notice>
        </div>
      </div>
    );

  return (
    <div>
      <PageHeader
        title="Start a session"
        crumbs={
          <>
            <Link to="/sessions" className="hover:text-ink">
              Sessions
            </Link>
            <span className="text-faint">/</span>
            <span>New</span>
          </>
        }
      />
      <form onSubmit={submit} className="max-w-[640px] space-y-4 p-4 md:p-6">
        {daemons.data && usable.length === 0 && (
          <Notice tone="warn">
            No online daemon paired as a controller. Sessions start on a daemon that paired Console with the controller
            role.{" "}
            <Link to="/daemons" className="underline underline-offset-4">
              Daemons
            </Link>
          </Notice>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="daemon" className="label">
              Daemon
            </label>
            <select
              id="daemon"
              className="field"
              value={daemon?.daemon_id ?? ""}
              onChange={(e) => setDaemonId(e.target.value)}
            >
              {usable.map((d) => (
                <option key={d.daemon_id} value={d.daemon_id}>
                  {visibleText(d.name ?? d.daemon_id)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="runner" className="label">
              Runner
            </label>
            <select
              id="runner"
              className="field"
              value={runnerInfo?.name ?? ""}
              onChange={(e) => setRunner(e.target.value)}
            >
              {(daemon?.runners ?? []).map((r) => (
                <option key={r.name} value={r.name} disabled={!r.available}>
                  {visibleText(r.name)}
                  {r.available ? "" : ` (unavailable${r.reason ? `: ${shortReason(visibleText(r.reason))}` : ""})`}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label htmlFor="cwd" className="label">
            Working directory on the daemon's machine
          </label>
          <input
            id="cwd"
            required
            className="field font-mono"
            placeholder="~/src/api"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            aria-invalid={cwdRefusal ? true : undefined}
            aria-describedby={cwdRefusal ? "cwd-refusal" : undefined}
          />
          {cwdRefusal && (
            <p id="cwd-refusal" role="alert" className="mt-1.5 text-xs text-danger-ink" data-testid="cwd-refusal">
              <Visible text={cwdRefusal.message} newlines />{" "}
              <span className="font-mono opacity-80">{cwdRefusal.code}</span>
            </p>
          )}
        </div>
        {isCommand ? (
          <div>
            <label htmlFor="command" className="label">
              Command
            </label>
            <input
              id="command"
              required
              className="field font-mono"
              placeholder="npm test"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              aria-describedby="argv"
            />
            <label className="mt-2 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="accent-ink"
                checked={viaShell}
                onChange={(e) => setViaShell(e.target.checked)}
              />
              Run through a shell (<span className="font-mono text-[12.5px]">sh -c</span>), for{" "}
              <span className="font-mono text-[12.5px]">&amp;&amp;</span>, pipes and redirects
            </label>
            <div id="argv" className="mt-2 text-xs" data-testid="argv-preview">
              {command.trim() === "" ? null : argv.ok ? (
                <p className="text-muted">
                  {/* Hidden and direction-changing characters are made visible here; the argv sent is unchanged. */}
                  Runs{" "}
                  <span className="font-mono text-ink">
                    <Visible text={argv.words.map(quoteWord).join(" ")} />
                  </span>
                  {!viaShell && hasShellSyntax(command) && (
                    <span className="mt-1 block text-warning-ink">
                      Shell operators like &amp;&amp; and | stay plain words unless it runs through a shell.
                    </span>
                  )}
                </p>
              ) : (
                <p className="text-danger-ink">{argv.error}</p>
              )}
            </div>
          </div>
        ) : (
          <div>
            <label htmlFor="prompt" className="label">
              Prompt
            </label>
            <textarea
              id="prompt"
              className="field min-h-[110px]"
              placeholder="Fix the failing test"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="name" className="label">
              Name (optional)
            </label>
            <input id="name" className="field" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          {!isCommand && (
            <div>
              <label htmlFor="model" className="label">
                Model (optional)
              </label>
              <input id="model" className="field font-mono" value={model} onChange={(e) => setModel(e.target.value)} />
            </div>
          )}
          <div>
            <label htmlFor="tenant" className="label">
              Tenant (optional)
            </label>
            <input id="tenant" className="field font-mono" value={tenant} onChange={(e) => setTenant(e.target.value)} />
          </div>
        </div>
        {runnerInfo?.capabilities.terminal && (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="accent-ink"
              checked={terminal}
              onChange={(e) => setTerminal(e.target.checked)}
            />
            Run in a terminal (pty)
          </label>
        )}
        {unavailable.length > 0 && (
          <details className="text-xs text-muted" data-testid="unavailable-runners">
            <summary className="cursor-pointer">
              {unavailable.length === 1 ? "1 runner is" : `${unavailable.length} runners are`} unavailable on this
              daemon
            </summary>
            <ul className="mt-2 space-y-1.5">
              {unavailable.map((r) => (
                <li key={r.name}>
                  <span className="font-mono text-ink">
                    <Visible text={r.name} />
                  </span>
                  {r.reason && (
                    <>
                      : <Visible text={r.reason} />
                    </>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
        {error && !cwdRefusal ? <ErrorState error={error} /> : null}
        <div className="flex items-center gap-2 pt-2">
          <Button
            type="submit"
            loading={busy}
            disabled={!daemon || !runnerInfo?.available || !cwd.trim() || (isCommand && !argv.ok)}
          >
            Start session
          </Button>
          <Button asChild variant="ghost">
            <Link to="/sessions">Cancel</Link>
          </Button>
        </div>
        <p className="text-xs text-muted">
          Environment variables are never sent from Console. Configure secrets on the daemon.
        </p>
      </form>
    </div>
  );
}

/** The first sentence of a runner's unavailability reason, short enough for a dropdown option. */
export function shortReason(reason: string, max = 60): string {
  const first = reason.split(/(?<=[.!?])\s/)[0] ?? reason;
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
}

/** A daemon refusal about the working directory carries `details.cwd` (directly, or in the daemon's own details). */
export function isCwdRefusal(error: unknown): boolean {
  const details = (error as { details?: Record<string, unknown> })?.details;
  if (!details) return false;
  const daemon = details.daemon as { details?: Record<string, unknown> } | undefined;
  return details.cwd !== undefined || daemon?.details?.cwd !== undefined;
}
