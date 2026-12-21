import { injectable } from 'inversify';
import { Op } from 'sequelize';
import { Message } from '../../database/models/message';
import { Session } from '../../database/models/session';
import { IReportsRepository } from './reports.repository.interface';
import { ReportSession } from './reports.types';

@injectable()
export class ReportsRepository implements IReportsRepository {
  async getSessionsForUser(userId: number, from: Date, to: Date): Promise<ReportSession[]> {
    const sessions = await Session.findAll({
      where: {
        userId,
        createDate: { [Op.between]: [from, to] },
      },
      include: [
        {
          model: Message,
          as: 'messages',
        },
      ],
      order: [['createDate', 'DESC']],
    });

    return (sessions as unknown as Array<Record<string, any>>).map((session) => ({
      sessionId: Number(session.sessionId),
      createdAt: new Date(session.createDate),
      closedAt: session.closeDate ? new Date(session.closeDate) : null,
      status: Number(session.status),
      messages: ((session.messages ?? []) as Array<Record<string, any>>).map((message) => ({
        text: typeof message.text === 'string' ? message.text : '',
        createdAt: new Date(message.createDate),
        senderType: Number(message.senderType),
      })),
    }));
  }
}
