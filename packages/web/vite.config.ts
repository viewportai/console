import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Tests only (the stale-chunk e2e): a tag in every chunk name, so a rebuild of unchanged code still renames them.
const tag = process.env.WEB_BUILD_TAG ? `-${process.env.WEB_BUILD_TAG.replace(/[^a-z0-9]/gi, "")}` : "";

/**
 * The SPA builds into packages/console/dist/web, which the Console server serves with its strict CSP
 * (DESIGN 11 row 2): no inline scripts or styles, so nothing here may inline either.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    // The linked evals viewer resolves its own React otherwise: one copy only.
    dedupe: ["react", "react-dom"],
    alias: {
      // The browser-safe typed client, from source, so the web build never waits on the server build.
      "@viewportai/console/client": here("../console/src/client/index.ts"),
    },
  },
  build: {
    outDir: here("../console/dist/web"),
    emptyOutDir: true,
    // Inlined assets would become data: URLs; keep fonts and images as files ('self').
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        entryFileNames: `assets/[name]-[hash]${tag}.js`,
        chunkFileNames: `assets/[name]-[hash]${tag}.js`,
        assetFileNames: `assets/[name]-[hash]${tag}[extname]`,
      },
    },
  },
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://127.0.0.1:7071", ws: true, changeOrigin: false } },
  },
});
