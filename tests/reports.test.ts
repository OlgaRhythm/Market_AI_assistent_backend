import assert from 'node:assert/strict';
import axios from 'axios';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import 'reflect-metadata';
import { ReportsController } from '../src/api/reports/reports.controller';
import { ReportsService } from '../src/api/reports/reports.service';
import { traceIdMiddleware } from '../src/api/common/trace';
import {
  ReportNotFoundError,
  ReportServiceUnavailableError,
  ReportSession,
  ReportValidationError,
} from '../src/api/reports/reports.types';

const NOW = new Date('2026-12-21T10:00:00.000Z');

function fakeRepository(sessions: ReportSession[]) {
  const calls: Array<{ userId: number; from: Date; to: Date }> = [];
  return {
    calls,
    repo: {
      getSessionsForUser: async (userId: number, from: Date, to: Date) => {
        calls.push({ userId, from, to });
        return sessions;
      },
    },
  };
}

function session(overrides: Partial<ReportSession> & { sessionId: number }): ReportSession {
  return {
    createdAt: new Date('2026-12-20T09:00:00.000Z'),
    closedAt: new Date('2026-12-20T09:05:00.000Z'),
    status: 2,
    messages: [],
    ...overrides,
  };
}

test('ReportsService отдаёт два отчёта и валидирует период', () => {
  const { repo } = fakeRepository([]);
  const service = new ReportsService(repo);

  assert.deepEqual(service.listReports().map((item) => item.id), ['support-activity', 'escalations']);

  const period = service.parsePeriod(undefined, undefined, NOW);
  assert.equal(period.to, '2026-12-21');
  assert.equal(period.from, '2026-11-22');

  assert.throws(() => service.parsePeriod('2026-12-21', '2026-12-01', NOW), ReportValidationError);
  assert.throws(() => service.parsePeriod('2026-02-31', '2026-03-01', NOW), ReportValidationError);
  assert.throws(() => service.parsePeriod('21.12.2026', '2026-12-21', NOW), ReportValidationError);
});

