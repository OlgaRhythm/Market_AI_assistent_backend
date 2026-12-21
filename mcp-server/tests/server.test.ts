import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type McpConfig } from "../src/config.js";
import { createHttpServer } from "../src/http.js";
import { createServer } from "../src/server.js";
import { SystemClient } from "../src/systemClient.js";

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function fakeJwt(expSeconds: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: "5", exp: expSeconds })}.signature`;
}

const requests: RecordedRequest[] = [];
const validToken = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
let upstream: http.Server;
let upstreamUrl = "";
let failReportExport = false;

function startUpstream(): Promise<void> {
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://localhost");
      requests.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body });

      const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "Content-Type": "application/json", ...headers });
        res.end(typeof payload === "string" || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
      };

      if (req.method === "POST" && url.pathname === "/api/auth/login") {
        const parsed = JSON.parse(body) as { username?: string; password?: string };
        if (parsed.username === "alice" && parsed.password === "alice123") {
          send(200, { token: validToken });
        } else {
          send(401, { error: "Invalid username or password." });
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/orders") {
        if (req.headers.authorization !== `Bearer ${validToken}`) {
          send(401, { error: "Missing bearer token." });
          return;
        }
        send(200, [{ id: 1, orderComposition: "Milk", status: "DELIVERING", deliveryDate: "2026-12-22" }]);
        return;
      }
      if (req.method === "POST" && url.pathname === "/assistant/classify") {
        send(200, { category: "order", intent: "order_status", confidence: 0.91, model: "test-model", duration_ms: 1.2 });
        return;
      }
      if (req.method === "GET" && url.pathname === "/reports") {
        send(200, { reports: [{ id: "support-activity" }, { id: "escalations" }] });
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/reports/") && url.pathname.endsWith("/export")) {
        if (failReportExport) {
          send(502, { error: "Report rendering service is unavailable." });
          return;
        }
        const format = url.searchParams.get("format");
        const report = url.pathname.split("/")[2];
        const filename = `${report}-user-${url.searchParams.get("userId")}.${format}`;
        send(
          200,
          format === "pdf" ? Buffer.from("%PDF-1.5 test") : "\uFEFFid,status\r\n1,OK\r\n",
          {
            "Content-Type": format === "pdf" ? "application/pdf" : "text/csv; charset=utf-8",
            "X-Report-Filename": filename,
          },
        );
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/reports/")) {
        const report = url.pathname.split("/")[2];
        const userId = Number(url.searchParams.get("userId"));
        send(200, {
          meta: { report, userId, from: url.searchParams.get("from") ?? "2026-11-22", to: url.searchParams.get("to") ?? "2026-12-21" },
          summary: { totalSessions: 1 },
          rows: [{ sessionId: "101" }],
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/support") {
        if (req.headers.authorization !== `Bearer ${validToken}`) {
          send(401, { error: "Missing bearer token." });
          return;
        }
        const parsed = JSON.parse(body) as { sessionId: number; message: string };
        send(200, { type: "INSTRUCTION", content: `echo:${parsed.sessionId}:${parsed.message}` });
        return;
      }
      send(404, { error: "Not found." });
    });
  });
  return new Promise((resolve) => {
    upstream.listen(0, "127.0.0.1", () => {
      const address = upstream.address();
      if (address && typeof address === "object") upstreamUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

function testConfig(overrides: Partial<McpConfig> = {}): McpConfig {
  return {
    ...loadConfig({}),
    backendUrl: upstreamUrl,
    fastApiUrl: upstreamUrl,
    marketplaceUrl: upstreamUrl,
    reportOutputDir: path.join(os.tmpdir(), "mcp-test-reports"),
    enableWriteTools: false,
    ...overrides,
  };
}

async function connectClient(config: McpConfig) {
  const client = new SystemClient({
    backendUrl: config.backendUrl,
    fastApiUrl: config.fastApiUrl,
    marketplaceUrl: config.marketplaceUrl,
    ssoToken: config.ssoToken,
    username: config.username,
    password: config.password,
    requestTimeoutMs: config.requestTimeoutMs,
  });
  const server = createServer({ client, config });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
  await mcpClient.connect(clientTransport);
  return { mcpClient, server };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((item) => item.text ?? "").join("\n");
}

before(startUpstream);
after(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

describe("MCP server", () => {
  test("read-only режим публикует 4 инструмента и не публикует send_support_message", async () => {
    requests.length = 0;
    const { mcpClient } = await connectClient(testConfig());
    const { tools } = await mcpClient.listTools();
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ["classify_message", "generate_report", "get_orders", "get_support_activity"]);
    const { resources } = await mcpClient.listResources();
    assert.ok(resources.some((resource) => resource.uri === "assistant://reports/catalog"));
    await mcpClient.close();
  });

  test("write-режим добавляет send_support_message", async () => {
    const { mcpClient } = await connectClient(testConfig({ enableWriteTools: true }));
    const { tools } = await mcpClient.listTools();
    assert.ok(tools.some((tool) => tool.name === "send_support_message"));
    await mcpClient.close();
  });

  test("classify_message вызывает ML API и возвращает traceId", async () => {
    requests.length = 0;
    const { mcpClient } = await connectClient(testConfig());
    const result = await mcpClient.callTool({ name: "classify_message", arguments: { text: "Где мой заказ?" } });
    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(textOf(result)) as Record<string, unknown>;
    assert.equal(parsed.intent, "order_status");
    assert.equal(parsed.confidence, 0.91);
    assert.match(String(parsed.traceId), /^[0-9a-f-]{36}$/);
    assert.equal(requests[0].url, "/assistant/classify");
    assert.equal(requests[0].headers["x-trace-id"], parsed.traceId);
  });

  test("get_orders логинится в marketplace, кэширует токен и передаёт Bearer в backend", async () => {
    requests.length = 0;
    const { mcpClient } = await connectClient(testConfig());
    const first = await mcpClient.callTool({ name: "get_orders", arguments: {} });
    const second = await mcpClient.callTool({ name: "get_orders", arguments: {} });
    assert.equal(first.isError, undefined);
    assert.equal(second.isError, undefined);
    const orders = JSON.parse(textOf(first)) as { orders: Array<{ id: number }> };
    assert.equal(orders.orders[0].id, 1);
    const logins = requests.filter((request) => request.url === "/api/auth/login");
    assert.equal(logins.length, 1, "token must be cached between calls");
    const orderCalls = requests.filter((request) => request.url === "/orders");
    assert.equal(orderCalls.length, 2);
    assert.equal(orderCalls[0].headers.authorization, `Bearer ${validToken}`);
  });

  test("get_support_activity вызывает /reports/:id без Authorization и передаёт userId/period", async () => {
    requests.length = 0;
    const { mcpClient } = await connectClient(testConfig());
    const result = await mcpClient.callTool({
      name: "get_support_activity",
      arguments: { userId: 5, report: "escalations", from: "2026-12-01", to: "2026-12-21" },
    });
    assert.equal(result.isError, undefined);
    const reportRequest = requests.find((request) => request.url.startsWith("/reports/escalations"));
    assert.ok(reportRequest);
    assert.equal(reportRequest.headers.authorization, undefined);
    const url = new URL(reportRequest.url, "http://localhost");
    assert.equal(url.searchParams.get("userId"), "5");
    assert.equal(url.searchParams.get("from"), "2026-12-01");
    assert.equal(url.searchParams.get("to"), "2026-12-21");
    const parsed = JSON.parse(textOf(result)) as { meta: { userId: number; report: string } };
    assert.equal(parsed.meta.userId, 5);
    assert.equal(parsed.meta.report, "escalations");
  });

  test("get_support_activity отклоняет невалидный userId", async () => {
    const { mcpClient } = await connectClient(testConfig());
    const result = await mcpClient.callTool({ name: "get_support_activity", arguments: { userId: 0 } });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /userId|positive|greater than/i);
  });

  test("generate_report сохраняет PDF и CSV в REPORT_OUTPUT_DIR", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-report-test-"));
    try {
      const { mcpClient } = await connectClient(testConfig({ reportOutputDir: dir }));
      const pdf = await mcpClient.callTool({
        name: "generate_report",
        arguments: { userId: 5, report: "support-activity", format: "pdf", from: "2026-12-01", to: "2026-12-21" },
      });
      assert.equal(pdf.isError, undefined);
      const pdfMeta = JSON.parse(textOf(pdf)) as { filename: string; path: string; bytes: number };
      assert.equal(pdfMeta.filename, "support-activity-user-5.pdf");
      assert.equal(pdfMeta.path, path.join(dir, "support-activity-user-5.pdf"));
      assert.equal((await readFile(pdfMeta.path)).toString(), "%PDF-1.5 test");

      const csv = await mcpClient.callTool({
        name: "generate_report",
        arguments: { userId: 5, report: "escalations", format: "csv" },
      });
      const csvMeta = JSON.parse(textOf(csv)) as { filename: string; path: string };
      assert.equal(csvMeta.filename, "escalations-user-5.csv");
      assert.match(await readFile(csvMeta.path, "utf8"), /id,status/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ошибка reports-service возвращается как MCP isError без секретов", async () => {
    failReportExport = true;
    try {
      const { mcpClient } = await connectClient(testConfig());
      const result = await mcpClient.callTool({
        name: "generate_report",
        arguments: { userId: 5, report: "support-activity", format: "pdf" },
      });
      assert.equal(result.isError, true);
      const text = textOf(result);
      assert.match(text, /Report rendering service is unavailable/);
      assert.doesNotMatch(text, new RegExp(validToken.slice(0, 20)));
    } finally {
      failReportExport = false;
    }
  });

  test("send_support_message отправляет сообщение с Bearer-токеном", async () => {
    requests.length = 0;
    const { mcpClient } = await connectClient(testConfig({ enableWriteTools: true }));
    const result = await mcpClient.callTool({
      name: "send_support_message",
      arguments: { sessionId: 777, message: "Где мой заказ?" },
    });
    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(textOf(result)) as { content: string; traceId: string };
    assert.equal(parsed.content, "echo:777:Где мой заказ?");
    const supportCall = requests.find((request) => request.url === "/support");
    assert.ok(supportCall);
    assert.equal(supportCall.headers.authorization, `Bearer ${validToken}`);
    assert.equal(JSON.parse(supportCall.body).sessionId, 777);
  });

  test("resource assistant://reports/catalog возвращает каталог отчётов", async () => {
    const { mcpClient } = await connectClient(testConfig());
    const resource = await mcpClient.readResource({ uri: "assistant://reports/catalog" });
    const text = (resource.contents[0] as { text: string }).text;
    assert.match(text, /support-activity/);
    assert.match(text, /escalations/);
  });
});

describe("MCP Streamable HTTP transport", () => {
  test("POST /mcp выполняет initialize и tools/list, GET /health отвечает UP", async () => {
    const config = testConfig();
    const client = new SystemClient({
      backendUrl: config.backendUrl,
      fastApiUrl: config.fastApiUrl,
      marketplaceUrl: config.marketplaceUrl,
      username: config.username,
      password: config.password,
      requestTimeoutMs: config.requestTimeoutMs,
    });
    const httpServer = createHttpServer(client, config);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const address = httpServer.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const healthBody = await health.json() as { status: string; writeToolsEnabled: boolean };
      assert.equal(healthBody.status, "UP");
      assert.equal(healthBody.writeToolsEnabled, false);

      const post = (body: unknown) => fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
      });

      const init = await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "http-test", version: "1.0.0" },
        },
      });
      assert.equal(init.status, 200);
      const initBody = await init.json() as { result: { serverInfo: { name: string } } };
      assert.equal(initBody.result.serverInfo.name, "ai-assistant-mcp");

      const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      assert.equal(list.status, 200);
      const listBody = await list.json() as { result: { tools: Array<{ name: string }> } };
      assert.deepEqual(
        listBody.result.tools.map((tool) => tool.name).sort(),
        ["classify_message", "generate_report", "get_orders", "get_support_activity"],
      );

      const call = await post({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_support_activity", arguments: { userId: 5 } },
      });
      const callBody = await call.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
      assert.equal(callBody.result.isError, undefined);
      assert.match(callBody.result.content[0].text, /"userId": 5/);

      const notFound = await fetch(`${base}/unknown`);
      assert.equal(notFound.status, 404);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
