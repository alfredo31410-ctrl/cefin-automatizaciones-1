import { z } from "zod";
import { AppError } from "../domain/errors.js";
import { AUTOMATION_TYPES } from "../domain/types.js";

export const idParamsSchema = z.object({ id: z.uuid() });
export const lineParamsSchema = z.object({ lineId: z.uuid() });
export const triggerParamsSchema = z.object({ id: z.uuid(), triggerId: z.uuid() });

export const loginSchema = z.object({
  email: z.email().trim().max(320),
  password: z.string().min(1).max(1_024),
}).strict();

export const createLineSchema = z.object({
  name: z.string().trim().min(1).max(160),
}).strict();

export const updateLineSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  active: z.boolean().optional(),
}).strict().refine((payload) => Object.keys(payload).length > 0, "Debe enviarse al menos un campo");

export const simulateTriggerSchema = z.object({
  status: z.enum(["SENT", "FAILED"]),
}).strict();

const triggerSchema = z.object({
  content: z.string().trim().min(1).max(10_000),
  scheduledAt: z.string().datetime({ offset: true }).transform((value) => new Date(value)),
  attachmentMetadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const createAutomationSchema = z.object({
  lineId: z.uuid(),
  name: z.string().trim().min(1).max(240),
  type: z.enum(AUTOMATION_TYPES),
  groupIds: z.array(z.uuid()).min(1).max(500),
  triggers: z.array(triggerSchema).min(1).max(500),
  activate: z.boolean().optional().default(false),
  deliveryMode: z.enum(["SIMULATION", "REAL"]).optional(),
  requestId: z.uuid().optional(),
  pilotVersion: z.literal(2).optional(),
}).strict();

export const updateAutomationSchema = z.object({
  name: z.string().trim().min(1).max(240).optional(),
  type: z.enum(AUTOMATION_TYPES).optional(),
  groupIds: z.array(z.uuid()).min(1).max(500).optional(),
  triggers: z.array(triggerSchema).min(1).max(500).optional(),
  activate: z.boolean().optional(),
}).strict().refine((payload) => Object.keys(payload).length > 0, "Debe enviarse al menos un campo");

export function parseRequest<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError(400, "VALIDATION_ERROR", "La solicitud contiene datos inválidos");
  }
  return result.data;
}
