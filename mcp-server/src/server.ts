import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpConfig } from "./config.js";
import {
  classifyMessageInput,
  generateReportInput,
  getOrdersInput,
  getSupportActivityInput,
  sendSupportMessageInput,
} from "./schemas.js";
import { SystemApiError, type SystemClient } from "./systemClient.js";

export const SERVER_NAME = "ai-assistant-mcp";
export const SERVER_VERSION = "1.0.0";

function jsonResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(error: unknown, traceId: string): CallToolResult {
  const message = error instanceof SystemApiError
    ? error.message
    : "Internal MCP server error.";
  return {
    isError: true,
    content: [{ type: "text", text: `Ошибка: ${message} (trace_id: ${traceId})` }],
  };
}

export interface ServerOptions {
  client: SystemClient;
  config: McpConfig;
}

export function createServer({ client, config }: ServerOptions): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "classify_message",
    {
      title: "Классифицировать обращение",
      description:
        "Классифицирует текст обращения пользователя через ML-сервис: возвращает category, intent, confidence, model. Read-only.",
      inputSchema: classifyMessageInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ text }) => {
      const traceId = client.createTraceId();
      try {
        const result = await client.classifyMessage(text, traceId);
        return jsonResult({ ...result, traceId });
      } catch (error) {
        return errorResult(error, traceId);
      }
    },
  );

  server.registerTool(
    "get_orders",
    {
      title: "Получить заказы пользователя",
      description:
        "Возвращает заказы текущего пользователя ассистента (от имени сервисного SSO-аккаунта). Read-only.",
      inputSchema: getOrdersInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const traceId = client.createTraceId();
      try {
        const orders = await client.getOrders(traceId);
        return jsonResult({ orders, traceId });
      } catch (error) {
        return errorResult(error, traceId);
      }
    },
  );

  server.registerTool(
    "get_support_activity",
    {
      title: "Данные отчёта по обращениям",
      description:
        "Возвращает JSON-данные отчёта по userId без SSO-авторизации (эндпоинт /reports/:id). " +
        "report=support-activity — сводка и список обращений; report=escalations — эскалации оператору и незакрытые обращения. Read-only.",
      inputSchema: getSupportActivityInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ userId, report, from, to }) => {
      const traceId = client.createTraceId();
      try {
        const data = await client.getReportData(report ?? "support-activity", userId, from, to, traceId);
        return jsonResult({ ...data, traceId });
      } catch (error) {
        return errorResult(error, traceId);
      }
    },
  );

  server.registerTool(
    "generate_report",
    {
      title: "Сформировать файл отчёта (PDF/CSV)",
      description:
        "Рендерит отчёт через JasperReports (reports-service) и сохраняет файл в каталог REPORT_OUTPUT_DIR. " +
        "Возвращает имя файла, путь, размер и traceId. Read-only для данных системы (создаёт только локальный файл).",
      inputSchema: generateReportInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ userId, report, format, from, to }) => {
      const traceId = client.createTraceId();
      try {
        const exported = await client.exportReport(report, format, userId, from, to, traceId);
        await mkdir(config.reportOutputDir, { recursive: true });
        const safeName = path.basename(exported.filename);
        const filePath = path.join(config.reportOutputDir, safeName);
        await writeFile(filePath, exported.bytes);
        return jsonResult({
          report,
          format,
          userId,
          from: from ?? null,
          to: to ?? null,
          filename: safeName,
          path: filePath,
          bytes: exported.bytes.length,
          contentType: exported.contentType,
          traceId,
        });
      } catch (error) {
        return errorResult(error, traceId);
      }
    },
  );

  if (config.enableWriteTools) {
    server.registerTool(
      "send_support_message",
      {
        title: "Отправить сообщение в поддержку",
        description:
          "Отправляет сообщение в чат поддержки от имени сервисного SSO-пользователя и возвращает ответ ассистента. " +
          "WRITE-инструмент: включён явным флагом MCP_ENABLE_WRITE_TOOLS=true.",
        inputSchema: sendSupportMessageInput,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      async ({ sessionId, message, orderId }) => {
        const traceId = client.createTraceId();
        try {
          const answer = await client.sendSupportMessage({ sessionId, message, orderId }, traceId);
          return jsonResult({ ...answer, traceId });
        } catch (error) {
          return errorResult(error, traceId);
        }
      },
    );
  }

  server.registerResource(
    "reports-catalog",
    "assistant://reports/catalog",
    {
      title: "Каталог отчётов ассистента",
      description: "Список доступных отчётов и форматов выгрузки (из backend GET /reports).",
      mimeType: "application/json",
    },
    async (uri) => {
      const traceId = client.createTraceId();
      try {
        const catalog = await client.getReportsCatalog(traceId);
        return {
          contents: [{
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ ...catalog, traceId }, null, 2),
          }],
        };
      } catch (error) {
        const message = error instanceof SystemApiError ? error.message : "Internal MCP server error.";
        return {
          contents: [{
            uri: uri.href,
            mimeType: "text/plain",
            text: `Ошибка: ${message} (trace_id: ${traceId})`,
          }],
        };
      }
    },
  );

  return server;
}
