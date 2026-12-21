export type ReportId = 'support-activity' | 'escalations';
export type ReportFormat = 'pdf' | 'csv';

export interface ReportDescriptor {
  id: ReportId;
  title: string;
  description: string;
  formats: ReportFormat[];
}

export interface ReportPeriod {
  from: string;
  to: string;
  fromDate: Date;
  toDate: Date;
}

export interface ReportMessage {
  text: string;
  createdAt: Date;
  senderType: number;
}

export interface ReportSession {
  sessionId: number;
  createdAt: Date;
  closedAt: Date | null;
  status: number;
  messages: ReportMessage[];
}

export interface ReportMeta {
  report: ReportId;
  title: string;
  userId: number;
  from: string;
  to: string;
  generatedAt: string;
}

export interface SupportActivitySummary {
  totalSessions: number;
  totalMessages: number;
  closedSessions: number;
  operatorSessions: number;
  openSessions: number;
  avgMessages: string;
}

export interface SupportActivityRow {
  sessionId: string;
  createdAt: string;
  closedAt: string;
  statusLabel: string;
  messagesCount: string;
  lastMessage: string;
}

export interface SupportActivityReport {
  meta: ReportMeta;
  summary: SupportActivitySummary;
  rows: SupportActivityRow[];
}

export interface EscalationsSummary {
  totalSessions: number;
  closedSessions: number;
  openSessions: number;
  operatorSessions: number;
  unresolvedSessions: number;
  escalationShare: string;
}

export interface EscalationRow {
  sessionId: string;
  createdAt: string;
  statusLabel: string;
  ageLabel: string;
  messagesCount: string;
  lastMessage: string;
}

export interface EscalationsReport {
  meta: ReportMeta;
  summary: EscalationsSummary;
  rows: EscalationRow[];
}

export type ReportData = SupportActivityReport | EscalationsReport;

export interface RenderReportRequest {
  template: ReportId;
  format: ReportFormat;
  parameters: Record<string, string>;
  rows: Array<Record<string, string>>;
}

export interface RenderedReport {
  body: Buffer;
  contentType: string;
  filename: string;
}

export class ReportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportValidationError';
  }
}

export class ReportNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportNotFoundError';
  }
}

export class ReportServiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportServiceUnavailableError';
  }
}
