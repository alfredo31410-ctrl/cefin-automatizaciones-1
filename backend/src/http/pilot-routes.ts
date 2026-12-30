import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireExplicitLineRole } from "../auth/authorization.js";
import { AppError } from "../domain/errors.js";
import {
  createFunnelchatDeliveryClient, FunnelchatMessagingProvider,
} from "../messaging/funnelchat/messaging-provider.js";
import type { PilotDeliveryConfig } from "../messaging/funnelchat/pilot-config.js";
import type { PilotRepository } from "../messaging/funnelchat/pilot-repository.js";
import { parseRequest } from "./validation.js";

export interface PilotRoutesOptions {
  repository: PilotRepository;
  config: PilotDeliveryConfig;
  confirmationConfig?: PilotDeliveryConfig;
  client?: typeof createFunnelchatDeliveryClient;
}

const lineSchema = z.object({ lineId: z.uuid() });
const groupSchema = lineSchema.extend({ groupId: z.uuid() });

export function registerPilotRoutes(app: FastifyInstance, options: PilotRoutesOptions) {
  app.get("/lines/:lineId/pilot/groups", async (request) => {
    const { lineId } = parseRequest(lineSchema, request.params);
    requireExplicitLineRole(request.auth.user, lineId, "VIEWER");
    return { data: await options.repository.list(lineId, options.config, options.confirmationConfig), deliveryEnabled: options.config.enabled };
  });

  async function confirm(lineId: string, groupId: string, actorId: string) {
    const identity = await options.repository.resolve(lineId, groupId);
    const entry = (options.confirmationConfig ?? options.config).connection(lineId, identity.connectionId, identity.deviceId);
    if (!entry) throw new AppError(409, "PILOT_CONNECTION_NOT_CONFIGURED", "La conexión no está configurada para el piloto");
    const target = { ...identity, metadataDeviceId: entry.metadataDeviceId };
    const provider = new FunnelchatMessagingProvider((options.client ?? createFunnelchatDeliveryClient)(entry.apiKey), {
      ...target, triggerId: "", text: "",
    });
    const failure = await provider.verifyTarget("cefin");
    if (failure) throw new AppError(409, failure.errorCode ?? "PILOT_PREFLIGHT_FAILED", "Funnelchat no pudo verificar el grupo y el número QR");
    await options.repository.confirm(target, actorId);
  }

  app.post("/lines/:lineId/pilot/groups/:groupId/confirm", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute", hook: "preHandler", keyGenerator: (request) => request.auth.user.id } },
  }, async (request) => {
    const { lineId, groupId } = parseRequest(groupSchema, request.params);
    requireExplicitLineRole(request.auth.user, lineId, "ADMIN");
    parseRequest(z.object({ confirmed: z.literal(true) }).strict(), request.body);
    await confirm(lineId, groupId, request.auth.user.id);
    return { ok: true };
  });

  app.post("/lines/:lineId/pilot/groups/confirm-selected", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute", hook: "preHandler", keyGenerator: (request) => request.auth.user.id } },
  }, async (request) => {
    const { lineId } = parseRequest(lineSchema, request.params);
    requireExplicitLineRole(request.auth.user, lineId, "ADMIN");
    const { groupIds } = parseRequest(z.object({
      groupIds: z.array(z.uuid()).min(1).max(2).refine((ids) => new Set(ids).size === ids.length),
      confirmed: z.literal(true),
    }).strict(), request.body);
    const results = await Promise.all(groupIds.map(async (groupId) => {
      try {
        await confirm(lineId, groupId, request.auth.user.id);
        return { groupId, ok: true as const };
      } catch (error) {
        return { groupId, ok: false as const, code: error instanceof AppError ? error.code : "CONFIRMATION_FAILED",
          message: error instanceof AppError ? error.message : "No se pudo confirmar el grupo" };
      }
    }));
    return { data: results };
  });
}
