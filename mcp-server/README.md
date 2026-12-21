# AI Assistant MCP Server

MCP-сервер (Model Context Protocol) для системы AI Support Assistant. Является
тонким адаптером к существующим HTTP API системы: не обращается к БД напрямую
и не дублирует бизнес-логику.

- SDK: `@modelcontextprotocol/sdk` 1.32.3, TypeScript, Node.js 22, валидация аргументов через `zod`.
- Транспорты: **stdio** (Claude Desktop / Cursor / MCP Inspector) и **Streamable HTTP** (Docker Compose, `POST /mcp`, health `GET /health`).

## Инструменты

| Tool | Доступ | Что делает | API системы |
|---|---|---|---|
| `classify_message` | read-only | Классифицирует текст обращения (`category`, `intent`, `confidence`, `model`) | ML `POST /assistant/classify` |
| `get_orders` | read-only | Заказы текущего SSO-пользователя | backend `GET /orders` (Bearer JWT) |
| `get_support_activity` | read-only | JSON-данные отчёта по `userId`: `support-activity` (обращения) или `escalations` (эскалации и незакрытые обращения) | backend `GET /reports/:reportId` (без авторизации, строго по `userId`) |
| `generate_report` | read-only | Рендерит отчёт через JasperReports и сохраняет PDF/CSV в `REPORT_OUTPUT_DIR` | backend `GET /reports/:reportId/export` |
| `send_support_message` | **write**, только при `MCP_ENABLE_WRITE_TOOLS=true` | Отправляет сообщение в чат поддержки от имени SSO-пользователя | backend `POST /support` (Bearer JWT) |

Ресурс: `assistant://reports/catalog` — каталог отчётов из `GET /reports`.

Каждый вызов генерирует `X-Trace-Id` и передаёт его дальше в backend/ML —
запрос из MCP виден в Loki/Grafana по `trace_id`. В логи попадают только
метаданные (действие, `trace_id`, id, статус), без JWT, паролей и текстов сообщений.

## Переменные окружения

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `BACKEND_URL` | `http://localhost:5005` | Backend API |
| `FASTAPI_HOST` | `http://localhost:8000` | ML API |
| `MARKETPLACE_URL` | `http://localhost:8081` | marketplace-mock (SSO `/api/auth/login`) |
| `MCP_USERNAME` / `MCP_PASSWORD` | `alice` / `alice123` | Демо-аккаунт для `get_orders` и write-tool |
| `MCP_SSO_TOKEN` | — | Готовый JWT вместо логина по паролю |
| `MCP_ENABLE_WRITE_TOOLS` | `false` | Включает `send_support_message` |
| `REPORT_OUTPUT_DIR` | `./report-output` | Куда сохранять файлы отчётов |
| `MCP_TRANSPORT` | `stdio` | `stdio` или `http` |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `8090` | Адрес HTTP-транспорта |
| `MCP_REQUEST_TIMEOUT_MS` | `30000` | Таймаут HTTP-запросов к API |

## Запуск

```bash
npm install
npm run build
npm test

# stdio (для Claude Desktop / Cursor / MCP Inspector)
node dist/index.js

# Streamable HTTP
MCP_TRANSPORT=http node dist/index.js
```

### Claude Desktop / Cursor

```json
{
  "mcpServers": {
    "ai-assistant": {
      "command": "node",
      "args": ["/absolute/path/to/Market_AI_assistent_backend/mcp-server/dist/index.js"],
      "env": {
        "BACKEND_URL": "http://localhost:5005",
        "FASTAPI_HOST": "http://localhost:8000",
        "MARKETPLACE_URL": "http://localhost:8081",
        "MCP_USERNAME": "alice",
        "MCP_PASSWORD": "alice123",
        "MCP_ENABLE_WRITE_TOOLS": "false"
      }
    }
  }
}
```

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector node Market_AI_assistent_backend/mcp-server/dist/index.js
```

### Streamable HTTP (Docker Compose)

Сервис `mcp` публикуется только на `127.0.0.1:8090`:

```bash
docker compose up -d --build mcp
curl -s http://127.0.0.1:8090/health

curl -s -X POST http://127.0.0.1:8090/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'

curl -s -X POST http://127.0.0.1:8090/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_support_activity","arguments":{"userId":5,"report":"escalations"}}}'
```

Транспорт работает в stateless-режиме: на каждый POST `/mcp` создаётся отдельный экземпляр сервера и `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, JSON-ответы).

## Безопасность

- MCP-сервер — обычный API-клиент с JWT сервисного пользователя (принцип наименьших привилегий); backend сам проверяет токен и права.
- Write-инструмент `send_support_message` выключен по умолчанию и не регистрируется без явного флага `MCP_ENABLE_WRITE_TOOLS=true`.
- Аргументы валидируются `zod`: положительные целые `userId`/`sessionId`/`orderId`, формат дат `YYYY-MM-DD`, длины строк.
- Инструменты отчётов вызывают эндпоинты `/reports/*` без SSO-токена — доступ строго по переданному `userId`, что рассчитано на закрытую локальную сеть.
- Ошибки возвращаются как MCP-результат `isError: true` с коротким текстом и `trace_id`, без стектрейсов и секретов.
- HTTP-порт в compose опубликован только на loopback; в продакшене сервер должен стоять за аутентифицированным шлюзом.
