import type { FastifyInstance } from "fastify";
import type { PilotRoutesOptions } from "./pilot-routes.js";
import { filterAccessibleLineIds, requireExplicitLineRole, requireGlobalAdmin, requireLineRole } from "../auth/authorization.js";
import { AppError } from "../domain/errors.js";
import type { AppRepository } from "../repositories/app-repository.js";
import { AutomationService } from "../services/automation-service.js";
import { LineService } from "../services/line-service.js";
import {
  createAutomationSchema,
  createLineSchema,
  idParamsSchema,
  lineParamsSchema,
  parseRequest,
  simulateTriggerSchema,
  triggerParamsSchema,
  updateAutomationSchema,
  updateLineSchema,
} from "./validation.js";

function publicAutomation(automation: Awaited<ReturnType<typeof requireAutomation>>) {
  return { ...automation, pilotTarget: automation.pilotTarget ? { groupId: automation.pilotTarget.groupId } : null };
}

async function requireAutomation(repository: AppRepository, id: string) {
  const automation = await repository.getAutomation(id);
  if (!automation) throw new AppError(404, "AUTOMATION_NOT_FOUND", "Automatización no encontrada");
  return automation;
}

export function registerApiRoutes(app: FastifyInstance, repository: AppRepository, pilot?: PilotRoutesOptions): void {
  const automationService = new AutomationService(repository);
  const lineService = new LineService(repository);

  app.get("/lines", async (request) => {
    const lineIds = filterAccessibleLineIds(request.auth.user);
    const allLines = await repository.listLines();
    return { data: lineIds ? allLines.filter((line) => lineIds.has(line.id)) : allLines };
  });

  app.post("/lines", async (request, reply) => {
    requireGlobalAdmin(request.auth.user);
    const payload = parseRequest(createLineSchema, request.body);
    return reply.code(201).send({ data: await lineService.create(payload.name, request.auth.user.id) });
  });

  app.patch("/lines/:lineId", async (request) => {
    requireGlobalAdmin(request.auth.user);
    const { lineId } = parseRequest(lineParamsSchema, request.params);
    const payload = parseRequest(updateLineSchema, request.body);
    return { data: await lineService.update(lineId, payload, request.auth.user.id) };
  });

  app.get("/lines/:lineId/groups", async (request) => {
    const { lineId } = parseRequest(lineParamsSchema, request.params);
    requireLineRole(request.auth.user, lineId, "VIEWER");
    return { data: await repository.listGroups(lineId) };
  });

  app.get("/lines/:lineId/automations", async (request) => {
    const { lineId } = parseRequest(lineParamsSchema, request.params);
    requireLineRole(request.auth.user, lineId, "VIEWER");
    const explicitlyAllowed = request.auth.user.lineAccess.some((access) => access.lineId === lineId);
    return { data: (await repository.listAutomations(lineId)).filter((item) => explicitlyAllowed || !(item.pilotTarget || item.multiPilot)).map(publicAutomation) };
  });

  app.get("/automations/:id", async (request) => {
    const { id } = parseRequest(idParamsSchema, request.params);
    const automation = await requireAutomation(repository, id);
    if (automation.pilotTarget || automation.multiPilot) requireExplicitLineRole(request.auth.user, automation.lineId, "VIEWER");
    else requireLineRole(request.auth.user, automation.lineId, "VIEWER");
    return { data: publicAutomation(automation) };
  });

  app.post("/automations", async (request, reply) => {
    const payload = parseRequest(createAutomationSchema, request.body);
    const { deliveryMode, requestId, pilotVersion, ...input } = payload;
    if (deliveryMode === "REAL") {
      requireExplicitLineRole(request.auth.user, input.lineId, "OPERATOR");
      if (!pilot?.config.enabled) throw new AppError(409, "PILOT_DELIVERY_DISABLED", "La entrega real está deshabilitada");
      const multi = pilotVersion === 2;
      const limit = multi ? 10 : 1;
      const scheduleKeys = input.triggers.map((trigger) => multi
        ? JSON.stringify([+trigger.scheduledAt, trigger.content])
        : String(+trigger.scheduledAt));
      if (!input.activate || !requestId || input.groupIds.length > limit ||
          new Set(input.groupIds).size !== input.groupIds.length ||
          (multi && input.groupIds.length * input.triggers.length > 100) ||
          input.triggers.some((trigger) => trigger.attachmentMetadata != null || trigger.content.length > 4096) ||
          new Set(scheduleKeys).size !== input.triggers.length) {
        throw new AppError(400, "PILOT_INVALID_SCHEDULE", "Revisa los destinos confirmados, el texto y los horarios duplicados");
      }
      const previous = await repository.getAutomation(requestId);
      if (!previous && input.triggers.some((trigger) => trigger.scheduledAt.getTime() <= Date.now())) {
        throw new AppError(400, "PILOT_INVALID_SCHEDULE", "Los horarios de un envío nuevo deben ser futuros");
      }
      const targets = await Promise.all(input.groupIds.map((id) => pilot.repository.approved(input.lineId, id)));
      if (targets.some((target) => !pilot.config.keyFor(target))) {
        throw new AppError(409, "PILOT_CONNECTION_NOT_CONFIGURED", "La conexión del grupo no está configurada");
      }
      const approval = multi ? { id: requestId, targets } : { id: requestId, target: targets[0] };
      return reply.code(201).send({ data: publicAutomation(await automationService.create(input, request.auth.user.id, approval)) });
    }
    requireLineRole(request.auth.user, input.lineId, "OPERATOR");
    const automation = await automationService.create(input, request.auth.user.id);
    return reply.code(201).send({ data: automation });
  });

  app.patch("/automations/:id", async (request) => {
    const { id } = parseRequest(idParamsSchema, request.params);
    const current = await requireAutomation(repository, id);
    if (current.pilotTarget || current.multiPilot) requireExplicitLineRole(request.auth.user, current.lineId, "OPERATOR");
    else requireLineRole(request.auth.user, current.lineId, "OPERATOR");
    const payload = parseRequest(updateAutomationSchema, request.body);
    return { data: await automationService.update(id, payload, request.auth.user.id) };
  });

  app.post("/automations/:id/duplicate", async (request, reply) => {
    const { id } = parseRequest(idParamsSchema, request.params);
    const current = await requireAutomation(repository, id);
    if (current.pilotTarget || current.multiPilot) requireExplicitLineRole(request.auth.user, current.lineId, "OPERATOR");
    else requireLineRole(request.auth.user, current.lineId, "OPERATOR");
    return reply.code(201).send({ data: await automationService.duplicate(id, request.auth.user.id) });
  });

  app.post("/automations/:id/pause", async (request) => {
    const { id } = parseRequest(idParamsSchema, request.params);
    const current = await requireAutomation(repository, id);
    if (current.pilotTarget || current.multiPilot) requireExplicitLineRole(request.auth.user, current.lineId, "OPERATOR");
    else requireLineRole(request.auth.user, current.lineId, "OPERATOR");
    return { data: publicAutomation(await automationService.pause(id, request.auth.user.id)) };
  });

  app.post("/automations/:id/resume", async (request) => {
    const { id } = parseRequest(idParamsSchema, request.params);
    const current = await requireAutomation(repository, id);
    if (current.pilotTarget || current.multiPilot) requireExplicitLineRole(request.auth.user, current.lineId, "OPERATOR");
    else requireLineRole(request.auth.user, current.lineId, "OPERATOR");
    if ((current.pilotTarget || current.multiPilot) && !pilot?.config.enabled) throw new AppError(409, "PILOT_DELIVERY_DISABLED", "La entrega real está deshabilitada");
    return { data: publicAutomation(await automationService.resume(id, request.auth.user.id)) };
  });

  app.post("/automations/:id/cancel", async (request) => {
    const { id } = parseRequest(idParamsSchema, request.params);
    const current = await requireAutomation(repository, id);
    if (current.pilotTarget || current.multiPilot) requireExplicitLineRole(request.auth.user, current.lineId, "OPERATOR");
    else requireLineRole(request.auth.user, current.lineId, "OPERATOR");
    return { data: publicAutomation(await automationService.cancel(id, request.auth.user.id)) };
  });

  app.post("/automations/:id/triggers/:triggerId/simulate", async (request) => {
    const { id, triggerId } = parseRequest(triggerParamsSchema, request.params);
    const current = await requireAutomation(repository, id);
    if (current.pilotTarget || current.multiPilot) requireExplicitLineRole(request.auth.user, current.lineId, "OPERATOR");
    else requireLineRole(request.auth.user, current.lineId, "OPERATOR");
    if (current.pilotTarget || current.multiPilot) throw new AppError(409, "PILOT_SIMULATION_FORBIDDEN", "Un disparo real no admite resultados simulados");
    const { status } = parseRequest(simulateTriggerSchema, request.body);
    return { data: await repository.simulateTrigger(id, triggerId, status, request.auth.user.id) };
  });

  app.get("/lines/:lineId/events", async (request) => {
    const { lineId } = parseRequest(lineParamsSchema, request.params);
    requireLineRole(request.auth.user, lineId, "VIEWER");
    const events = await repository.listEvents(lineId);
    if (request.auth.user.lineAccess.some((access) => access.lineId === lineId)) return { data: events };
    const pilotIds = new Set((await repository.listAutomations(lineId)).filter((item) => item.pilotTarget || item.multiPilot).map((item) => item.id));
    return { data: events.filter((item) => item.event !== "PILOT_GROUP_CONFIRMED" &&
      (!item.automationId || !pilotIds.has(item.automationId))) };
  });
}
