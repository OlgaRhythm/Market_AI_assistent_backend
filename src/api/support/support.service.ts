import { inject, injectable } from 'inversify';
import { TYPES } from '../../types';
import { ISupportRepository } from './support.repository.interface';
import { ISupportService } from './support.service.interface';
import { SupportRequestDto } from './dto/supportRequest.dto';
import { ISessionRepository } from '../session/session.repository.interface';
import { IGatewayService } from '../gateway/gateway.service.interface';
import { MessageEntity, SenderType } from '../messages/entity/message.entity';
import { IMessageRepository } from '../messages/message.repository.interface';
import { SessionEntity, SessionStatus } from '../session/entity/session.entity';
import { ResponseType, SupportResponseDto } from './dto/supportResponse.dto';
import { ActionOnlyCategories, NeedOrderDetailsCategories, RequestCategory } from '../common/ml.enums';
import { IOrderRepository } from '../order/order.repository.interface';
import { ICategoryThresholdRepository } from '../common/categoryThreshold.repository.interface';
import { performance } from 'node:perf_hooks';
import { log } from '../common/trace';
import { escalationsTotal, supportResponsesTotal } from '../common/metrics';
import { SessionAccessDeniedError } from './support.errors';
import { UnsupportedLanguageError } from '../gateway/gateway.errors';

const NON_ENGLISH_ESCALATION_LENGTH = 15;

@injectable()
export class SupportService implements ISupportService {
    constructor(
        @inject(TYPES.supportRepository) private helloRepository: ISupportRepository,
        @inject(TYPES.sessionRepository) private sessionRepository: ISessionRepository,
        @inject(TYPES.gatewayService) private gatewayService: IGatewayService,
        @inject(TYPES.messageRepository) private messageRepository: IMessageRepository,
        @inject(TYPES.orderRepository) private orderRepository: IOrderRepository,
        @inject(TYPES.categoryThresholdRepository) private categoryThresholdRepository: ICategoryThresholdRepository
    ) {}


    async handleSupportRequest(requestData: SupportRequestDto, traceId: string, authToken: string): Promise<SupportResponseDto>{
        const started = performance.now();
        log(traceId, 'support request', { action: 'support_request', user_id: requestData.userId, sessionId: requestData.sessionId });

        const session = await this.handleSession(requestData);

        let preprocessing;
        try {
            preprocessing = await this.gatewayService.fixSpelling(requestData.message, traceId);
        } catch (error) {
            if (error instanceof UnsupportedLanguageError) {
                await this.saveMessage(requestData, session.id);
                const response = requestData.message.length > NON_ENGLISH_ESCALATION_LENGTH
                    ? await this.answerThatSentToOperator(requestData, traceId, 'unsupported_language')
                    : await this.answerThatNeedEnglishQuestion(requestData);
                return this.completeResponse(response, started, traceId);
            }
            throw error;
        }
        requestData.message = preprocessing.text;

        await this.saveMessage(requestData, session.id);

        if (session.messages && session.messages.length >= 3){
            const response = await this.answerThatSentToOperator(requestData, traceId, 'message_limit_reached');
            return this.completeResponse(response, started, traceId);
        }

        let context = ((session.messages || []).map((item: any) => item.text).join('. ')) + requestData.message;
        let orderContext: string | undefined;

        const canReusePendingClassification = requestData.orderId != null
            && session.pendingCategory != null
            && session.pendingIntent != null;

        let category: RequestCategory | null;
        let intent: string;

        if (canReusePendingClassification) {
            category = session.pendingCategory as RequestCategory;
            intent = session.pendingIntent as string;
            log(traceId, 'reusing pending classification', { category, intent, orderId: requestData.orderId });
        } else {
            const classification = await this.gatewayService.getAICategory(context, traceId);
            category = classification.category;
            intent = classification.intent;

            const requiredConfidence = category !== null
                ? await this.categoryThresholdRepository.getRequiredConfidence(category)
                : 1;

            if (category === null || classification.confidence < requiredConfidence) {
              await this.sessionRepository.updatePendingClassification(requestData.sessionId, requestData.userId, null, null);
              const response = await this.answerThatNeedMoreQuestionInfo(requestData);
              return this.completeResponse(response, started, traceId);
            }
        }

        if (ActionOnlyCategories.includes(category)) {
            await this.sessionRepository.updatePendingClassification(requestData.sessionId, requestData.userId, null, null);
            const response = await this.answerThatSentToOperator(requestData, traceId, 'action_not_supported');
            return this.completeResponse(response, started, traceId);
        }

        if (NeedOrderDetailsCategories.includes(category)) {
            if (!requestData.orderId) {
                await this.sessionRepository.updatePendingClassification(requestData.sessionId, requestData.userId, category, intent);
                const response = await this.answerThatNeedOrderInfo(requestData);
                return this.completeResponse(response, started, traceId);
            }
            const order = await this.orderRepository.getOrder(requestData.orderId, authToken, traceId);
            if (!order) {
                const response = await this.answerThatNeedOrderInfo(requestData);
                return this.completeResponse(response, started, traceId);
            }
            const orderInfo = "Order composition: " + order.orderComposition + ". Status: " + order.status + ". Delivery date: " + order.deliveryDate;
            log(traceId, 'order context resolved', { orderId: requestData.orderId });
            orderContext = orderInfo;
            context += orderInfo;
        } else if (category === RequestCategory.human_agent) {
                await this.sessionRepository.updatePendingClassification(requestData.sessionId, requestData.userId, null, null);
                const response = await this.answerThatSentToOperator(requestData, traceId, 'human_agent_intent');
                return this.completeResponse(response, started, traceId);
        }

        await this.sessionRepository.updatePendingClassification(requestData.sessionId, requestData.userId, null, null);
        const response = await this.answerAI(
            requestData,
            context,
            intent,
            traceId,
            orderContext,
        );
        return this.completeResponse(response, started, traceId);
    }

