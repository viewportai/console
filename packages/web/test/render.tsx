import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { ConsoleClient, type Me } from "@viewportai/console/client";
import type { ReactNode } from "react";
import { AppProvider, permissionsOf } from "../src/lib/app";

export function me(role: Me["role"], over: Partial<Me> = {}): Me {
  const scopes: Me["scopes"] =
    role === "admin"
      ? ["read", "control", "approve", "admin"]
      : role === "controller"
        ? ["read", "control", "approve"]
        : ["read"];
  return {
    id: role,
    kind: "user",
    by: `console:${role}`,
    role,
    scopes,
    tenants: null,
    auth_mode: "local",
    console: {
      peer_id: "vpp_a71c0dk2m9xq44rspp1ety8wbn",
      fingerprint: ["vpp_a71c", "0dk2", "m9xq", "44rs", "pp1e", "ty8w", "bn"],
    },
    ...over,
  };
}

/** Render inside the app's providers and a memory router, with a client whose fetch is `fetch`. */
export async function renderApp(
  ui: ReactNode,
  options: { me?: Me; fetch?: typeof fetch; queries?: QueryClient; path?: string } = {},
) {
  const client = new ConsoleClient({
    url: "http://console.test",
    token: "vcs_test",
    fetch: options.fetch ?? (async () => new Response("{}", { status: 404 })),
  });
  const queries = options.queries ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const who = options.me ?? me("admin");
  const value = { client, me: who, perms: permissionsOf(who), serverOffsetMs: 0, signOut: async () => {} };
  const rootRoute = createRootRoute({ component: () => <>{ui}</> });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: [options.path ?? "/"] }),
  });
  const result = render(
    <QueryClientProvider client={queries}>
      <AppProvider value={value}>
        <RouterProvider router={router as never} />
      </AppProvider>
    </QueryClientProvider>,
  );
  await router.load();
  return { ...result, client, queries, router };
}
