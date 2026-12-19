import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_ENTRY = join(REPO_ROOT, "apps/server/dist/main.js");
const WEB_DIST = join(REPO_ROOT, "node_modules/.cache/oo-e2e-web");

export async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("expected a TCP address"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for server exit")),
      timeoutMs,
    );
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export interface CollabServer {
  readonly port: number;
  readonly baseURL: string;
  readonly dataDir: string;
  readonly root: string;
  output(): string;
  stop(): Promise<void>;
}

async function waitForHealth(
  baseURL: string,
  child: ChildProcess,
  output: () => string,
): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before listening: ${output()}`);
    }
    try {
      const response = await fetch(`${baseURL}/api/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.status === 200) return;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) {
      throw new Error(`server did not become healthy: ${output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function startCollabServer(
  options: { readonly port?: number; readonly dataDir?: string; readonly root?: string } = {},
): Promise<CollabServer> {
  const root =
    options.root ??
    (options.dataDir === undefined
      ? await mkdtemp(join(tmpdir(), "ooorganize-e2e-collab-"))
      : undefined);
  const dataDir = options.dataDir ?? join(root as string, "data");
  const port = options.port ?? (await findFreePort());
  let output = "";
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      OO_HOST: "127.0.0.1",
      OO_PORT: String(port),
      OO_DATA_DIR: dataDir,
      OO_WEB_DIR: WEB_DIST,
      OO_LOG_LEVEL: "warn",
      OO_PROTOTYPE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    output += chunk;
  });
  const baseURL = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(baseURL, child, () => output);
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
  let stopped = false;
  return {
    port,
    baseURL,
    dataDir,
    root: root as string,
    output: () => output,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        try {
          await waitForExit(child, 10_000);
        } catch {
          child.kill("SIGKILL");
          await waitForExit(child, 3000).catch(() => {});
        }
      }
    },
  };
}

export async function removeServerDir(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}
