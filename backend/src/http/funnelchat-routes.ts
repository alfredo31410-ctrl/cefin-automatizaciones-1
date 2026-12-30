import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../domain/errors.js";
import type { MessagingRepository } from "../messaging/types.js";
import type { AppRepository } from "../repositories/app-repository.js";
import type { OperationalCatalogService } from "../messaging/operational-catalog-service.js";
import { operationalUid } from "../messaging/operational-catalog.js";
import { requireGlobalAdmin } from "../auth/authorization.js";
import type { FunnelchatGroupSyncPreviewService } from "../messaging/group-sync-preview.js";
import { directoryRetryAfter, type FunnelchatGroupDiscoveryService } from "../messaging/funnelchat/directory.js";
import type { FunnelchatGroupSyncService } from "../messaging/funnelchat/group-sync-service.js";
import { lineParamsSchema, parseRequest } from "./validation.js";

const paramsSchema = z
  .object({
    connectionId: z.string().uuid(),
  })
  .strict();

export interface FunnelchatRoutesOptions {
  connections?: Pick<AppRepository, "getLine"> & Pick<MessagingRepository, "listConnections">;
  syncService?: Pick<FunnelchatGroupSyncService, "sync">;
  previewService?: Pick<FunnelchatGroupSyncPreviewService, "preview">;
  operationalCatalog?: OperationalCatalogService;
  discovery?: Pick<FunnelchatGroupDiscoveryService, "listDevices">;
}

export function registerFunnelchatRoutes(
  app: FastifyInstance,
  options: FunnelchatRoutesOptions,
): void {
  const readConfig = { skipSessionTouch: true, rateLimit: { max: 3, timeWindow: "1 minute" } };
  const { connections, discovery, previewService, syncService } = options;

  if (connections) app.get("/lines/:lineId/messaging/connections", { config: { skipSessionTouch: true } }, async (request) => {
    requireGlobalAdmin(request.auth.user);
    const { lineId } = parseRequest(lineParamsSchema, request.params);
    if (!await connections.getLine(lineId)) {
      throw new AppError(404, "LINE_NOT_FOUND", "Línea no encontrada");
    }
    const rows = await connections.listConnections(lineId);
    return {
      data: rows.map(({ id, lineId, provider, connectionType, status, authorizationStatus, externalDeviceId }) => ({
        id, lineId, provider, connectionType, status, authorizationStatus,
        externalDeviceIdMasked: externalDeviceId
          ? (externalDeviceId.length > 5 ? `…${externalDeviceId.slice(-5)}` : "…")
          : null,
      })),
      capabilities: { funnelchatPreview: Boolean(previewService), ...(options.operationalCatalog ? { operationalCatalog: true } : {}) },
    };
  });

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

  const operations = options.operationalCatalog;
  if (operations) {
    app.post("/messaging/connections/:connectionId/operational-catalog/preview", { config: readConfig }, async (request, reply) => {
      const { connectionId } = parseRequest(paramsSchema, request.params);
      try {
        return { data: await operations.preview(request.auth.user, connectionId) };
      } catch (error) {
        const retryAfter = directoryRetryAfter(error);
        if (retryAfter !== undefined) reply.header("Retry-After", retryAfter);
        throw error;
      }
    });
    app.post("/messaging/connections/:connectionId/operational-catalog/link-selected", {
      config: { rateLimit: { hook: "preHandler", max: 5, timeWindow: "1 minute", keyGenerator: (request) => request.auth.user.id } },
    }, async (request, reply) => {
      const { connectionId } = parseRequest(paramsSchema, request.params);
      const { groups } = parseRequest(z.object({
        groups: z.array(z.object({ lineId: z.uuid(), uid: z.string().regex(operationalUid), name: z.string().min(1).max(200) }).strict()).min(1).max(10),
        confirmed: z.literal(true),
      }).strict(), request.body);
      try {
        return { data: await operations.linkSelected(request.auth.user, connectionId, groups) };
      } catch (error) {
        const retryAfter = directoryRetryAfter(error);
        if (retryAfter !== undefined) reply.header("Retry-After", retryAfter);
        throw error;
      }
    });
    app.post("/messaging/connections/:connectionId/operational-catalog/link", {
      config: { rateLimit: { hook: "preHandler", max: 5, timeWindow: "1 minute", keyGenerator: (request) => request.auth.user.id } },
    }, async (request, reply) => {
      const { connectionId } = parseRequest(paramsSchema, request.params);
      const payload = parseRequest(z.object({
        lineId: z.uuid(), uid: z.string().regex(operationalUid), name: z.string().min(1).max(200),
        confirmed: z.literal(true),
      }).strict(), request.body);
      try {
        return { data: await operations.link(request.auth.user, connectionId, payload) };
      } catch (error) {
        const retryAfter = directoryRetryAfter(error);
        if (retryAfter !== undefined) reply.header("Retry-After", retryAfter);
        throw error;
      }
    });
  }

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
