import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: { "@viewportai/console/client": here("../console/src/client/index.ts") },
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["test/setup.ts"],
    css: false,
    coverage: {
      provider: "v8",
      // Unit coverage measures the UI's state logic; screens are covered end to end (e2e/, Playwright).
      include: [
        "src/lib/**/*.{ts,tsx}",
        "src/features/**/model.ts",
        "src/features/sessions/stream.ts",
        "src/features/sessions/terminal-input.ts",
        "src/components/text.tsx",
        "src/components/status.tsx",
      ],
      // Browser-only glue, exercised in Playwright: CSSOM style routing, blob downloads, media-query hooks.
      exclude: ["src/lib/csp-styles.ts", "src/lib/download.ts", "src/lib/hooks.ts"],
      reporter: ["text-summary"],
      thresholds: { lines: 90, statements: 90, functions: 85, branches: 85 },
    },
  },
});
