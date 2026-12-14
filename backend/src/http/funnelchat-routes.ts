import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireGlobalAdmin } from "../auth/authorization.js";
import type { FunnelchatGroupSyncPreviewService } from "../messaging/group-sync-preview.js";
import { directoryRetryAfter, type FunnelchatGroupDiscoveryService } from "../messaging/funnelchat/directory.js";
import type { FunnelchatGroupSyncService } from "../messaging/funnelchat/group-sync-service.js";
import { parseRequest } from "./validation.js";

const paramsSchema = z
  .object({
    connectionId: z.string().uuid(),
  })
  .strict();

export interface FunnelchatRoutesOptions {
  syncService?: Pick<FunnelchatGroupSyncService, "sync">;
  previewService?: Pick<FunnelchatGroupSyncPreviewService, "preview">;
  discovery?: Pick<FunnelchatGroupDiscoveryService, "listDevices">;
}

export function registerFunnelchatRoutes(
  app: FastifyInstance,
  options: FunnelchatRoutesOptions,
): void {
  const readConfig = { skipSessionTouch: true, rateLimit: { max: 3, timeWindow: "1 minute" } };
  const { discovery, previewService, syncService } = options;

  if (discovery) app.get("/messaging/funnelchat/devices", { config: readConfig }, async (request, reply) => {
    requireGlobalAdmin(request.auth.user);
    try {
      return { data: await discovery.listDevices() };
    } catch (error) {
      const retryAfter = directoryRetryAfter(error);
      if (retryAfter !== undefined) reply.header("Retry-After", retryAfter);
      throw error;
    }
  });

  if (previewService) app.post(
    "/messaging/connections/:connectionId/sync-groups/preview",
    { config: readConfig },
    async (request, reply) => {
      requireGlobalAdmin(request.auth.user);
      const { connectionId } = parseRequest(paramsSchema, request.params);
      try {
        return { data: await previewService.preview(connectionId) };
      } catch (error) {
        const retryAfter = directoryRetryAfter(error);
        if (retryAfter !== undefined) reply.header("Retry-After", retryAfter);
        throw error;
      }
    },
  );

  if (!syncService) return;
  app.post(
    "/messaging/connections/:connectionId/sync-groups",
    {
      config: {
        rateLimit: {
          max: 3,
          timeWindow: "1 minute",
        },
      },
    },
    async (request) => {
      requireGlobalAdmin(request.auth.user);

      const { connectionId } = parseRequest(paramsSchema, request.params);
      const summary = await syncService.sync(connectionId);

      return { data: summary };
    },
  );
}
