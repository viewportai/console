import { RiAddLine, RiDeleteBinLine, RiKey2Line, RiRefreshLine, RiStethoscopeLine } from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import type { HitlApproval, SourceView } from "@viewportai/console/client";
import { type FormEvent, type ReactNode, useState } from "react";
import { useTenant } from "../../app/tenant";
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
import { JsonView, Visible } from "../../components/text";
import { useApp } from "../../lib/app";
import { groupFingerprint } from "../../lib/fingerprint";
import { qk, sourcesQuery } from "../../lib/queries";
import { formatTime, relativeTime } from "../../lib/time";
import { SETTINGS_SECTIONS } from "../../router";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";

const LABELS: Record<(typeof SETTINGS_SECTIONS)[number], string> = {
  sources: "Sources",
  users: "Users",
  tokens: "Tokens",
  identity: "Identity",
  doctor: "Doctor",
};

/** Admin settings (DESIGN 9.1 `/settings/{sources,users,tokens,identity}` plus doctor). */
export function SettingsPage() {
  const { section } = useParams({ from: "/settings/$section" });
  const { perms } = useApp();
  const current = (SETTINGS_SECTIONS as readonly string[]).includes(section)
    ? (section as (typeof SETTINGS_SECTIONS)[number])
    : "sources";
  return (
    <div>
      <PageHeader title="Settings" />
      <div className="scrollbar-thin flex gap-5 overflow-x-auto border-b border-border px-4 md:px-6">
        {SETTINGS_SECTIONS.map((s) => (
          <Link
            key={s}
            to="/settings/$section"
            params={{ section: s }}
            className={cn(
              "-mb-px inline-flex h-10 shrink-0 items-center border-b-2 border-transparent text-sm text-muted hover:text-ink",
              current === s && "border-ink font-medium text-ink",
            )}
          >
            {LABELS[s]}
          </Link>
        ))}
      </div>
      <div className="p-4 md:p-6">
        {!perms.admin && current !== "identity" ? (
          <Notice>These settings need an admin. Your role can still read the identity page.</Notice>
        ) : current === "sources" ? (
          <Sources />
        ) : current === "users" ? (
          <Users />
        ) : current === "tokens" ? (
          <Tokens />
        ) : current === "identity" ? (
          <Identity />
        ) : (
          <Doctor />
        )}
      </div>
    </div>
  );
}

/** A secret, shown once (DESIGN 3.5 tokens, 6.1 HITL sources). */
function ShownOnce({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="label">{label}</p>
      <div className="flex items-center gap-2 rounded-md border border-warning-line bg-warning-soft/60 px-3 py-2">
        <code className="min-w-0 flex-1 break-all font-mono text-[12.5px]" data-secret>
          {value}
        </code>
        <CopyButton value={value} label={`Copy ${label}`} />
      </div>
    </div>
  );
}

type Credentials = { console_url?: string; webhook?: { url: string; secret: string } };

function CredentialsView({ c }: { c: Credentials }) {
  return (
    <div className="space-y-3">
      <Notice tone="warn">Copy it now. Console stores only what it needs to verify, and won't show this again.</Notice>
      {c.console_url && <ShownOnce label="VIEWPORT_HITL_CONSOLE_URL" value={c.console_url} />}
      {c.webhook && (
        <>
          <ShownOnce label="Webhook URL" value={c.webhook.url} />
          <ShownOnce label="Webhook secret" value={c.webhook.secret} />
        </>
      )}
    </div>
  );
}

const KIND_HELP: Record<SourceView["kind"], string> = {
  evals: "A Viewport Evals results directory",
  receipts: "A HITL receipt chain: a JSONL file, or a HITL store",
  hitl: "A HITL gate whose approvals land in the Inbox",
  hitl_store: "A HITL approval store, read-only",
  trajectories: "A trajectory store of durable runs, read-only",
};

