import preset from "./src/ui/tailwind-preset.js";

/** @type {import('tailwindcss').Config} */
export default {
  presets: [preset],
  content: ["./index.html", "./src/**/*.{ts,tsx}", "./node_modules/@viewportai/evals-viewer/dist/**/*.js"],
  theme: {
    extend: {
      fontSize: {
        // Console density (DESIGN 9.3): 13px in tables and logs, 14px in prose.
        "2xs": ["0.6875rem", { lineHeight: "1rem" }],
        xs: ["0.75rem", { lineHeight: "1.125rem" }],
        sm: ["0.8125rem", { lineHeight: "1.25rem" }],
        base: ["0.875rem", { lineHeight: "1.4rem" }],
      },
    },
  },
};
