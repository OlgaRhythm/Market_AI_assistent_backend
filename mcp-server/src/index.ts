#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createHttpServer } from "./http.js";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./server.js";
import { SystemClient } from "./systemClient.js";

function log(message: string, fields: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "info",
    service: "mcp",
    message,
    ...fields,
  }));
}

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new SystemClient({
    backendUrl: config.backendUrl,
    fastApiUrl: config.fastApiUrl,
    marketplaceUrl: config.marketplaceUrl,
    ssoToken: config.ssoToken,
    username: config.username,
    password: config.password,
    requestTimeoutMs: config.requestTimeoutMs,
  });

  if (config.transport === "http") {
    const httpServer = createHttpServer(client, config);
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(config.httpPort, config.httpHost, () => resolve());
    });
    log("mcp server started", {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      transport: "http",
      host: config.httpHost,
      port: config.httpPort,
      endpoint: "/mcp",
      write_tools_enabled: config.enableWriteTools,
    });

    const shutdown = () => {
      httpServer.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  const server = createServer({ client, config });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is reserved for the MCP protocol; diagnostics go to stderr.
  log("mcp server started", {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    transport: "stdio",
    write_tools_enabled: config.enableWriteTools,
  });
}

main().catch((error) => {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "error",
    service: "mcp",
    message: "mcp server failed to start",
    error: error instanceof Error ? error.message : String(error),
  }));
  process.exit(1);
});