function Sources() {
  const { client } = useApp();
  const queries = useQueryClient();
  const sources = useQuery(sourcesQuery(client));
  const [adding, setAdding] = useState(false);
  const [creds, setCreds] = useState<Credentials | null>(null);
  const [removing, setRemoving] = useState<SourceView | null>(null);
  const [openStore, setOpenStore] = useState<string | null>(null);
  const list = (sources.data ?? []).filter((s) => s.id !== "console");
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <SectionTitle>Sources</SectionTitle>
        <Button size="sm" onClick={() => setAdding(true)}>
          <RiAddLine size={15} /> Add source
        </Button>
      </div>
      {sources.isPending ? (
        <SkeletonRows rows={3} />
      ) : sources.error ? (
        <ErrorState error={sources.error} />
      ) : list.length === 0 ? (
        <Empty title="No sources yet">Add results directories, receipt chains, HITL gates and stores.</Empty>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border" data-testid="sources">
          {list.map((s) => (
            <li key={s.id} className="px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 font-medium">
                    <Visible text={s.name} />
                    <Pill tone="muted">{s.kind}</Pill>
                  </span>
                  <span className="mt-0.5 block truncate font-mono text-[12px] text-muted">
                    {s.id}
                    {Object.entries(s.config)
                      .filter(
                        ([k, v]) =>
                          typeof v === "string" && ["dir", "path", "store", "reply_url", "protocol"].includes(k),
                      )
                      .map(([k, v]) => ` · ${k} ${String(v)}`)
                      .join("")}
                  </span>
                </span>
                {s.kind === "hitl_store" && (
                  <Button variant="ghost" size="sm" onClick={() => setOpenStore(openStore === s.id ? null : s.id)}>
                    {openStore === s.id ? "Hide approvals" : "Approvals"}
                  </Button>
                )}
                {s.kind === "hitl" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      setCreds(await client.sources.rotateSecret(s.id));
                    }}
                  >
                    <RiRefreshLine size={15} /> Rotate secret
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={() => setRemoving(s)} aria-label={`Remove ${s.name}`}>
                  <RiDeleteBinLine size={15} />
                </Button>
              </div>
              {openStore === s.id && <StoreApprovals sourceId={s.id} />}
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <AddSource
          onClose={() => setAdding(false)}
          onCreated={async (c) => {
            setAdding(false);
            await queries.invalidateQueries({ queryKey: qk.sources });
            if (c.console_url || c.webhook) setCreds(c);
          }}
        />
      )}
      <Dialog
        open={!!creds}
        onClose={() => setCreds(null)}
        title="Credentials for the gate"
        footer={
          <Button size="sm" onClick={() => setCreds(null)}>
            Done
          </Button>
        }
      >
        {creds && <CredentialsView c={creds} />}
      </Dialog>
      <Dialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title="Remove this source?"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={async () => {
                if (!removing) return;
                await client.sources.remove(removing.id);
                setRemoving(null);
                await queries.invalidateQueries({ queryKey: qk.sources });
              }}
            >
              Remove
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">Console stops reading it. Files and stores themselves are not touched.</p>
      </Dialog>
    </div>
  );
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed as children
    <label className="block">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
    </label>
  );
}

