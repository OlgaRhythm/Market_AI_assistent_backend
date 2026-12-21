import { ReportSession } from './reports.types';

export interface IReportsRepository {
  getSessionsForUser(userId: number, from: Date, to: Date): Promise<ReportSession[]>;
}
