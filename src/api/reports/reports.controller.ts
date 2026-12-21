import { NextFunction, Request, Response } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../types';
import { BaseController } from '../common/base.controller';
import { reportsGeneratedTotal } from '../common/metrics';
import { log } from '../common/trace';
import { ReportsService } from './reports.service';
import {
  ReportNotFoundError,
  ReportServiceUnavailableError,
  ReportValidationError,
} from './reports.types';

function parseUserId(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new ReportValidationError('userId query parameter must be a positive integer.');
  }
  const userId = Number(value);
  if (!Number.isSafeInteger(userId) || userId < 1) {
    throw new ReportValidationError('userId query parameter must be a positive integer.');
  }
  return userId;
}

function parseFormat(value: unknown): 'pdf' | 'csv' {
  if (value !== 'pdf' && value !== 'csv') {
    throw new ReportValidationError('format query parameter must be either pdf or csv.');
  }
  return value;
}

function parseReportId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ReportNotFoundError('Unknown report.');
  }
  return value;
}

@injectable()
export class ReportsController extends BaseController {
  constructor(
    @inject(TYPES.reportsService) private reportsService: ReportsService,
  ) {
    super();
    this.bindRoute([
      {
        path: '/reports',
        method: 'get',
        func: this.listReports,
      },
      {
        path: '/reports/:reportId/export',
        method: 'get',
        func: this.exportReport,
      },
      {
        path: '/reports/:reportId',
        method: 'get',
        func: this.getReport,
      },
    ]);
  }

  async listReports(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({ reports: this.reportsService.listReports() });
    } catch (error) {
      next(error);
    }
  }

  async getReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = parseUserId(req.query.userId);
      const reportId = parseReportId(req.params.reportId);
      const data = await this.reportsService.getReportData(
        reportId,
        userId,
        req.query.from,
        req.query.to,
      );
      log(req.traceId, 'report data generated', {
        action: 'report_data',
        report: reportId,
        user_id: userId,
        from: data.meta.from,
        to: data.meta.to,
      });
      res.json(data);
    } catch (error) {
      this.handleError(error, res, next);
    }
  }

  async exportReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = parseUserId(req.query.userId);
      const reportId = parseReportId(req.params.reportId);
      const format = parseFormat(req.query.format);
      const rendered = await this.reportsService.renderReport(
        reportId,
        format,
        userId,
        req.query.from,
        req.query.to,
        req.traceId,
      );

      reportsGeneratedTotal.inc({ report: reportId, format });
      log(req.traceId, 'report exported', {
        action: 'report_export',
        report: reportId,
        format,
        user_id: userId,
        from: req.query.from,
        to: req.query.to,
        bytes: rendered.body.length,
      });

      res.setHeader('Content-Type', rendered.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${rendered.filename}"`);
      res.setHeader('X-Report-Filename', rendered.filename);
      res.send(rendered.body);
    } catch (error) {
      this.handleError(error, res, next);
    }
  }

  private handleError(error: unknown, res: Response, next: NextFunction): void {
    if (error instanceof ReportValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    if (error instanceof ReportNotFoundError) {
      res.status(404).json({ error: error.message });
      return;
    }
    if (error instanceof ReportServiceUnavailableError) {
      res.status(502).json({ error: error.message });
      return;
    }
    next(error);
  }
}
