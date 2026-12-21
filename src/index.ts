import 'reflect-metadata'; // обязательно первой строкой
import express from 'express';
import path from 'node:path';

import 'dotenv/config';
import { container } from './container';
import { TYPES } from './types';
import { SupportController } from './api/support/support.controller';
import { ReportsController } from './api/reports/reports.controller';
import { sequelize } from './database/dbconfig';
import { BdCongigClass as BdPrepareClass } from './database/dbprepare';
import { traceIdMiddleware, log } from './api/common/trace';
import { httpRequestsTotal, metricsRouter } from './api/common/metrics';


const app = express();


(async () => {

  BdPrepareClass.prepareModels();
  await sequelize.sync();
  await BdPrepareClass.prepareStartData()
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use(traceIdMiddleware);
  app.use(metricsRouter);
  app.use((req, res, next) => {
    res.on('finish', () => {
      const route = req.route?.path ?? req.path;
      httpRequestsTotal.inc({ route, method: req.method, status: res.statusCode });
    });
    next();
  });

  const helloController = container.get<SupportController>(TYPES.supportController);
  const reportsController = container.get<ReportsController>(TYPES.reportsController);

  app.use(helloController.router);
  app.use(reportsController.router);

  app.use((err: Error, req: express.Request, res: express.Response, next: express.NextFunction) => {
    log(req.traceId ?? 'unknown', 'unhandled error', { message: err.message, stack: err.stack }, 'error');
    res.status(500).json({ error: 'Internal server error.' });
  });

  if (!process.env.PORT) {
    throw new Error("Не указан BACKPORT в настройках. Проверьте env файл")
  }

  app.listen(process.env.PORT, () => {
    console.log(`Сервер запущен на http://localhost:${process.env.PORT}`);
  });
})();
