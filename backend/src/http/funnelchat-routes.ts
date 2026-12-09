import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireGlobalAdmin } from "../auth/authorization.js";
import type { FunnelchatGroupSyncService } from "../messaging/funnelchat/group-sync-service.js";

const paramsSchema = z.object({
  connectionId: z.string().uuid(),
}).strict();

export interface FunnelchatRoutesOptions {
  syncService: FunnelchatGroupSyncService;
}

export function registerFunnelchatRoutes(
  app: FastifyInstance,
  options: FunnelchatRoutesOptions,
): void {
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

      const params = paramsSchema.parse(request.params);
      const summary = await options.syncService.sync(params.connectionId);

      return { data: summary };
    },
  );
}