import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

function findFreePort(): number {
  const script = `
    const net = require("node:net");
    const server = net.createServer();
    server.on("error", () => process.exit(1));
    server.listen(0, "127.0.0.1", () => {
      console.log(server.address().port);
      server.close();
    });
  `;
  const env = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  const output = execFileSync(process.execPath, ["-e", script], { encoding: "utf8", env }).trim();
  const port = Number(output);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Could not allocate a free port: ${JSON.stringify(output)}`);
  }
  return port;
}

const port = process.env.OO_E2E_PORT ? Number(process.env.OO_E2E_PORT) : findFreePort();
process.env.OO_E2E_PORT = String(port);
const baseURL = `http://127.0.0.1:${port}`;
const e2eDist = fileURLToPath(new URL("node_modules/.cache/oo-e2e-web", import.meta.url));
const e2eData = fileURLToPath(new URL("node_modules/.cache/oo-e2e-data", import.meta.url));
const builtServerEntry = fileURLToPath(new URL("apps/server/dist/main.js", import.meta.url));

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL,
    headless: true,
    launchOptions: {
      env: {
        ...process.env,
        LD_LIBRARY_PATH: process.env.OO_CHROMIUM_LIBS ?? process.env.LD_LIBRARY_PATH ?? "",
      },
    },
  },
  webServer: {
    command:
      `rm -rf "${e2eDist}" "${e2eData}" && ` +
      `pnpm --filter @ooorganize/server... build && ` +
      `VITE_E2E=1 pnpm --filter @ooorganize/web exec vite build --outDir "${e2eDist}" --emptyOutDir --logLevel warn && ` +
      `OO_HOST=127.0.0.1 OO_PORT=${port} OO_DATA_DIR="${e2eData}" OO_WEB_DIR="${e2eDist}" ` +
      `OO_LOG_LEVEL=warn OO_PROTOTYPE=1 ` +
      `node "${builtServerEntry}"`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