test('ReportsService строит отчёт по обращениям только по переданному userId и считает сводку', async () => {
  const sessions: ReportSession[] = [
    session({
      sessionId: 101,
      status: 2,
      messages: [
        { text: 'Where is my order?', createdAt: new Date('2026-12-20T09:00:00Z'), senderType: 1 },
        { text: 'Please check the order number.', createdAt: new Date('2026-12-20T09:01:00Z'), senderType: 1 },
      ],
    }),
    session({ sessionId: 102, status: 3, closedAt: null, messages: [{ text: 'I want a human', createdAt: new Date('2026-12-20T10:00:00Z'), senderType: 1 }] }),
    session({ sessionId: 103, status: 1, closedAt: null, messages: [] }),
  ];
  const { repo, calls } = fakeRepository(sessions);
  const service = new ReportsService(repo);

  const report = await service.getReportData('support-activity', 5, '2026-12-01', '2026-12-21', NOW) as any;

  assert.equal(calls.length, 1);
  assert.equal(calls[0].userId, 5);
  assert.equal(calls[0].from.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(calls[0].to.toISOString(), '2026-12-21T23:59:59.999Z');

  assert.equal(report.meta.report, 'support-activity');
  assert.equal(report.meta.userId, 5);
  assert.deepEqual(report.summary, {
    totalSessions: 3,
    totalMessages: 3,
    closedSessions: 1,
    operatorSessions: 1,
    openSessions: 1,
    avgMessages: '1.0',
  });
  assert.equal(report.rows.length, 3);
  assert.equal(report.rows[0].statusLabel, 'Закрыта');
  assert.equal(report.rows[0].lastMessage, 'Please check the order number.');
  assert.equal(report.rows[2].lastMessage, '—');
});

test('ReportsService строит отчёт по эскалациям: только OPERATOR и OPEN, с долей эскалаций', async () => {
  const sessions: ReportSession[] = [
    session({ sessionId: 201, status: 2 }),
    session({ sessionId: 202, status: 3, closedAt: null, createdAt: new Date('2026-12-19T10:00:00Z') }),
    session({ sessionId: 203, status: 1, closedAt: null, createdAt: new Date('2026-12-20T10:00:00Z') }),
  ];
  const { repo } = fakeRepository(sessions);
  const service = new ReportsService(repo);

  const report = await service.getReportData('escalations', 7, '2026-12-01', '2026-12-21', NOW) as any;

  assert.equal(report.meta.report, 'escalations');
  assert.equal(report.summary.totalSessions, 3);
  assert.equal(report.summary.closedSessions, 1);
  assert.equal(report.summary.operatorSessions, 1);
  assert.equal(report.summary.openSessions, 1);
  assert.equal(report.summary.unresolvedSessions, 2);
  assert.equal(report.summary.escalationShare, '33.3%');
  assert.deepEqual(report.rows.map((row: any) => row.sessionId), ['202', '203']);
  assert.equal(report.rows[0].statusLabel, 'У оператора');
  assert.equal(report.rows[0].ageLabel, '2 д 0 ч');
  assert.equal(report.rows[1].ageLabel, '1 д 0 ч');
});

test('ReportsService отклоняет неизвестный отчёт и формат экспорта', async () => {
  const { repo } = fakeRepository([]);
  const service = new ReportsService(repo);

  await assert.rejects(
    () => service.getReportData('orders', 5, undefined, undefined, NOW),
    ReportNotFoundError,
  );
  await assert.rejects(
    () => service.renderReport('support-activity', 'xlsx', 5, undefined, undefined, 'trace-1'),
    ReportValidationError,
  );
});

test('ReportsService вызывает JasperReports-сервис и возвращает PDF/CSV', async () => {
  const originalPost = axios.post;
  const calls: Array<{ url: string; payload: any; config: any }> = [];
  try {
    axios.post = (async (url: string, payload: any, config: any) => {
      calls.push({ url, payload, config });
      return { data: Buffer.from('%PDF-1.4 test') };
    }) as typeof axios.post;

    const { repo } = fakeRepository([session({ sessionId: 301, status: 1, closedAt: null })]);
    const service = new ReportsService(repo);
    const rendered = await service.renderReport('escalations', 'pdf', 5, '2026-12-01', '2026-12-21', 'trace-export');

    assert.equal(rendered.contentType, 'application/pdf');
    assert.equal(rendered.filename, 'escalations-user-5-2026-12-01_2026-12-21.pdf');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://localhost:8086/render');
    assert.equal(calls[0].payload.template, 'escalations');
    assert.equal(calls[0].payload.format, 'pdf');
    assert.equal(calls[0].payload.parameters.unresolvedSessions, '1');
    assert.equal(calls[0].payload.rows[0].sessionId, '301');
    assert.equal(calls[0].config.responseType, 'arraybuffer');
  } finally {
    axios.post = originalPost;
  }
});

test('ReportsService превращает недоступность reports-service в ReportServiceUnavailableError', async () => {
  const originalPost = axios.post;
  try {
    axios.post = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as typeof axios.post;

    const { repo } = fakeRepository([]);
    const service = new ReportsService(repo);

    await assert.rejects(
      () => service.renderReport('support-activity', 'pdf', 5, undefined, undefined, 'trace-1'),
      ReportServiceUnavailableError,
    );
  } finally {
    axios.post = originalPost;
  }
});

async function withServer(
  run: (base: string) => Promise<void>,
  sessions: ReportSession[] = [],
) {
  const { repo } = fakeRepository(sessions);
  const service = new ReportsService(repo);
  const app = express();
  app.use(traceIdMiddleware);
  app.use(new ReportsController(service).router);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message });
  });

  const server = await new Promise<import('node:http').Server>((resolve, reject) => {
    const created = app.listen(0, '127.0.0.1', () => resolve(created));
    created.on('error', reject);
  });

  try {
    const port = (server.address() as AddressInfo).port;
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('HTTP /reports доступен без авторизации и отдаёт список отчётов', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/reports`);
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.deepEqual(body.reports.map((item: any) => item.id), ['support-activity', 'escalations']);
  });
});

test('HTTP /reports/:id требует корректный userId и не требует SSO-токен', async () => {
  await withServer(async (base) => {
    const missing = await fetch(`${base}/reports/support-activity`);
    assert.equal(missing.status, 400);

    const invalid = await fetch(`${base}/reports/support-activity?userId=abc`);
    assert.equal(invalid.status, 400);

    const zero = await fetch(`${base}/reports/support-activity?userId=0`);
    assert.equal(zero.status, 400);

    const unknown = await fetch(`${base}/reports/orders?userId=5`);
    assert.equal(unknown.status, 404);

    const response = await fetch(`${base}/reports/support-activity?userId=5&from=2026-12-01&to=2026-12-21`);
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.meta.userId, 5);
    assert.equal(body.meta.report, 'support-activity');
    assert.ok(Array.isArray(body.rows));
  }, [session({ sessionId: 401, status: 2 })]);
});

test('HTTP /reports/:id/export отдаёт PDF/CSV с Content-Disposition и проверяет параметры', async () => {
  const originalPost = axios.post;
  try {
    axios.post = (async () => ({ data: Buffer.from('csv-data') })) as typeof axios.post;

    await withServer(async (base) => {
      const badFormat = await fetch(`${base}/reports/escalations/export?userId=5&format=xlsx`);
      assert.equal(badFormat.status, 400);

      const missingUser = await fetch(`${base}/reports/escalations/export?format=csv`);
      assert.equal(missingUser.status, 400);

      const response = await fetch(`${base}/reports/escalations/export?userId=5&format=csv`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /text\/csv/);
      assert.match(response.headers.get('content-disposition') ?? '', /attachment; filename="escalations-user-5-/);
      assert.equal(await response.text(), 'csv-data');
    }, [session({ sessionId: 501, status: 3, closedAt: null })]);
  } finally {
    axios.post = originalPost;
  }
});

test('HTTP /reports/:id/export возвращает 502, если reports-service недоступен', async () => {
  const originalPost = axios.post;
  try {
    axios.post = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as typeof axios.post;

    await withServer(async (base) => {
      const response = await fetch(`${base}/reports/support-activity/export?userId=5&format=pdf`);
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: 'Report rendering service is unavailable.' });
    });
  } finally {
    axios.post = originalPost;
  }
});