function AddSource({ onClose, onCreated }: { onClose: () => void; onCreated: (c: Credentials) => void }) {
  const { client } = useApp();
  const [kind, setKind] = useState<SourceView["kind"]>("evals");
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [replyUrl, setReplyUrl] = useState("");
  const [protocol, setProtocol] = useState<"console" | "webhook">("console");
  const [anchor, setAnchor] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const isDsn = /^postgres(ql)?:\/\//i.test(target.trim());

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const t = target.trim();
      const input: Record<string, unknown> & { kind: SourceView["kind"] } =
        kind === "evals"
          ? { kind, dir: t }
          : kind === "receipts"
            ? {
                kind,
                ...(/\.jsonl$/i.test(t) ? { path: t } : { store: t }),
                ...(anchor.trim() ? { anchor: anchor.trim() } : {}),
              }
            : kind === "hitl"
              ? {
                  kind,
                  ...(replyUrl.trim() ? { reply_url: replyUrl.trim() } : {}),
                  ...(protocol === "webhook" ? { protocol } : {}),
                }
              : kind === "hitl_store"
                ? { kind, ...(isDsn ? { dsn: t } : { path: t }) }
                : { kind, ...(isDsn ? { dsn: t } : { dir: t }) };
      if (name.trim()) input.name = name.trim();
      const result = await client.sources.add(input);
      onCreated({
        ...(result.console_url ? { console_url: result.console_url } : {}),
        ...(result.webhook ? { webhook: result.webhook } : {}),
      });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Add a source"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" type="submit" form="add-source" loading={busy}>
            Add
          </Button>
        </>
      }
    >
      <form id="add-source" onSubmit={submit} className="space-y-3.5">
        <Field label="Kind" hint={KIND_HELP[kind]}>
          <select className="field" value={kind} onChange={(e) => setKind(e.target.value as SourceView["kind"])}>
            <option value="evals">Evals results</option>
            <option value="receipts">Receipts</option>
            <option value="hitl">HITL gate</option>
            <option value="hitl_store">HITL store</option>
            <option value="trajectories">Trajectory store</option>
          </select>
        </Field>
        <Field label={kind === "hitl" ? "Name" : "Name (optional)"}>
          <input className="field" value={name} onChange={(e) => setName(e.target.value)} required={kind === "hitl"} />
        </Field>
        {kind !== "hitl" && (
          <Field
            label={
              kind === "evals"
                ? "Results directory"
                : kind === "receipts"
                  ? "JSONL file, HITL SQLite file or Postgres DSN"
                  : kind === "hitl_store"
                    ? "HITL SQLite file or Postgres DSN"
                    : "Directory of *.trajectory.jsonl, or a Postgres DSN"
            }
            hint="A path on the machine Console runs on."
          >
            <input
              className="field font-mono text-[12.5px]"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              required
            />
          </Field>
        )}
        {kind === "receipts" && (
          <Field label="Pinned anchor (optional)" hint="A head digest kept outside Console, checked on every verify.">
            <input
              className="field font-mono text-[12.5px]"
              value={anchor}
              onChange={(e) => setAnchor(e.target.value)}
              placeholder="sha256:..."
            />
          </Field>
        )}
        {kind === "hitl" && (
          <>
            <Field
              label="Reply URL (optional)"
              hint="Where Console sends answers: the gate's webhooks() handler, ending in the channel name."
            >
              <input
                className="field font-mono text-[12.5px]"
                value={replyUrl}
                onChange={(e) => setReplyUrl(e.target.value)}
                placeholder="http://127.0.0.1:3000/hitl/console"
              />
            </Field>
            <details className="rounded-md border border-border px-3 py-2 text-sm">
              <summary className="cursor-pointer text-muted">Advanced</summary>
              <div className="mt-2 space-y-2">
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    className="mt-1 accent-ink"
                    checked={protocol === "console"}
                    onChange={() => setProtocol("console")}
                  />
                  <span>
                    Console channel (recommended). Answers are signed with a key that never leaves Console, so a reader
                    of the app's environment cannot forge them.
                  </span>
                </label>
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    className="mt-1 accent-ink"
                    checked={protocol === "webhook"}
                    onChange={() => setProtocol("webhook")}
                  />
                  <span>
                    Plain webhook. One shared secret signs both directions; anyone who can read the app's environment
                    can forge a review.
                  </span>
                </label>
              </div>
            </details>
          </>
        )}
        {error ? <ErrorState error={error} /> : null}
      </form>
    </Dialog>
  );
}

