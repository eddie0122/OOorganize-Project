import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const server = "http://localhost:7788";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": server,
      "/v1": server,
      "/mcp": server,
      "/collab": { target: server, ws: true },
    },
  },
  build: {
    outDir: "dist",
  },
});
