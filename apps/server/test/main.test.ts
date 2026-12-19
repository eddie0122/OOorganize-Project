import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const MAIN_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const TSX_LOADER = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));

const MANAGED_ENV_KEYS = [
  "OO_HOST",
  "OO_PORT",
  "OO_DATA_DIR",
  "DATABASE_URL",
  "OO_WEB_DIR",
  "OO_LOG_LEVEL",
] as const;

interface ChildServer {
  readonly child: ChildProcess;
  output(): { stdout: string; stderr: string };
}

function startChild(env: Record<string, string>): ChildServer {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of MANAGED_ENV_KEYS) {
    delete baseEnv[key];
  }
  const child = spawn(
    process.execPath,
    ["--import", TSX_LOADER, "--conditions=source", MAIN_PATH],
    {
      cwd: REPO_ROOT,
      env: { ...baseEnv, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  return {
    child,
    output: () => ({ stdout, stderr }),
  };
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function waitFor<T>(
  check: () => T | Promise<T | undefined> | undefined,
  timeoutMs: number,
  describeTimeout: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(describeTimeout());
    }
    await delay(50);
  }
}

function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("timed out waiting for the child process to exit"));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill("SIGKILL");
  try {
    await waitForExit(child, 3000);
  } catch {
    // Nothing else can be done.
  }
}

async function createTempLayout(): Promise<{ root: string; webDir: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "ooorganize-main-test-"));
  const webDir = join(root, "web");
  const dataDir = join(root, "data");
  await mkdir(webDir, { recursive: true });
  await writeFile(join(webDir, "index.html"), "<!doctype html><title>test</title>");
  return { root, webDir, dataDir };
}

function listeningPort(child: ChildServer): number | undefined {
  const { stdout, stderr } = child.output();
  const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout + stderr);
  if (match?.[1] === undefined) {
    return undefined;
  }
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

async function fetchHealth(port: number): Promise<Response | undefined> {
  try {
    return await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    return undefined;
  }
}

describe("main.ts", () => {
  it("starts on port 0, answers health and exits 0 on SIGTERM", async () => {
    const layout = await createTempLayout();
    const server = startChild({
      OO_HOST: "127.0.0.1",
      OO_PORT: "0",
      OO_DATA_DIR: layout.dataDir,
      OO_WEB_DIR: layout.webDir,
      OO_LOG_LEVEL: "info",
    });
    try {
      const port = await waitFor(
        () => listeningPort(server),
        15_000,
        () => `server did not start: ${JSON.stringify(server.output())}`,
      );
      const response = await waitFor(
        async () => {
          if (server.child.exitCode !== null) {
            throw new Error(`server exited early: ${JSON.stringify(server.output())}`);
          }
          const candidate = await fetchHealth(port);
          return candidate?.status === 200 ? candidate : undefined;
        },
        10_000,
        () => `health check did not answer 200: ${JSON.stringify(server.output())}`,
      );
      expect(JSON.parse(await response.text())).toMatchObject({
        status: "ok",
        database: "ok",
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
      const requestId = response.headers.get("x-request-id");
      expect(requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      await waitFor(
        () => (server.output().stdout.includes(`"reqId":"${requestId ?? ""}"`) ? true : undefined),
        2000,
        () => `server logs did not use the response request id: ${JSON.stringify(server.output())}`,
      );

      server.child.kill("SIGTERM");
      server.child.kill("SIGTERM");
      const exit = await waitForExit(server.child, 8000);
      expect(exit).toEqual({ code: 0, signal: null });
    } finally {
      await stopChild(server.child);
      await rm(layout.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("exits 1 with a clear message when the port is already in use", async () => {
    const layout = await createTempLayout();
    const blocker: Server = createServer((_request, response) => {
      response.end("busy");
    });
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    const address = blocker.address();
    if (address === null || typeof address === "string") {
      await new Promise<void>((resolve) => {
        blocker.close(() => {
          resolve();
        });
      });
      await rm(layout.root, { recursive: true, force: true });
      throw new Error("expected a TCP address for the blocker server");
    }

    const server = startChild({
      OO_HOST: "127.0.0.1",
      OO_PORT: String(address.port),
      OO_DATA_DIR: layout.dataDir,
      OO_WEB_DIR: layout.webDir,
      OO_LOG_LEVEL: "info",
    });
    try {
      const exit = await waitForExit(server.child, 15_000);
      expect(exit.code).toBe(1);
      expect(exit.signal).toBeNull();
      const output = `${server.output().stdout}${server.output().stderr}`;
      expect(output).toContain("ooorganize: startup failed");
      expect(output).toMatch(/EADDRINUSE|address already in use/i);
    } finally {
      await stopChild(server.child);
      await new Promise<void>((resolve) => {
        blocker.close(() => {
          resolve();
        });
      });
      await rm(layout.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("logs one clear startup error without printing DATABASE_URL values", async () => {
    const layout = await createTempLayout();
    const server = startChild({
      OO_HOST: "127.0.0.1",
      OO_PORT: "0",
      OO_DATA_DIR: layout.dataDir,
      OO_WEB_DIR: layout.webDir,
      DATABASE_URL: "mysql://user:very-secret-password@db.example.com/app",
      OO_LOG_LEVEL: "info",
    });
    try {
      const exit = await waitForExit(server.child, 15_000);
      expect(exit.code).toBe(1);
      expect(exit.signal).toBeNull();
      const { stdout, stderr } = server.output();
      const output = `${stdout}${stderr}`;
      expect(output).toContain("ooorganize: startup failed");
      expect(output).toContain("DATABASE_URL");
      expect(output).not.toContain("very-secret-password");
      expect(output).not.toContain("mysql://");
      const lines = output
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      expect(lines).toHaveLength(1);
    } finally {
      await stopChild(server.child);
      await rm(layout.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports a non-empty startup error for an unreachable Postgres without the password", async () => {
    const layout = await createTempLayout();
    const server = startChild({
      OO_HOST: "127.0.0.1",
      OO_PORT: "0",
      OO_DATA_DIR: layout.dataDir,
      OO_WEB_DIR: layout.webDir,
      DATABASE_URL: "postgres://user:very-secret-password@localhost:1/db",
      OO_LOG_LEVEL: "info",
    });
    try {
      const exit = await waitForExit(server.child, 15_000);
      expect(exit.code).toBe(1);
      expect(exit.signal).toBeNull();
      const output = `${server.output().stdout}${server.output().stderr}`;
      const lines = output
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      expect(lines).toHaveLength(1);
      const line = lines[0] ?? "";
      expect(line).toMatch(/^ooorganize: startup failed: .+/);
      expect(line.length).toBeGreaterThan("ooorganize: startup failed: ".length);
      expect(line).toMatch(/ECONNREFUSED/i);
      expect(output).not.toContain("very-secret-password");
      expect(output).not.toContain("postgres://");
    } finally {
      await stopChild(server.child);
      await rm(layout.root, { recursive: true, force: true });
    }
  }, 30_000);
});
