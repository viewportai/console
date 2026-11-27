import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  retainSearchParams,
  useRouterState,
} from "@tanstack/react-router";
import { lazy } from "react";
import { Authed } from "./app/Authed";
import { NotFound } from "./app/NotFound";
import { RouteError } from "./app/StaleBuild";
import { DaemonDetailPage, DaemonsPage } from "./features/daemons/DaemonsPage";
import { EvalsPage, EvalsSourcePage } from "./features/evals/EvalsPage";
import { InboxPage } from "./features/inbox/InboxPage";
import { LoginPage } from "./features/login/LoginPage";
import { PairPage } from "./features/pair/PairPage";
import { ReceiptEntryPage, ReceiptsChainPage, ReceiptsPage } from "./features/receipts/ReceiptsPage";
import { RunDetailPage, RunsPage } from "./features/runs/RunsPage";
import { NewSessionPage } from "./features/sessions/NewSessionPage";
import { SessionsPage } from "./features/sessions/SessionsPage";
import { SettingsPage } from "./features/settings/SettingsPage";
import { importWithReload } from "./lib/stale-build";

const SessionPage = lazy(importWithReload(() => import("./features/sessions/SessionPage")));

/** Search params are typed per route (DESIGN 10: typed URLs for every filter). Unknown values are dropped. */
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= 256 ? v : undefined;
const oneOf = <T extends string>(v: unknown, values: readonly T[]): T | undefined =>
  values.includes(v as T) ? (v as T) : undefined;
const clean = <T extends Record<string, unknown>>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export const SESSION_VIEWS = ["conversation", "terminal", "timeline", "events"] as const;
export type SessionViewName = (typeof SESSION_VIEWS)[number];
export const RECEIPT_RANGES = ["1h", "24h", "7d", "all"] as const;

function RootLayout() {
  const atLogin = useRouterState({ select: (s) => s.location.pathname === "/login" });
  const loginMatched = useRouterState({ select: (s) => s.matches.some((m) => m.routeId === "/login") });
  // During a navigation to /login the URL changes before the matches do. Rendering the old route there would put a
  // signed-in screen outside its providers (sign out), and rendering Authed would redirect again (a loop), so the
  // moment in between renders nothing.
  if (atLogin) return loginMatched ? <Outlet /> : null;
  return <Authed />;
}

const rootRoute = createRootRoute({
  validateSearch: (s: Record<string, unknown>): { tenant?: string } => clean({ tenant: str(s.tenant) }),
  // The tenant filter follows every navigation (DESIGN 3.6: `?tenant=` on every list).
  search: { middlewares: [retainSearchParams(["tenant"])] },
  component: RootLayout,
  notFoundComponent: NotFound,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (s: Record<string, unknown>): { next?: string } => clean({ next: str(s.next) }),
  component: LoginPage,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: () => null,
});

const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/inbox",
  validateSearch: (s: Record<string, unknown>): { view?: "pending" | "recent"; source?: string } =>
    clean({ view: oneOf(s.view, ["pending", "recent"] as const), source: str(s.source) }),
  component: InboxPage,
});

const inboxItemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/inbox/$key",
  validateSearch: (s: Record<string, unknown>): { view?: "pending" | "recent"; source?: string } =>
    clean({ view: oneOf(s.view, ["pending", "recent"] as const), source: str(s.source) }),
  component: InboxPage,
});

const sessionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sessions",
  validateSearch: (s: Record<string, unknown>): { daemon?: string; status?: string; q?: string } =>
    clean({ daemon: str(s.daemon), status: str(s.status), q: str(s.q) }),
  component: SessionsPage,
});

const newSessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sessions/new",
  validateSearch: (s: Record<string, unknown>): { daemon?: string } => clean({ daemon: str(s.daemon) }),
  component: NewSessionPage,
});

const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sessions/$daemonId/$sessionId",
  validateSearch: (s: Record<string, unknown>): { view?: SessionViewName } =>
    clean({ view: oneOf(s.view, SESSION_VIEWS) }),
  component: SessionPage,
});

const runsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs",
  validateSearch: (s: Record<string, unknown>): { source?: string; status?: string } =>
    clean({ source: str(s.source), status: str(s.status) }),
  component: RunsPage,
});

const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$sourceId/$trajectoryId",
  component: RunDetailPage,
});

const evalsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/evals", component: EvalsPage });
const evalsSourceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/evals/$sourceId",
  component: EvalsSourcePage,
});
const evalsSplatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/evals/$sourceId/$",
  component: EvalsSourcePage,
});

export interface ReceiptSearch {
  kind?: string;
  approval?: string;
  by?: string;
  tool?: string;
  status?: string;
  chain?: string;
  range?: (typeof RECEIPT_RANGES)[number];
  group?: "entries" | "lifecycle";
}

const receiptsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/receipts", component: ReceiptsPage });
const receiptsChainRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/receipts/$sourceId",
  validateSearch: (s: Record<string, unknown>): ReceiptSearch =>
    clean({
      kind: str(s.kind),
      approval: str(s.approval),
      by: str(s.by),
      tool: str(s.tool),
      status: str(s.status),
      chain: str(s.chain),
      range: oneOf(s.range, RECEIPT_RANGES),
      group: oneOf(s.group, ["entries", "lifecycle"] as const),
    }),
  component: ReceiptsChainPage,
});
const receiptEntryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/receipts/$sourceId/$seq",
  validateSearch: (s: Record<string, unknown>): { chain?: string } => clean({ chain: str(s.chain) }),
  component: ReceiptEntryPage,
});

const daemonsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/daemons", component: DaemonsPage });
const daemonRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/daemons/$daemonId",
  component: DaemonDetailPage,
});

const pairRoute = createRoute({ getParentRoute: () => rootRoute, path: "/pair", component: PairPage });

export const SETTINGS_SECTIONS = ["sources", "users", "tokens", "identity", "doctor"] as const;
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  beforeLoad: () => {
    throw redirect({ to: "/settings/$section", params: { section: "sources" } });
  },
});
const settingsSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/$section",
  component: SettingsPage,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  indexRoute,
  inboxRoute,
  inboxItemRoute,
  sessionsRoute,
  newSessionRoute,
  sessionRoute,
  runsRoute,
  runRoute,
  evalsRoute,
  evalsSourceRoute,
  evalsSplatRoute,
  receiptsRoute,
  receiptsChainRoute,
  receiptEntryRoute,
  daemonsRoute,
  daemonRoute,
  pairRoute,
  settingsRoute,
  settingsSectionRoute,
]);

export function makeRouter() {
  return createRouter({
    routeTree,
    defaultPreload: false,
    scrollRestoration: true,
    defaultErrorComponent: ({ error }) => <RouteError error={error} />,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}

export {
  daemonRoute,
  evalsSourceRoute,
  evalsSplatRoute,
  inboxItemRoute,
  inboxRoute,
  loginRoute,
  newSessionRoute,
  receiptEntryRoute,
  receiptsChainRoute,
  rootRoute,
  runRoute,
  runsRoute,
  sessionRoute,
  sessionsRoute,
  settingsSectionRoute,
};
