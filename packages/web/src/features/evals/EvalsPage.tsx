import { RiArrowRightSLine, RiFlaskLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import { EvalsViewer, type LinkComponent, type LinkProps } from "@viewportai/evals-viewer";
import { useCallback } from "react";
import { Empty, ErrorState, Notice, PageHeader, SkeletonRows } from "../../components/kit";
import { Visible } from "../../components/text";
import { useApp } from "../../lib/app";
import { sourcesQuery } from "../../lib/queries";
import { readSessionToken } from "../../lib/session-token";

/** Registered results directories (DESIGN 7.4). Console adds nothing evals-specific beyond registration. */
export function EvalsPage() {
  const { client, me } = useApp();
  const sources = useQuery(sourcesQuery(client));
  const evals = (sources.data ?? []).filter((s) => s.kind === "evals");
  return (
    <div>
      <PageHeader title="Evals" meta={<span>Eval runs from registered results directories, read-only.</span>} />
      {me.tenants !== null && (
        <div className="p-4 md:px-6">
          <Notice>Eval results carry no tenant yet, so tenant-scoped users do not see them.</Notice>
        </div>
      )}
      {sources.isPending ? (
        <SkeletonRows rows={3} />
      ) : sources.error ? (
        <div className="p-4 md:p-6">
          <ErrorState error={sources.error} />
        </div>
      ) : evals.length === 0 ? (
        <Empty icon={<RiFlaskLine size={18} />} title="No results directories">
          Register one to browse its runs here:{" "}
          <code className="font-mono text-[12px] text-ink">
            viewport-console sources add evals .viewport/evals/runs
          </code>
        </Empty>
      ) : (
        <ul className="divide-y divide-border">
          {evals.map((s) => (
            <li key={s.id}>
              <Link
                to="/evals/$sourceId"
                params={{ sourceId: s.id }}
                className="flex items-center gap-3 px-4 py-3.5 hover:bg-surface-2/50 md:px-6"
              >
                <span className="grid h-8 w-8 place-items-center rounded-[5px] border border-border bg-bg text-muted">
                  <RiFlaskLine size={15} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">
                    <Visible text={s.name} />
                  </span>
                  <span className="block truncate font-mono text-[12px] text-muted">
                    {typeof s.config.dir === "string" ? <Visible text={s.config.dir} /> : s.id}
                  </span>
                </span>
                <RiArrowRightSLine size={16} className="text-faint" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The viewer's links as client-side navigations; modified clicks keep the browser's behavior. */
function HostLink({ href, children, onClick, ...rest }: LinkProps) {
  const navigate = useNavigate();
  return (
    <a
      {...rest}
      href={href}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        void navigate({ to: href });
      }}
    >
      {children}
    </a>
  );
}

/**
 * The embedded viewer (DESIGN 7.4): `<EvalsViewer baseUrl basePath link navigate />`. Its routes live under
 * `/evals/<source_id>`; files come from Console's allowlisted, auth-checked static route, never as HTML.
 */
export function EvalsSourcePage() {
  const { sourceId } = useParams({ strict: false }) as { sourceId: string };
  const { client } = useApp();
  const sources = useQuery(sourcesQuery(client));
  const source = sources.data?.find((s) => s.id === sourceId && s.kind === "evals");
  const navigate = useNavigate();
  const location = useRouterState({ select: (s) => `${s.location.pathname}${s.location.searchStr}` });
  const go = useCallback((href: string) => void navigate({ to: href }), [navigate]);
  // The results route needs Console's auth like every API call.
  const authedFetch = useCallback((input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const token = readSessionToken();
    if (token) headers.set("authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers, credentials: "omit" });
  }, []);

  return (
    <div className="min-h-full bg-bg">
      <div className="flex items-center gap-1.5 border-b border-border bg-surface px-4 py-2.5 text-sm text-muted md:px-6">
        <Link to="/evals" className="hover:text-ink">
          Evals
        </Link>
        <span className="text-faint">/</span>
        <span className="truncate text-ink">{source ? <Visible text={source.name} /> : sourceId}</span>
      </div>
      {sources.isPending ? (
        <SkeletonRows />
      ) : !source ? (
        <Empty icon={<RiFlaskLine size={18} />} title="No such results directory" />
      ) : (
        <div className="px-4 py-5 md:px-6" data-testid="evals-embed">
          <EvalsViewer
            chrome="embedded"
            baseUrl={`/api/v1/sources/${encodeURIComponent(source.id)}/files/`}
            basePath={`/evals/${source.id}`}
            location={location}
            navigate={go}
            link={HostLink as LinkComponent}
            fetch={authedFetch}
            upgradeHint="Update Console to read them."
          />
        </div>
      )}
    </div>
  );
}
