import * as Menu from "@radix-ui/react-dropdown-menu";
import {
  RiArrowDownSLine,
  RiBuilding2Line,
  RiCheckLine,
  RiComputerLine,
  RiFlaskLine,
  RiInboxLine,
  RiLogoutBoxRLine,
  RiMoonLine,
  RiMoreLine,
  RiNotification3Line,
  RiPlayList2Line,
  RiReceiptLine,
  RiServerLine,
  RiSettings3Line,
  RiStackLine,
  RiSunLine,
  RiTerminalBoxLine,
} from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import type { DaemonView } from "@viewportai/console/client";
import { type ReactNode, Suspense, useEffect, useMemo, useState } from "react";
import { LogoMark } from "../components/brand";
import { connectionInfo } from "../components/status";
import { Visible } from "../components/text";
import { useApp } from "../lib/app";
import { useLiveStatus } from "../lib/live";
import { type NotifyState, notifyState, setFavicon, setNotify, titleFor } from "../lib/notify";
import { daemonsQuery, inboxQuery, sessionsQuery } from "../lib/queries";
import { type ThemePref, useTheme } from "../lib/theme";
import { cn } from "../ui/cn";
import { useTenant } from "./tenant";

type NavItem = { to: string; label: string; icon: ReactNode; match: string; count?: number; admin?: boolean };

/**
 * The frame (DESIGN 9.1): a left rail on desktop and a bottom bar at phone width. The look follows the landing's
 * "Console run" illustration: paper rail, white work area, ink as the only accent.
 */
export function Shell() {
  const { client, me, perms } = useApp();
  const queries = useQueryClient();
  const tenant = useTenant();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const inbox = useQuery(inboxQuery(client, queries));
  const daemons = useQuery(daemonsQuery(client));
  const pending = useMemo(
    () =>
      (inbox.data ?? []).filter((i) => i.status === "pending" && (tenant === undefined || i.tenant === tenant)).length,
    [inbox.data, tenant],
  );

  const section = SECTION_TITLES.find(([prefix]) => path.startsWith(prefix))?.[1];
  useEffect(() => {
    document.title = titleFor(pending, section);
    setFavicon(pending);
  }, [pending, section]);

  const nav: NavItem[] = [
    { to: "/inbox", label: "Inbox", icon: <RiInboxLine size={16} />, match: "/inbox", count: pending },
    { to: "/sessions", label: "Sessions", icon: <RiTerminalBoxLine size={16} />, match: "/sessions" },
    { to: "/runs", label: "Runs", icon: <RiPlayList2Line size={16} />, match: "/runs" },
    { to: "/evals", label: "Evals", icon: <RiFlaskLine size={16} />, match: "/evals" },
    { to: "/receipts", label: "Receipts", icon: <RiReceiptLine size={16} />, match: "/receipts" },
    { to: "/daemons", label: "Daemons", icon: <RiServerLine size={16} />, match: "/daemons" },
  ];

  return (
    <div className="flex min-h-dvh bg-bg">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      {/* Left rail, desktop */}
      <aside className="sticky top-0 hidden h-dvh w-[216px] shrink-0 flex-col border-r border-border bg-bg md:flex">
        <div className="flex h-[52px] items-center gap-2.5 px-4">
          <LogoMark className="h-[22px] w-[22px] text-ink" />
          <div className="min-w-0 leading-tight">
            <p className="text-[13px] font-medium">Console</p>
            <p className="truncate font-mono text-[10.5px] text-muted">{window.location.host}</p>
          </div>
        </div>
        <nav aria-label="Main" className="flex flex-col gap-px px-2.5 pt-2">
          {nav.map((item) => (
            <RailLink key={item.to} item={item} active={path.startsWith(item.match)} />
          ))}
        </nav>
        <DaemonMiniList daemons={daemons.data} />
        <div className="mt-auto flex flex-col gap-px px-2.5 pb-2">
          {perms.admin && (
            <RailLink
              item={{ to: "/settings", label: "Settings", icon: <RiSettings3Line size={16} />, match: "/settings" }}
              active={path.startsWith("/settings")}
            />
          )}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2.5">
          <UserMenu by={me.by} role={me.role} />
          <ThemeSwitch />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar pending={pending} section={section} />
        <main id="main" className="min-w-0 flex-1 bg-surface pb-[calc(56px+env(safe-area-inset-bottom))] md:pb-0">
          <Suspense fallback={null}>
            <Outlet />
          </Suspense>
        </main>
      </div>

      <BottomBar nav={nav} path={path} admin={perms.admin} />
    </div>
  );
}

