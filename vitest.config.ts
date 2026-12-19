import { defaultClientConditions, defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["source", ...defaultClientConditions],
  },
  environments: {
    ssr: {
      resolve: {
        conditions: ["source", ...defaultServerConditions],
      },
    },
  },
  test: {
    environment: "node",
    include: ["{apps,packages}/*/test/**/*.test.ts", "{apps,packages}/*/test/**/*.test.tsx"],
    exclude: [".aaagent/**", "**/node_modules/**", "**/dist/**"],
  },
});