    async getOrdersForUser(authToken: string, traceId: string) {
        return this.orderRepository.getOrdersForUser(authToken, traceId);
    }

    private completeResponse(
        response: SupportResponseDto,
        started: number,
        traceId: string,
    ): SupportResponseDto {
        const totalMs = Number((performance.now() - started).toFixed(3));
        supportResponsesTotal.inc({ type: ResponseType[response.type] });
        log(traceId, 'support response', {
            type: ResponseType[response.type],
            totalMs,
        });
        return response;
    }

    async saveMessage(requestData: SupportRequestDto, sessionId: number){
        const msg = new MessageEntity();
        msg.senderType = SenderType.USER;
        msg.text = requestData.message;
        msg.sessionId = sessionId;
        const savedMessage = await this.messageRepository.saveMessage(msg);
    }

    async handleSession(requestData: SupportRequestDto): Promise<SessionEntity>{
      let session = await this.sessionRepository.getSession(requestData.sessionId, requestData.userId);

        if (!session) {
            try {
                session = await this.sessionRepository.createSession(requestData.sessionId, requestData.userId)
            } catch {
                throw new SessionAccessDeniedError();
            }
        } else if (session.status == SessionStatus.CLOSED){
            await this.sessionRepository.updateStatus(requestData.sessionId, requestData.userId, SessionStatus.OPEN);
        }

      return session;
    }


    async answerThatSentToOperator (
        requestData: SupportRequestDto,
        traceId: string,
        reason: string,
    ): Promise<SupportResponseDto>{
        await this.sessionRepository.updateStatus(requestData.sessionId, requestData.userId, SessionStatus.OPERATOR);
        escalationsTotal.inc({ reason });
        log(traceId, 'escalated to operator', { reason });
        await this.gatewayService.sendToOperator(traceId);
            return {
                  type: ResponseType.OPERATOR,
                  text: "Please wait for a response. Your request has been sent to the operator."
            }
    }

    async answerThatNeedOrderInfo (requestData: SupportRequestDto): Promise<SupportResponseDto>{
            return {
                  type: ResponseType.ORDERINFOREQUEST,
                  text: "Please provide or check order Id."
            }
    }

    async answerThatNeedMoreQuestionInfo (requestData: SupportRequestDto): Promise<SupportResponseDto>{
            return {
                  type: ResponseType.DETAILSREQUEST,
                  text: "Please rephrase your question or provide more details."
            }
    }

    async answerThatNeedEnglishQuestion (requestData: SupportRequestDto): Promise<SupportResponseDto>{
            return {
                  type: ResponseType.DETAILSREQUEST,
                  text: "Please write your question in English."
            }
    }

    async answerAI(
        requestData: SupportRequestDto,
        context: string,
        intent: string,
        traceId: string,
        orderContext?: string,
    ): Promise<SupportResponseDto>{
        await this.sessionRepository.updateStatus(requestData.sessionId, requestData.userId, SessionStatus.CLOSED);
        const generated = await this.gatewayService.getAIResponse(context, intent, orderContext, traceId);
        return {
            type: ResponseType.ANSWER,
            text: generated.content,
        }
    }


}
