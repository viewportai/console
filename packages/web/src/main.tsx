import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { describeError } from "./lib/app";
import { captureFragment, installFragmentListener } from "./lib/fragment";
import { applyTheme, readThemePref } from "./lib/theme";
import { makeRouter } from "./router";

// Secrets in the fragment (`/login#t=`, `/pair#...`) leave the URL before anything else runs (DESIGN 4.2, 11 row 13).
captureFragment();
installFragmentListener();
applyTheme(readThemePref());

const queries = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (count, error) => {
        const { status } = describeError(error);
        // 4xx answers are final; transport errors retry a little.
        return status !== undefined && status < 500 ? false : count < 2;
      },
      refetchOnWindowFocus: false,
    },
  },
});

const router = makeRouter();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queries}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
