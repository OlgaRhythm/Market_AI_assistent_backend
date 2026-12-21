import path from "node:path";

export type McpTransport = "stdio" | "http";

export interface McpConfig {
  backendUrl: string;
  fastApiUrl: string;
  marketplaceUrl: string;
  ssoToken: string | undefined;
  username: string;
  password: string;
  enableWriteTools: boolean;
  reportOutputDir: string;
  transport: McpTransport;
  httpHost: string;
  httpPort: number;
  requestTimeoutMs: number;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const transportRaw = (env.MCP_TRANSPORT ?? "stdio").trim().toLowerCase();
  if (transportRaw !== "stdio" && transportRaw !== "http") {
    throw new Error("MCP_TRANSPORT must be either stdio or http.");
  }

  return {
    backendUrl: trimTrailingSlash(env.BACKEND_URL ?? "http://localhost:5005"),
    fastApiUrl: trimTrailingSlash(env.FASTAPI_HOST ?? "http://localhost:8000"),
    marketplaceUrl: trimTrailingSlash(env.MARKETPLACE_URL ?? "http://localhost:8081"),
    ssoToken: env.MCP_SSO_TOKEN?.trim() || undefined,
    username: env.MCP_USERNAME ?? "alice",
    password: env.MCP_PASSWORD ?? "alice123",
    enableWriteTools: parseBoolean(env.MCP_ENABLE_WRITE_TOOLS, false),
    reportOutputDir: path.resolve(env.REPORT_OUTPUT_DIR ?? "report-output"),
    transport: transportRaw,
    httpHost: env.MCP_HTTP_HOST ?? "127.0.0.1",
    httpPort: parsePositiveInt(env.MCP_HTTP_PORT, 8090, "MCP_HTTP_PORT"),
    requestTimeoutMs: parsePositiveInt(env.MCP_REQUEST_TIMEOUT_MS, 30000, "MCP_REQUEST_TIMEOUT_MS"),
  };
}
