import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["source"],
  },
  environments: {
    ssr: {
      resolve: {
        conditions: ["source"],
      },
    },
  },
  test: {
    environment: "node",
    include: ["{apps,packages}/*/test/**/*.test.ts"],
    exclude: [".aaagent/**", "**/node_modules/**", "**/dist/**"],
  },
});