/** A HITL store's approvals, read-only, with tenant filter and paging. */
function StoreApprovals({ sourceId }: { sourceId: string }) {
  const { client } = useApp();
  const tenant = useTenant();
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [history, setHistory] = useState<string[]>([]);
  const page = useQuery({
    queryKey: ["store-approvals", sourceId, tenant ?? null, cursor ?? null],
    queryFn: () =>
      client.sources.approvals(sourceId, {
        limit: 25,
        ...(tenant ? { tenant } : {}),
        ...(cursor ? { before: cursor } : {}),
      }),
  });
  return (
    <div className="mt-3 rounded-md border border-border" data-testid="store-approvals">
      {page.isPending ? (
        <SkeletonRows rows={3} />
      ) : page.error ? (
        <div className="p-3">
          <ErrorState error={page.error} />
        </div>
      ) : page.data.approvals.length === 0 ? (
        <p className="px-3 py-3 text-sm text-muted">No approvals{tenant ? ` for tenant ${tenant}` : ""}.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="vt min-w-[640px]">
            <thead>
              <tr>
                <th>Approval</th>
                <th>Tool</th>
                <th>Status</th>
                <th>Tenant</th>
                <th>Decided by</th>
                <th>Requested</th>
              </tr>
            </thead>
            <tbody>
              {page.data.approvals.map((a: HitlApproval) => (
                <tr key={a.id}>
                  <td className="font-mono text-[12px]">
                    <Visible text={a.id} />
                  </td>
                  <td className="font-mono text-[12.5px]">
                    <Visible
                      text={String(
                        (a.action as { tool?: string; tool_name?: string }).tool ??
                          (a.action as { tool_name?: string }).tool_name ??
                          "",
                      )}
                    />
                  </td>
                  <td>
                    <Pill
                      tone={
                        a.status === "approved"
                          ? "ok"
                          : a.status === "denied"
                            ? "danger"
                            : a.status === "pending"
                              ? "warn"
                              : "muted"
                      }
                    >
                      {a.status}
                    </Pill>
                    {a.status === "pending" && <span className="ml-2 text-xs text-muted">Answer in its channel</span>}
                  </td>
                  <td className="font-mono text-[12px] text-muted">
                    {a.tenant ? <Visible text={a.tenant} /> : "none"}
                  </td>
                  <td className="font-mono text-[12px]">{a.decided_by ? <Visible text={a.decided_by} /> : ""}</td>
                  <td className="text-muted">{relativeTime(a.requested_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex items-center justify-end gap-2 border-t border-border px-3 py-2">
        <Button
          variant="ghost"
          size="xs"
          disabled={history.length === 0}
          onClick={() => {
            const prev = [...history];
            const c = prev.pop();
            setHistory(prev);
            setCursor(c === "" ? undefined : c);
          }}
        >
          Newer
        </Button>
        <Button
          variant="ghost"
          size="xs"
          disabled={!page.data?.next}
          onClick={() => {
            setHistory((h) => [...h, cursor ?? ""]);
            setCursor(page.data?.next ?? undefined);
          }}
        >
          Older
        </Button>
      </div>
    </div>
  );
}

function Users() {
  const { client } = useApp();
  const queries = useQueryClient();
  const users = useQuery({ queryKey: qk.users, queryFn: () => client.users.list() });
  const [id, setId] = useState("");
  const [role, setRole] = useState<"viewer" | "controller" | "admin">("viewer");
  const [tenants, setTenants] = useState("");
  const [error, setError] = useState<unknown>(null);
  const save = async (userId: string, r: typeof role, t: string) => {
    setError(null);
    try {
      const list = t
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      await client.users.set(userId, r, list.length ? list : undefined);
      await queries.invalidateQueries({ queryKey: qk.users });
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="space-y-4">
      <SectionTitle>Users</SectionTitle>
      {users.isPending ? (
        <SkeletonRows rows={2} />
      ) : users.error ? (
        <ErrorState error={users.error} />
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="vt vt-stack sm:min-w-[560px]" data-testid="users">
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Tenants</th>
                <th>From</th>
              </tr>
            </thead>
            <tbody>
              {users.data.map((u) => (
                <tr key={u.id}>
                  <td className="font-mono text-[12.5px]" data-label="User">
                    <Visible text={u.id} />
                  </td>
                  <td data-label="Role">
                    {u.origin === "local" ? (
                      u.role
                    ) : (
                      <select
                        className="field h-8 w-auto pr-8"
                        value={u.role}
                        onChange={(e) => void save(u.id, e.target.value as typeof role, (u.tenants ?? []).join(","))}
                        aria-label={`Role of ${u.id}`}
                      >
                        <option value="viewer">viewer</option>
                        <option value="controller">controller</option>
                        <option value="admin">admin</option>
                      </select>
                    )}
                  </td>
                  <td className="font-mono text-[12px] text-muted" data-label="Tenants">
                    {u.tenants ? u.tenants.join(", ") : "all"}
                  </td>
                  <td className="text-muted" data-label="From">
                    {u.origin}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form
        className="grid gap-3 rounded-md border border-border p-4 sm:grid-cols-[1fr_150px_1fr_auto] sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          if (id.trim()) void save(id.trim(), role, tenants).then(() => setId(""));
        }}
      >
        <Field label="Add or change a user">
          <input className="field" value={id} onChange={(e) => setId(e.target.value)} placeholder="dana@example.com" />
        </Field>
        <Field label="Role">
          <select className="field" value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
            <option value="viewer">viewer</option>
            <option value="controller">controller</option>
            <option value="admin">admin</option>
          </select>
        </Field>
        <Field label="Tenants (comma separated, empty for all)">
          <input
            className="field font-mono text-[12.5px]"
            value={tenants}
            onChange={(e) => setTenants(e.target.value)}
          />
        </Field>
        <Button type="submit" size="md">
          Save
        </Button>
      </form>
      {error ? <ErrorState error={error} /> : null}
      <p className="text-xs text-muted">
        In proxy mode the proxy proves who someone is; this list says what they may do.
      </p>
    </div>
  );
}

const SCOPES = ["read", "control", "approve", "admin"] as const;

function Tokens() {
  const { client } = useApp();
  const queries = useQueryClient();
  const tokens = useQuery({ queryKey: qk.tokens, queryFn: () => client.tokens.list() });
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<Set<(typeof SCOPES)[number]>>(new Set(["read"]));
  const [tenants, setTenants] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  return (
    <div className="space-y-4">
      <SectionTitle>Tokens</SectionTitle>
      <p className="text-sm text-muted">
        Named tokens for scripts and the CLI. A token answers approvals only with the{" "}
        <span className="font-mono">approve</span> scope, and its answers are recorded as{" "}
        <span className="font-mono">console:token:&lt;name&gt;</span>.
      </p>
      {tokens.isPending ? (
        <SkeletonRows rows={2} />
      ) : tokens.error ? (
        <ErrorState error={tokens.error} />
      ) : tokens.data.length === 0 ? (
        <p className="text-sm text-muted">No tokens.</p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="vt vt-stack sm:min-w-[600px]" data-testid="tokens">
            <thead>
              <tr>
                <th>Name</th>
                <th>Scopes</th>
                <th>Tenants</th>
                <th>Last used</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tokens.data.map((t) => (
                <tr key={t.name}>
                  <td className="font-mono text-[12.5px]" data-label="Name">
                    {t.name}
                  </td>
                  <td data-label="Scopes">
                    {/* One chip per scope, with a gap that survives the stacked phone layout. */}
                    <ul className="flex flex-wrap gap-1" aria-label={`Scopes of ${t.name}`} data-testid="token-scopes">
                      {t.scopes.map((s) => (
                        <li key={s}>
                          <Pill tone={s === "approve" || s === "admin" ? "warn" : "muted"}>{s}</Pill>
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="font-mono text-[12px] text-muted" data-label="Tenants">
                    {t.tenants ? t.tenants.join(", ") : "all"}
                  </td>
                  <td className="text-muted" data-label="Last used">
                    {t.last_used_at ? relativeTime(t.last_used_at) : "never"}
                  </td>
                  <td className="text-right">
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={async () => {
                        await client.tokens.revoke(t.name);
                        await queries.invalidateQueries({ queryKey: qk.tokens });
                      }}
                    >
                      Revoke
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form
        className="space-y-3 rounded-md border border-border p-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            const list = tenants
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean);
            const { token } = await client.tokens.create(name.trim(), [...scopes], list.length ? list : undefined);
            setCreated(token);
            setName("");
            await queries.invalidateQueries({ queryKey: qk.tokens });
          } catch (err) {
            setError(err);
          }
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" hint="Letters, digits, dashes.">
            <input
              className="field font-mono text-[12.5px]"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </Field>
          <Field label="Tenants (comma separated, empty for all)">
            <input
              className="field font-mono text-[12.5px]"
              value={tenants}
              onChange={(e) => setTenants(e.target.value)}
            />
          </Field>
        </div>
        <fieldset className="flex flex-wrap gap-4">
          <legend className="label">Scopes</legend>
          {SCOPES.map((s) => (
            <label key={s} className="inline-flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                className="accent-ink"
                checked={scopes.has(s)}
                onChange={(e) =>
                  setScopes((prev) => {
                    const n = new Set(prev);
                    if (e.target.checked) n.add(s);
                    else n.delete(s);
                    return n;
                  })
                }
              />
              <span className="font-mono">{s}</span>
            </label>
          ))}
        </fieldset>
        {error ? <ErrorState error={error} /> : null}
        <Button type="submit" size="sm" disabled={!name.trim() || scopes.size === 0}>
          <RiKey2Line size={15} /> Create token
        </Button>
      </form>
      <Dialog
        open={!!created}
        onClose={() => setCreated(null)}
        title="Your new token"
        footer={
          <Button size="sm" onClick={() => setCreated(null)}>
            Done
          </Button>
        }
      >
        {created && (
          <div className="space-y-3">
            <Notice tone="warn">Copy it now. Console stores only its hash and won't show it again.</Notice>
            <ShownOnce label="Token" value={created} />
          </div>
        )}
      </Dialog>
    </div>
  );
}

function Identity() {
  const { client, me } = useApp();
  const identity = useQuery({ queryKey: qk.identity, queryFn: () => client.identity() });
  return (
    <div className="max-w-[720px] space-y-4">
      <SectionTitle>This Console's identity</SectionTitle>
      {identity.isPending ? (
        <SkeletonRows rows={2} />
      ) : identity.error ? (
        <ErrorState error={identity.error} />
      ) : (
        <KVList>
          <KV label="Fingerprint">
            <Fingerprint groups={groupFingerprint(identity.data.peer_id)} />
          </KV>
          <KV label="Key storage">
            {identity.data.storage === "keychain"
              ? "OS keychain"
              : identity.data.storage === "file"
                ? "identity.json (0600)"
                : identity.data.storage}
          </KV>
          <KV label="Signed in as">
            <span className="font-mono text-[12.5px]">{me.by}</span> ({me.role})
          </KV>
          <KV label="Auth mode">{me.auth_mode}</KV>
        </KVList>
      )}
      <p className="text-xs leading-relaxed text-muted">
        Every daemon knows Console by this key. Key rotation is planned; replacing this identity requires pairing every
        daemon again.
      </p>
    </div>
  );
}

/** What hides Console's home from agents, in plain words (doctor's `home_coverage`). */
function coverageText(report: Record<string, unknown>): string {
  switch (report.home_coverage) {
    case "memory":
      return "Nothing on disk (in-memory Console)";
    case "default":
      return "Yes: the default home, which every daemon on this machine hides";
    case "env":
      return "Unverified: set by $VIEWPORT_CONSOLE_HOME, and a daemon started without that export does not hide it";
    case "daemon":
      return "Verified by this machine's daemon only: other daemons on this machine do not hide it";
    case "unprotected":
      return "No: agents can read Console's keys and its CLI token";
    default:
      return String(report.home_coverage ?? "unknown");
  }
}

function Doctor() {
  const { client } = useApp();
  const doctor = useQuery({ queryKey: qk.doctor, queryFn: () => client.doctor() });
  const warnings = (doctor.data?.warnings as string[] | undefined) ?? [];
  return (
    <div className="max-w-[820px] space-y-4">
      <SectionTitle
        actions={
          <Button variant="ghost" size="xs" onClick={() => void doctor.refetch()} loading={doctor.isFetching}>
            <RiStethoscopeLine size={14} /> Run again
          </Button>
        }
      >
        Doctor
      </SectionTitle>
      {doctor.isPending ? (
        <SkeletonRows rows={3} />
      ) : doctor.error ? (
        <ErrorState error={doctor.error} />
      ) : (
        <>
          {warnings.length === 0 ? (
            <Notice tone="ok">No warnings.</Notice>
          ) : (
            warnings.map((w) => (
              <Notice key={w} tone="warn">
                <Visible text={w} />
              </Notice>
            ))
          )}
          <KVList>
            <KV label="Home">
              <span className="font-mono text-[12.5px]">{String(doctor.data.home ?? "in memory")}</span>
            </KV>
            <KV label="Home hidden from agents">
              <span data-testid="home-coverage">{coverageText(doctor.data)}</span>
            </KV>
            <KV label="The CLI's token">
              {doctor.data.cli_token === "read"
                ? "read only, and the links it mints (act in the session serve opened)"
                : "full"}
            </KV>
            {typeof doctor.data.install_root === "string" && (
              <KV label="Console install">
                <span data-testid="install-root">
                  <span className="font-mono text-[12.5px]">{doctor.data.install_root}</span>
                  {doctor.data.install_protected ? "" : " (not protected from agent writes)"}
                </span>
              </KV>
            )}
            <KV label="Identity storage">{String(doctor.data.identity_storage)}</KV>
            <KV label="Secrets encrypted at rest">
              {doctor.data.secrets_encrypted ? "yes" : "no (set VIEWPORT_CONSOLE_ENCRYPTION_KEY)"}
            </KV>
            <KV label="Checked">{formatTime(String(doctor.data.checked_at))}</KV>
          </KVList>
          <details className="text-sm">
            <summary className="cursor-pointer text-muted">Full output</summary>
            <div className="mt-2 rounded-md border border-border bg-bg/50 p-3">
              <JsonView value={doctor.data} />
            </div>
          </details>
        </>
      )}
    </div>
  );
}
