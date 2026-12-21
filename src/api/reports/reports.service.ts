import axios from 'axios';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../types';
import { log } from '../common/trace';
import { IReportsRepository } from './reports.repository.interface';
import {
  EscalationRow,
  EscalationsReport,
  ReportData,
  ReportDescriptor,
  ReportFormat,
  ReportId,
  ReportMeta,
  ReportNotFoundError,
  ReportPeriod,
  ReportServiceUnavailableError,
  ReportSession,
  ReportValidationError,
  RenderedReport,
  RenderReportRequest,
  SupportActivityReport,
  SupportActivityRow,
} from './reports.types';

const REPORT_DEFINITIONS: ReportDescriptor[] = [
  {
    id: 'support-activity',
    title: 'Обращения в поддержку',
    description: 'Сводка и список сессий пользователя за период',
    formats: ['pdf', 'csv'],
  },
  {
    id: 'escalations',
    title: 'Эскалации и незакрытые обращения',
    description: 'Сессии, переданные оператору или оставшиеся открытыми',
    formats: ['pdf', 'csv'],
  },
];

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const STATUS_OPEN = 1;
const STATUS_CLOSED = 2;
const STATUS_OPERATOR = 3;
const LAST_MESSAGE_LIMIT = 120;

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function endOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23, 59, 59, 999));
}

function parseDateOnly(value: string, fieldName: string): Date {
  if (!DATE_ONLY_RE.test(value)) {
    throw new ReportValidationError(`${fieldName} must be a date in YYYY-MM-DD format.`);
  }
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    throw new ReportValidationError(`${fieldName} is not a valid calendar date.`);
  }
  return parsed;
}

function formatDateTime(date: Date | null): string {
  if (!date) {
    return '—';
  }
  return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

function statusLabel(status: number): string {
  switch (status) {
    case STATUS_OPEN:
      return 'Открыта';
    case STATUS_CLOSED:
      return 'Закрыта';
    case STATUS_OPERATOR:
      return 'У оператора';
    default:
      return `Статус ${status}`;
  }
}

function normalizeMessageText(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return '—';
  }
  if (normalized.length <= LAST_MESSAGE_LIMIT) {
    return normalized;
  }
  return `${normalized.slice(0, LAST_MESSAGE_LIMIT - 3)}...`;
}

function lastMessage(session: ReportSession): string {
  if (session.messages.length === 0) {
    return '—';
  }
  const sorted = [...session.messages].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return normalizeMessageText(sorted[sorted.length - 1].text);
}

function formatAge(createdAt: Date, now: Date): string {
  const totalMinutes = Math.max(0, Math.floor((now.getTime() - createdAt.getTime()) / 60000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return `${days} д ${hours} ч`;
  }
  if (hours > 0) {
    return `${hours} ч ${minutes} мин`;
  }
  return `${minutes} мин`;
}

function asOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new ReportValidationError(`${fieldName} must be a single string value.`);
  }
  return value;
}

@injectable()
export class ReportsService {
  constructor(
    @inject(TYPES.reportsRepository) private reportsRepository: IReportsRepository,
  ) {}

  listReports(): ReportDescriptor[] {
    return REPORT_DEFINITIONS.map((definition) => ({
      ...definition,
      formats: [...definition.formats],
    }));
  }

  parsePeriod(fromRaw?: unknown, toRaw?: unknown, now = new Date()): ReportPeriod {
    const fromValue = asOptionalString(fromRaw, 'from');
    const toValue = asOptionalString(toRaw, 'to');

    const today = startOfUtcDay(now);
    const fromDate = fromValue
      ? parseDateOnly(fromValue, 'from')
      : new Date(today.getTime() - 29 * DAY_MS);
    const toDate = toValue
      ? parseDateOnly(toValue, 'to')
      : today;

    if (fromDate.getTime() > toDate.getTime()) {
      throw new ReportValidationError('from must be earlier than or equal to to.');
    }

    return {
      from: isoDate(fromDate),
      to: isoDate(toDate),
      fromDate: startOfUtcDay(fromDate),
      toDate: endOfUtcDay(toDate),
    };
  }

  async getReportData(
    reportId: string,
    userId: number,
    fromRaw?: unknown,
    toRaw?: unknown,
    now = new Date(),
  ): Promise<ReportData> {
    const definition = this.getDefinition(reportId);
    const period = this.parsePeriod(fromRaw, toRaw, now);
    const sessions = await this.reportsRepository.getSessionsForUser(
      userId,
      period.fromDate,
      period.toDate,
    );

    const meta: ReportMeta = {
      report: definition.id,
      title: definition.title,
      userId,
      from: period.from,
      to: period.to,
      generatedAt: formatDateTime(now),
    };

    if (definition.id === 'support-activity') {
      return this.buildSupportActivity(meta, sessions);
    }
    return this.buildEscalations(meta, sessions, now);
  }

