import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    // Test daemons register their homes in a temp registry, never the owner's ~/.viewport/daemon-homes.
    globalSetup: ["test/support/daemon-homes-setup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**"],
      // Only the pure barrel (src/index.ts re-exports) and the CLI entry are excluded; client and testing count.
      exclude: ["src/cli/bin.ts", "src/index.ts", "src/**/types.ts"],
      reporter: ["text-summary", "text"],
      thresholds: { lines: 90, functions: 90, statements: 90, branches: 85 },
    },
  },
});
