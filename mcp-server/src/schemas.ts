import { z } from "zod";

export const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.");

export const reportIdSchema = z.enum(["support-activity", "escalations"]);
export const reportFormatSchema = z.enum(["pdf", "csv"]);

export const userIdSchema = z
  .number()
  .int("userId must be an integer.")
  .positive("userId must be a positive integer.");

export const classifyMessageInput = {
  text: z
    .string()
    .min(1, "text must not be empty.")
    .max(4000, "text is too long (max 4000 characters).")
    .describe("Текст обращения пользователя для классификации (category/intent/confidence)."),
};

export const getOrdersInput = {};

export const getSupportActivityInput = {
  userId: userIdSchema.describe("ID пользователя, по которому строится отчёт (положительное целое)."),
  report: reportIdSchema
    .optional()
    .describe("support-activity — все обращения пользователя; escalations — эскалации оператору и незакрытые обращения. По умолчанию support-activity."),
  from: dateOnly.optional().describe("Начало периода (YYYY-MM-DD, UTC). По умолчанию — 30 дней назад."),
  to: dateOnly.optional().describe("Конец периода (YYYY-MM-DD, UTC). По умолчанию — сегодня."),
};

export const generateReportInput = {
  userId: userIdSchema.describe("ID пользователя, по которому строится отчёт (положительное целое)."),
  report: reportIdSchema.describe("Тип отчёта: support-activity или escalations."),
  format: reportFormatSchema.describe("Формат файла: pdf или csv."),
  from: dateOnly.optional().describe("Начало периода (YYYY-MM-DD, UTC)."),
  to: dateOnly.optional().describe("Конец периода (YYYY-MM-DD, UTC)."),
};

export const sendSupportMessageInput = {
  sessionId: z
    .number()
    .int("sessionId must be an integer.")
    .positive("sessionId must be a positive integer.")
    .describe("ID сессии чата (целое положительное число)."),
  message: z
    .string()
    .min(3, "message must contain at least 3 characters.")
    .max(300, "message must contain at most 300 characters.")
    .describe("Текст сообщения пользователя в поддержку (3–300 символов)."),
  orderId: z
    .number()
    .int("orderId must be an integer.")
    .positive("orderId must be a positive integer.")
    .optional()
    .describe("Необязательный ID заказа, к которому относится сообщение."),
};