  async renderReport(
    reportId: string,
    format: string,
    userId: number,
    fromRaw: unknown,
    toRaw: unknown,
    traceId: string,
  ): Promise<RenderedReport> {
    if (format !== 'pdf' && format !== 'csv') {
      throw new ReportValidationError('format must be either pdf or csv.');
    }

    const data = await this.getReportData(reportId, userId, fromRaw, toRaw);
    const payload = this.toRenderRequest(data, format);
    const baseUrl = (process.env.REPORTS_SERVICE_URL ?? 'http://localhost:8086').replace(/\/+$/, '');

    try {
      const response = await axios.post(`${baseUrl}/render`, payload, {
        responseType: 'arraybuffer',
        timeout: 15000,
        headers: {
          'Content-Type': 'application/json',
          'X-Trace-Id': traceId,
        },
      });

      const filename = `${reportId}-user-${userId}-${data.meta.from}_${data.meta.to}.${format}`;
      const contentType = format === 'pdf'
        ? 'application/pdf'
        : 'text/csv; charset=utf-8';

      return {
        body: Buffer.from(response.data as ArrayBuffer),
        contentType,
        filename,
      };
    } catch (error) {
      log(traceId, 'report rendering failed', {
        action: 'report_export',
        report: reportId,
        format,
        user_id: userId,
        error: error instanceof Error ? error.message : String(error),
      }, 'error');
      throw new ReportServiceUnavailableError('Report rendering service is unavailable.');
    }
  }

  private getDefinition(reportId: string): ReportDescriptor {
    const definition = REPORT_DEFINITIONS.find((item) => item.id === reportId);
    if (!definition) {
      throw new ReportNotFoundError(`Unknown report: ${reportId}`);
    }
    return definition;
  }

  private buildSupportActivity(meta: ReportMeta, sessions: ReportSession[]): SupportActivityReport {
    const totalSessions = sessions.length;
    const totalMessages = sessions.reduce((sum, session) => sum + session.messages.length, 0);
    const closedSessions = sessions.filter((session) => session.status === STATUS_CLOSED).length;
    const operatorSessions = sessions.filter((session) => session.status === STATUS_OPERATOR).length;
    const openSessions = sessions.filter((session) => session.status === STATUS_OPEN).length;

    const rows: SupportActivityRow[] = sessions.map((session) => ({
      sessionId: String(session.sessionId),
      createdAt: formatDateTime(session.createdAt),
      closedAt: formatDateTime(session.closedAt),
      statusLabel: statusLabel(session.status),
      messagesCount: String(session.messages.length),
      lastMessage: lastMessage(session),
    }));

    return {
      meta,
      summary: {
        totalSessions,
        totalMessages,
        closedSessions,
        operatorSessions,
        openSessions,
        avgMessages: totalSessions > 0 ? (totalMessages / totalSessions).toFixed(1) : '0.0',
      },
      rows,
    };
  }

  private buildEscalations(meta: ReportMeta, sessions: ReportSession[], now: Date): EscalationsReport {
    const totalSessions = sessions.length;
    const closedSessions = sessions.filter((session) => session.status === STATUS_CLOSED).length;
    const operatorSessions = sessions.filter((session) => session.status === STATUS_OPERATOR).length;
    const openSessions = sessions.filter((session) => session.status === STATUS_OPEN).length;
    const unresolvedSessions = operatorSessions + openSessions;

    const unresolved = sessions
      .filter((session) => session.status === STATUS_OPERATOR || session.status === STATUS_OPEN)
      .sort((a, b) => {
        const statusWeight = (status: number) => (status === STATUS_OPERATOR ? 0 : 1);
        return statusWeight(a.status) - statusWeight(b.status)
          || a.createdAt.getTime() - b.createdAt.getTime();
      });

    const rows: EscalationRow[] = unresolved.map((session) => ({
      sessionId: String(session.sessionId),
      createdAt: formatDateTime(session.createdAt),
      statusLabel: statusLabel(session.status),
      ageLabel: formatAge(session.createdAt, now),
      messagesCount: String(session.messages.length),
      lastMessage: lastMessage(session),
    }));

    return {
      meta,
      summary: {
        totalSessions,
        closedSessions,
        openSessions,
        operatorSessions,
        unresolvedSessions,
        escalationShare: totalSessions > 0
          ? `${((operatorSessions / totalSessions) * 100).toFixed(1)}%`
          : '0.0%',
      },
      rows,
    };
  }

  private toRenderRequest(data: ReportData, format: ReportFormat): RenderReportRequest {
    if (data.meta.report === 'support-activity') {
      const report = data as SupportActivityReport;
      return {
        template: report.meta.report,
        format,
        parameters: {
          from: report.meta.from,
          to: report.meta.to,
          generatedAt: report.meta.generatedAt,
          totalSessions: String(report.summary.totalSessions),
          totalMessages: String(report.summary.totalMessages),
          closedSessions: String(report.summary.closedSessions),
          operatorSessions: String(report.summary.operatorSessions),
          openSessions: String(report.summary.openSessions),
          avgMessages: report.summary.avgMessages,
        },
        rows: report.rows.map((row) => ({ ...row })),
      };
    }

    const report = data as EscalationsReport;
    return {
      template: report.meta.report,
      format,
      parameters: {
        from: report.meta.from,
        to: report.meta.to,
        generatedAt: report.meta.generatedAt,
        totalSessions: String(report.summary.totalSessions),
        closedSessions: String(report.summary.closedSessions),
        openSessions: String(report.summary.openSessions),
        operatorSessions: String(report.summary.operatorSessions),
        unresolvedSessions: String(report.summary.unresolvedSessions),
        escalationShare: report.summary.escalationShare,
      },
      rows: report.rows.map((row) => ({ ...row })),
    };
  }
}
