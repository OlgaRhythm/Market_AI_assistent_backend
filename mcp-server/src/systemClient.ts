import { randomUUID } from "node:crypto";

export class SystemApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "SystemApiError";
  }
}

export type ReportId = "support-activity" | "escalations";
export type ReportFormat = "pdf" | "csv";

export interface ExportedReport {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
}

export interface SupportMessageInput {
  sessionId: number;
  message: string;
  orderId?: number;
}

export interface SystemClientOptions {
  backendUrl: string;
  fastApiUrl: string;
  marketplaceUrl: string;
  ssoToken?: string;
  username: string;
  password: string;
  requestTimeoutMs: number;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

function logEvent(traceId: string, message: string, fields: Record<string, unknown> = {}): void {
  // Only metadata is logged: never tokens, passwords or user message bodies.
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "info",
    service: "mcp",
    trace_id: traceId,
    message,
    ...fields,
  }));
}

function decodeTokenExpiry(token: string): number | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const decoded = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as { exp?: unknown };
    return typeof decoded.exp === "number" ? decoded.exp * 1000 : null;
  } catch {
    return null;
  }
}

async function readErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const body = await response.text();
    if (!body) return undefined;
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (typeof parsed.error === "string") return parsed.error;
    if (typeof parsed.message === "string") return parsed.message;
    return undefined;
  } catch {
    return undefined;
  }
}

export class SystemClient {
  private cachedToken: CachedToken | null = null;

  constructor(private readonly options: SystemClientOptions) {}

  createTraceId(): string {
    return randomUUID();
  }

  async classifyMessage(text: string, traceId: string) {
    return this.requestJson<Record<string, unknown>>(
      `${this.options.fastApiUrl}/assistant/classify`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) },
      traceId,
      "classify_message",
    );
  }

  async getOrders(traceId: string) {
    const token = await this.getAccessToken(traceId);
    return this.requestJson<unknown[]>(
      `${this.options.backendUrl}/orders`,
      { headers: { Authorization: `Bearer ${token}` } },
      traceId,
      "get_orders",
    );
  }

  async getReportsCatalog(traceId: string) {
    return this.requestJson<{ reports: unknown[] }>(
      `${this.options.backendUrl}/reports`,
      {},
      traceId,
      "list_reports",
    );
  }

  async getReportData(
    report: ReportId,
    userId: number,
    from: string | undefined,
    to: string | undefined,
    traceId: string,
  ) {
    const query = this.reportQuery({ userId, from, to });
    return this.requestJson<Record<string, unknown>>(
      `${this.options.backendUrl}/reports/${report}?${query}`,
      {},
      traceId,
      "get_support_activity",
      { report, user_id: userId },
    );
  }

  async exportReport(
    report: ReportId,
    format: ReportFormat,
    userId: number,
    from: string | undefined,
    to: string | undefined,
    traceId: string,
  ): Promise<ExportedReport> {
    const query = this.reportQuery({ userId, from, to, format });
    const url = `${this.options.backendUrl}/reports/${report}/export?${query}`;
    const response = await this.fetchWithTimeout(
      url,
      { headers: { Accept: "application/pdf, text/csv, */*" } },
      traceId,
    );
    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw new SystemApiError(
        `Report export failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
        response.status,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const headerFilename = response.headers.get("X-Report-Filename")?.trim();
    const filename = headerFilename && /^[A-Za-z0-9._-]+$/.test(headerFilename)
      ? headerFilename
      : `${report}-user-${userId}.${format}`;
    const contentType = response.headers.get("Content-Type") ?? "application/octet-stream";
    logEvent(traceId, "report exported via MCP", { action: "report_export", report, format, user_id: userId, bytes: bytes.length });
    return { bytes, filename, contentType };
  }

  async sendSupportMessage(input: SupportMessageInput, traceId: string) {
    const token = await this.getAccessToken(traceId);
    const body: Record<string, unknown> = {
      sessionId: input.sessionId,
      message: input.message,
    };
    if (input.orderId !== undefined) body.orderId = input.orderId;
    return this.requestJson<Record<string, unknown>>(
      `${this.options.backendUrl}/support`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      },
      traceId,
      "send_support_message",
      { session_id: input.sessionId },
    );
  }

  private reportQuery(params: {
    userId: number;
    from?: string;
    to?: string;
    format?: ReportFormat;
  }): string {
    const query = new URLSearchParams({ userId: String(params.userId) });
    if (params.from) query.set("from", params.from);
    if (params.to) query.set("to", params.to);
    if (params.format) query.set("format", params.format);
    return query.toString();
  }

  private async getAccessToken(traceId: string): Promise<string> {
    if (this.options.ssoToken) return this.options.ssoToken;

    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAt - 30_000 > now) {
      return this.cachedToken.token;
    }

    const response = await this.fetchWithTimeout(
      `${this.options.marketplaceUrl}/api/auth/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: this.options.username, password: this.options.password }),
      },
      traceId,
    );
    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw new SystemApiError(
        `SSO login failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
        response.status,
      );
    }
    const payload = await response.json() as { token?: unknown };
    if (typeof payload.token !== "string" || payload.token.length === 0) {
      throw new SystemApiError("SSO login response did not contain a token.");
    }
    const expiresAt = decodeTokenExpiry(payload.token) ?? now + 5 * 60_000;
    this.cachedToken = { token: payload.token, expiresAt };
    logEvent(traceId, "sso token acquired", { action: "sso_login", user: this.options.username });
    return payload.token;
  }

  private async fetchWithTimeout(url: string, init: RequestInit, traceId: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs);
    try {
      return await fetch(url, {
        ...init,
        headers: { ...init.headers, "X-Trace-Id": traceId },
        signal: controller.signal,
      });
    } catch (error) {
      const reason = error instanceof Error && error.name === "AbortError"
        ? `Request timed out after ${this.options.requestTimeoutMs} ms.`
        : `Could not reach ${new URL(url).host}.`;
      throw new SystemApiError(reason);
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson<T>(
    url: string,
    init: RequestInit,
    traceId: string,
    action: string,
    fields: Record<string, unknown> = {},
  ): Promise<T> {
    logEvent(traceId, `${action} started`, { action, ...fields });
    const response = await this.fetchWithTimeout(url, init, traceId);
    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw new SystemApiError(
        `Request failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
        response.status,
      );
    }
    const data = await response.json() as T;
    logEvent(traceId, `${action} finished`, { action, status: response.status, ...fields });
    return data;
  }
}