const SECTION_TITLES: [string, string][] = [
  ["/inbox", "Inbox"],
  ["/sessions", "Sessions"],
  ["/runs", "Runs"],
  ["/evals", "Evals"],
  ["/receipts", "Receipts"],
  ["/daemons", "Daemons"],
  ["/pair", "Pair"],
  ["/settings", "Settings"],
];

function RailLink({ item, active }: { item: NavItem; active: boolean }) {
  return (
    <Link
      to={item.to}
      className={cn(
        "group flex h-8 items-center gap-2.5 rounded-[4px] px-2.5 text-[13px] text-muted transition-colors hover:bg-surface-2/70 hover:text-ink",
        active && "bg-surface-2 text-ink",
      )}
      aria-current={active ? "page" : undefined}
    >
      <span className={cn("text-faint group-hover:text-ink", active && "text-ink")}>{item.icon}</span>
      <span className="flex-1">{item.label}</span>
      {item.count ? (
        <span
          className="rounded-full border border-warning-line bg-warning-soft px-1.5 py-px font-mono text-[10.5px] leading-[14px] text-warning-ink"
          data-testid="inbox-count"
        >
          {item.count}
        </span>
      ) : null}
    </Link>
  );
}

function DaemonMiniList({ daemons }: { daemons: DaemonView[] | undefined }) {
  if (!daemons || daemons.length === 0) return null;
  return (
    <div className="mt-5 px-2.5">
      <p className="px-2.5 pb-1 text-[11px] font-medium text-muted">Daemons</p>
      <div className="flex flex-col">
        {daemons.slice(0, 8).map((d) => {
          const info = connectionInfo(d);
          return (
            <Link
              key={d.daemon_id}
              to="/daemons/$daemonId"
              params={{ daemonId: d.daemon_id }}
              className="flex h-7 items-center gap-2 rounded-[4px] px-2.5 font-mono text-[12px] text-muted hover:bg-surface-2/70 hover:text-ink"
              title={`${d.name ?? d.daemon_id}: ${info.label}`}
            >
              <span
                className="dot !h-1.5 !w-1.5"
                data-tone={info.tone === "ok" ? "ok" : info.tone === "danger" ? "danger" : "off"}
              />
              <span className="truncate">
                <Visible text={d.name ?? d.daemon_id} />
              </span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

function TopBar({ pending, section }: { pending: number; section: string | undefined }) {
  const status = useLiveStatus();
  const tenant = useTenant();
  return (
    <header className="sticky top-0 z-20 flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border bg-bg/85 px-4 backdrop-blur md:px-5">
      <div className="flex min-w-0 items-center gap-2.5 md:hidden">
        <LogoMark className="h-[20px] w-[20px] text-ink" />
        <span className="text-[13px] font-medium">Console</span>
        {pending > 0 && (
          <Link to="/inbox" className="pill" data-tone="warn" aria-label={`${pending} pending approvals`}>
            {pending} pending
          </Link>
        )}
      </div>
      <div className="hidden min-w-0 items-center gap-2 text-[13px] md:flex">
        <span className="text-muted">Console</span>
        {section && (
          <>
            <span className="text-faint">/</span>
            <span className="font-medium">{section}</span>
          </>
        )}
        {tenant && (
          <span className="ml-2 rounded-[3px] border border-border bg-surface px-1.5 py-px font-mono text-[11.5px] text-muted">
            tenant <Visible text={tenant} />
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <LiveIndicator status={status} />
        <TenantSwitcher />
        <div className="md:hidden">
          <ThemeSwitch compact />
        </div>
      </div>
    </header>
  );
}

function LiveIndicator({ status }: { status: ReturnType<typeof useLiveStatus> }) {
  const label = status === "online" ? "Live" : status === "connecting" ? "Connecting" : "Reconnecting";
  return (
    <span
      className="hidden items-center gap-1.5 px-1.5 text-xs text-muted sm:inline-flex"
      title={status === "online" ? "Receiving live updates" : "Live updates paused; reconnecting"}
      data-live={status}
    >
      <span
        className="dot !h-1.5 !w-1.5"
        data-tone={status === "online" ? "ok" : "warn"}
        data-pulse={status !== "online" || undefined}
      />
      {label}
    </span>
  );
}

/** The tenant switcher (DESIGN 3.6): "All tenants" by default for unscoped users; scoped users see only theirs. */
function TenantSwitcher() {
  const { client, me } = useApp();
  const queries = useQueryClient();
  const tenant = useTenant();
  const navigate = useNavigate();
  const inbox = useQuery(inboxQuery(client, queries));
  const sessions = useQuery(sessionsQuery(client, {}));
  const [custom, setCustom] = useState("");
  const known = useMemo(() => {
    const set = new Set<string>(me.tenants ?? []);
    if (me.tenants === null) {
      for (const i of inbox.data ?? []) if (i.tenant) set.add(i.tenant);
      for (const s of sessions.data?.sessions ?? []) if (s.tenant) set.add(s.tenant);
    }
    if (tenant) set.add(tenant);
    return [...set].sort();
  }, [me.tenants, inbox.data, sessions.data, tenant]);
  const choose = (t: string | undefined) =>
    void navigate({ to: ".", search: (prev: Record<string, unknown>) => ({ ...prev, tenant: t }) } as never);
  const allLabel = me.tenants === null ? "All tenants" : "All my tenants";
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        className="inline-flex h-8 max-w-[180px] items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 text-[13px] text-ink shadow-xs hover:bg-surface-2"
        aria-label="Tenant"
        data-testid="tenant-switcher"
      >
        <RiBuilding2Line size={14} className="shrink-0 text-muted" />
        <span className="truncate">{tenant ? <Visible text={tenant} /> : allLabel}</span>
        <RiArrowDownSLine size={14} className="shrink-0 text-muted" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          align="end"
          sideOffset={6}
          className="z-50 min-w-[220px] rounded-md border border-border bg-surface p-1 text-sm shadow-pop"
        >
          <Menu.Label className="px-2 pb-1 pt-1.5 text-[11px] font-medium text-muted">Tenant</Menu.Label>
          <MenuItem onSelect={() => choose(undefined)} checked={tenant === undefined}>
            {allLabel}
          </MenuItem>
          {known.map((t) => (
            <MenuItem key={t} onSelect={() => choose(t)} checked={tenant === t}>
              <span className="font-mono text-[12.5px]">
                <Visible text={t} />
              </span>
            </MenuItem>
          ))}
          {me.tenants === null && (
            <>
              <Menu.Separator className="my-1 h-px bg-border" />
              <form
                className="flex items-center gap-1.5 p-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (custom.trim()) choose(custom.trim());
                }}
              >
                <input
                  className="field h-8 font-mono text-[12.5px]"
                  placeholder="Another tenant id"
                  value={custom}
                  onChange={(e) => setCustom(e.target.value)}
                  onKeyDown={(e) => e.stopPropagation()}
                  aria-label="Tenant id"
                />
              </form>
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

function MenuItem({ children, onSelect, checked }: { children: ReactNode; onSelect: () => void; checked?: boolean }) {
  return (
    <Menu.Item
      onSelect={onSelect}
      className="flex h-8 cursor-default select-none items-center gap-2 rounded-[3px] px-2 text-[13px] outline-none data-[highlighted]:bg-surface-2"
    >
      <span className="w-4 text-ink">{checked ? <RiCheckLine size={14} /> : null}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </Menu.Item>
  );
}

const THEMES: { value: ThemePref; label: string; Icon: typeof RiSunLine }[] = [
  { value: "light", label: "Light theme", Icon: RiSunLine },
  { value: "dark", label: "Dark theme", Icon: RiMoonLine },
  { value: "system", label: "System theme", Icon: RiComputerLine },
];

/** The landing's three-way theme switch. */
export function ThemeSwitch({ compact }: { compact?: boolean }) {
  const { pref, setPref } = useTheme();
  return (
    // biome-ignore lint/a11y/useSemanticElements: the landing's theme switch markup
    <div
      role="group"
      aria-label="Theme"
      className="inline-flex items-center rounded-md border border-border bg-surface p-0.5"
    >
      {THEMES.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          aria-label={label}
          title={label}
          aria-pressed={pref === value}
          onClick={() => setPref(value)}
          className={cn(
            "grid place-items-center rounded-[3px] text-muted transition-colors hover:text-ink",
            compact ? "h-6 w-6" : "h-6 w-7",
            pref === value && "bg-surface-2 text-ink",
          )}
        >
          <Icon size={13} />
        </button>
      ))}
    </div>
  );
}

function UserMenu({ by, role }: { by: string; role: string }) {
  const { signOut, me } = useApp();
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="flex min-w-0 items-center gap-2 rounded-[4px] px-1 py-0.5 text-left hover:bg-surface-2/70">
        <span className="grid h-6 w-6 shrink-0 place-items-center rounded-[4px] bg-ink font-mono text-[11px] text-bg">
          {(by.replace(/^console:(token:)?/, "")[0] ?? "?").toUpperCase()}
        </span>
        <span className="min-w-0 leading-tight">
          <span className="block truncate text-[12px]">
            <Visible text={by.replace(/^console:/, "")} />
          </span>
          <span className="block text-[10.5px] text-muted">{role}</span>
        </span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          side="top"
          align="start"
          sideOffset={6}
          className="z-50 min-w-[200px] rounded-md border border-border bg-surface p-1 shadow-pop"
        >
          <div className="px-2 py-1.5 text-xs text-muted">
            Signed in as <span className="font-mono text-ink">{by}</span>
            {me.tenants && <div className="mt-0.5">Tenants: {me.tenants.join(", ")}</div>}
          </div>
          <NotifyItem />
          {me.auth_mode === "local" && (
            <Menu.Item
              onSelect={() => void signOut()}
              className="flex h-8 cursor-default items-center gap-2 rounded-[3px] px-2 text-[13px] outline-none data-[highlighted]:bg-surface-2"
            >
              <RiLogoutBoxRLine size={14} /> Sign out
            </Menu.Item>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Browser notifications for new approvals while the tab is hidden: opt-in (DESIGN 6.4). */
function NotifyItem() {
  const [state, setState] = useState<NotifyState>(notifyState);
  if (state === "unsupported") return null;
  return (
    <Menu.Item
      onSelect={(e) => {
        e.preventDefault();
        if (state !== "denied") void setNotify(state !== "on").then(setState);
      }}
      className="flex h-8 cursor-default items-center gap-2 rounded-[3px] px-2 text-[13px] outline-none data-[highlighted]:bg-surface-2"
      data-notify={state}
    >
      <RiNotification3Line size={14} />
      {state === "on"
        ? "Notifications on"
        : state === "denied"
          ? "Notifications blocked by the browser"
          : "Notify me of approvals"}
    </Menu.Item>
  );
}

function BottomBar({ nav, path, admin }: { nav: NavItem[]; path: string; admin: boolean }) {
  const primary = nav.filter((n) => ["/inbox", "/sessions", "/daemons", "/receipts"].includes(n.to));
  const more = [
    ...nav.filter((n) => ["/runs", "/evals"].includes(n.to)),
    ...(admin ? [{ to: "/settings", label: "Settings", icon: <RiSettings3Line size={16} />, match: "/settings" }] : []),
  ];
  const moreActive = more.some((m) => path.startsWith(m.match)) || path.startsWith("/pair");
  return (
    <nav
      aria-label="Main"
      className="safe-bottom fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-border bg-bg/95 backdrop-blur md:hidden"
    >
      {primary.map((item) => {
        const active = path.startsWith(item.match);
        return (
          <Link
            key={item.to}
            to={item.to}
            className={cn(
              "relative flex h-14 flex-col items-center justify-center gap-0.5 text-[10.5px] text-muted",
              active && "text-ink",
            )}
            aria-current={active ? "page" : undefined}
          >
            {item.icon}
            {item.label}
            {item.count ? (
              <span className="absolute left-[calc(50%+6px)] top-1.5 rounded-full bg-warning px-1 font-mono text-[9.5px] leading-[14px] text-white">
                {item.count}
              </span>
            ) : null}
          </Link>
        );
      })}
      <Menu.Root modal={false}>
        <Menu.Trigger
          className={cn(
            "flex h-14 flex-col items-center justify-center gap-0.5 text-[10.5px] text-muted",
            moreActive && "text-ink",
          )}
        >
          <RiMoreLine size={16} />
          More
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content
            side="top"
            align="end"
            sideOffset={8}
            className="z-50 min-w-[180px] rounded-md border border-border bg-surface p-1 shadow-pop"
          >
            {more.map((m) => (
              <Menu.Item key={m.to} asChild>
                <Link
                  to={m.to}
                  className="flex h-9 items-center gap-2.5 rounded-[3px] px-2 text-[13px] outline-none data-[highlighted]:bg-surface-2"
                >
                  <span className="text-muted">{m.icon}</span>
                  {m.label}
                </Link>
              </Menu.Item>
            ))}
            <Menu.Item asChild>
              <span className="flex h-9 items-center gap-2.5 px-2 text-[13px] text-muted">
                <RiStackLine size={16} /> {window.location.host}
              </span>
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </nav>
  );
}
