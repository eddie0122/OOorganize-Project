import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

/**
 * The validated server configuration. Relative paths resolve against the
 * process working directory; the root scripts run from the repository root.
 */
export interface ServerConfig {
  /** Listen address. */
  readonly host: string;
  /** Listen port, 0–65535. */
  readonly port: number;
  /** Directory for local files (default `./data`, resolved against the working directory). */
  readonly dataDir: string;
  /** Database URL; defaults to `pglite:<dataDir>/db`. */
  readonly databaseUrl: string;
  /** Directory of the built web app. */
  readonly webDir: string;
  /** Logging level. */
  readonly logLevel: LogLevel;
  /** Enables the unauthenticated prototype routes and `/collab` (OO_PROTOTYPE=1). */
  readonly prototype: boolean;
}

/** The repository root, three levels up from this file (`apps/server/src` or `apps/server/dist`). */
const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

const ENV_KEYS = [
  "OO_HOST",
  "OO_PORT",
  "OO_DATA_DIR",
  "DATABASE_URL",
  "OO_WEB_DIR",
  "OO_LOG_LEVEL",
  "OO_PROTOTYPE",
] as const;

/**
 * An empty value counts as unset, so `OO_PORT=` in a `.env` file does not
 * crash the server.
 */
function withoutEmptyValues(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    const value = env[key];
    result[key] = value === undefined || value === "" ? undefined : value;
  }
  return result;
}

/** The same URL forms `createDatabase` accepts; the value is never echoed. */
function isSupportedDatabaseUrl(url: string): boolean {
  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
    return true;
  }
  if (url === "pglite::memory:") {
    return true;
  }
  if (!url.startsWith("pglite:")) {
    return false;
  }
  const dataDir = url.slice("pglite:".length);
  return dataDir.length > 0 && !dataDir.startsWith(":");
}

const envSchema = z.object({
  OO_HOST: z.string().min(1).default("127.0.0.1"),
  OO_PORT: z.coerce.number().int().min(0).max(65535).default(7788),
  OO_DATA_DIR: z.string().min(1).default("./data"),
  DATABASE_URL: z
    .string()
    .min(1)
    .refine(isSupportedDatabaseUrl, "Unsupported database URL.")
    .optional(),
  OO_WEB_DIR: z.string().min(1).default(resolve(REPO_ROOT, "apps/web/dist")),
  OO_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  OO_PROTOTYPE: z.enum(["0", "1"]).default("0"),
});

/**
 * Validates the environment and returns a frozen {@link ServerConfig}. A bad
 * value throws one error listing every bad variable by name; variable values
 * are never printed, because `DATABASE_URL` can contain a password.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = envSchema.safeParse(withoutEmptyValues(env));
  if (!parsed.success) {
    const names = [
      ...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "value"))),
    ];
    throw new Error(`Invalid configuration: ${names.join(", ")}`);
  }
  const values = parsed.data;
  const dataDir = resolve(values.OO_DATA_DIR);
  return Object.freeze({
    host: values.OO_HOST,
    port: values.OO_PORT,
    dataDir,
    databaseUrl: values.DATABASE_URL ?? `pglite:${dataDir}/db`,
    webDir: resolve(values.OO_WEB_DIR),
    logLevel: values.OO_LOG_LEVEL,
    prototype: values.OO_PROTOTYPE === "1",
  });
}
