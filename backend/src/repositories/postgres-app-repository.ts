import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import type { AppDatabaseClient } from "../db/client.js";
import {
  automationGroups,
  automations,
  deliveryAttempts,
  eventLogs,
  groups,
  lines,
  sessions,
  triggers,
  userLines,
  users,
} from "../db/schema.js";
import { AppError, isPgUniqueViolation } from "../domain/errors.js";
import type {
  AutomationRecord,
  AutomationWrite,
  EventLogRecord,
  GroupRecord,
  LineWrite,
  LineRecord,
  SessionPrincipal,
  TriggerRecord,
  UserRecord,
} from "../domain/types.js";
import { requireCurrentPilotTarget, samePilotTarget } from "../messaging/funnelchat/pilot-repository.js";
import type { AppRepository, StatusTransition } from "./app-repository.js";
import type { AuthRepository, CreateSessionInput } from "./auth-repository.js";

type AutomationRow = typeof automations.$inferSelect;
type TriggerRow = typeof triggers.$inferSelect;

function mapLine(row: typeof lines.$inferSelect): LineRecord {
  return row;
}

function mapGroup(row: typeof groups.$inferSelect): GroupRecord {
  return row;
}

function mapTrigger(row: TriggerRow): TriggerRecord {
  return {
    ...row,
    attachmentMetadata: row.attachmentMetadata ?? null,
  };
}

function mapEvent(row: typeof eventLogs.$inferSelect): EventLogRecord {
  return {
    ...row,
    metadata: row.metadata ?? null,
  };
}

function mapAutomation(row: AutomationRow, groupIds: string[], triggerRows: TriggerRow[]): AutomationRecord {
  return {
    ...row,
    createdBy: row.createdBy ?? null,
    activatedAt: row.activatedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    resumeStatus: row.resumeStatus as "ACTIVE" | "SCHEDULED" | null,
    groupIds,
    triggers: triggerRows.map(mapTrigger),
  };
}

export class PostgresAppRepository implements AppRepository, AuthRepository {
  constructor(private readonly db: AppDatabaseClient) {}

  async listLines(): Promise<LineRecord[]> {
    const rows = await this.db.select().from(lines).orderBy(asc(lines.name));
    return rows.map(mapLine);
  }

  async getLine(id: string): Promise<LineRecord | null> {
    const [row] = await this.db.select().from(lines).where(eq(lines.id, id)).limit(1);
    return row ? mapLine(row) : null;
  }

  async createLine(input: LineWrite): Promise<LineRecord> {
    try {
      const id = await this.db.transaction(async (tx) => {
        const [created] = await tx.insert(lines).values({
          name: input.name,
          slug: input.slug,
          active: input.active ?? true,
        }).returning({ id: lines.id });
        if (!created) throw new AppError(500, "INSERT_FAILED", "No se pudo crear la línea");

        await tx.insert(userLines).values({ userId: input.actorId, lineId: created.id, role: "ADMIN" });
        await tx.insert(eventLogs).values({
          lineId: created.id,
          userId: input.actorId,
          event: "LINE_CREATED",
          description: `Línea “${input.name}” creada`,
        });
        return created.id;
      });
      const line = await this.getLine(id);
      if (!line) throw new AppError(500, "PERSISTENCE_ERROR", "La línea guardada no se pudo recuperar");
      return line;
    } catch (error) {
      this.rethrowDatabaseError(error);
    }
  }

  async updateLine(id: string, input: LineWrite): Promise<LineRecord> {
    try {
      await this.db.transaction(async (tx) => {
        const [current] = await tx.select().from(lines).where(eq(lines.id, id)).limit(1);
        if (!current) throw new AppError(404, "LINE_NOT_FOUND", "Línea no encontrada");

        if (current.active && input.active === false) {
          const [activeCount] = await tx.select({ value: count() }).from(lines).where(eq(lines.active, true));
          if ((activeCount?.value ?? 0) <= 1) {
            throw new AppError(409, "LAST_ACTIVE_LINE", "No se puede desactivar la última línea activa");
          }
        }

        await tx.update(lines).set({
          name: input.name,
          slug: input.slug,
          active: input.active ?? current.active,
          updatedAt: new Date(),
        }).where(eq(lines.id, id));
        await tx.insert(eventLogs).values({
          lineId: id,
          userId: input.actorId,
          event: "LINE_UPDATED",
          description: `Línea “${input.name}” actualizada`,
          metadata: { active: input.active ?? current.active },
        });
      });
      const line = await this.getLine(id);
      if (!line) throw new AppError(500, "PERSISTENCE_ERROR", "La línea guardada no se pudo recuperar");
      return line;
    } catch (error) {
      this.rethrowDatabaseError(error);
    }
  }

  async listGroups(lineId: string): Promise<GroupRecord[]> {
    const rows = await this.db.select().from(groups).where(eq(groups.lineId, lineId)).orderBy(asc(groups.name));
    return rows.map(mapGroup);
  }

  async getGroupsByIds(ids: string[]): Promise<GroupRecord[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.select().from(groups).where(inArray(groups.id, ids));
    return rows.map(mapGroup);
  }

  async listAutomations(lineId: string): Promise<AutomationRecord[]> {
    const rows = await this.db.select().from(automations).where(eq(automations.lineId, lineId)).orderBy(desc(automations.createdAt));
    return Promise.all(rows.map((row) => this.hydrateAutomation(row)));
  }

  async getAutomation(id: string): Promise<AutomationRecord | null> {
    const [row] = await this.db.select().from(automations).where(eq(automations.id, id)).limit(1);
    return row ? this.hydrateAutomation(row) : null;
  }

  async createAutomation(input: AutomationWrite): Promise<AutomationRecord> {
    try {
      const id = await this.db.transaction(async (tx) => {
        if (input.pilotTarget) await requireCurrentPilotTarget(tx, input.pilotTarget);
        for (const target of input.pilotTargets ?? []) await requireCurrentPilotTarget(tx, target);
        const [row] = await tx.insert(automations).values({
          ...(input.id ? { id: input.id } : {}),
          lineId: input.lineId,
          name: input.name,
          type: input.type,
          status: input.status,
          createdBy: input.createdBy ?? null,
          activatedAt: input.activatedAt ?? null,
          finishedAt: input.finishedAt ?? null,
          resumeStatus: input.resumeStatus ?? null,
          pilotTarget: input.pilotTarget,
          multiPilot: Boolean(input.pilotTargets),
        }).onConflictDoNothing({ target: automations.id }).returning({ id: automations.id });

        if (!row) {
          const target = input.pilotTarget;
          if ((!target && !input.pilotTargets) || !input.id) throw new AppError(500, "INSERT_FAILED", "No se pudo crear la automatización");
          const [existing] = await tx.select().from(automations).where(eq(automations.id, input.id));
          const existingTriggers = await tx.select().from(triggers).where(eq(triggers.automationId, input.id))
            .orderBy(asc(triggers.scheduledAt));
          const schedules = (rows: Pick<TriggerRecord, "scheduledAt" | "content">[]) =>
            JSON.stringify(rows.map(({ scheduledAt, content }) => JSON.stringify([+scheduledAt, content])).sort());
          const matchesTarget = target
            ? !!existing?.pilotTarget && samePilotTarget(existing.pilotTarget, target)
            : existing?.multiPilot === true && (await Promise.all(existingTriggers.map(async (trigger) => {
              const deliveries = await tx.select({ target: deliveryAttempts.target }).from(deliveryAttempts)
                .where(and(eq(deliveryAttempts.triggerId, trigger.id), isNotNull(deliveryAttempts.groupId)));
              return deliveries.length === input.pilotTargets?.length && deliveries.every(({ target }) =>
                !!target && input.pilotTargets?.some((expected) => samePilotTarget(expected, target)));
            }))).every(Boolean);
          if (!existing || existing.lineId !== input.lineId || existing.createdBy !== input.createdBy || existing.name !== input.name ||
              existing.type !== input.type || !matchesTarget || schedules(existingTriggers) !== schedules(input.triggers)) {
            throw new AppError(409, "PILOT_REQUEST_CONFLICT", "La solicitud de programación ya se utilizó con otros datos");
          }
          return input.id;
        }

        if (input.groupIds.length > 0) {
          await tx.insert(automationGroups).values(input.groupIds.map((groupId) => ({
            automationId: row.id,
            groupId,
            lineId: input.lineId,
          })));
        }

        if (input.triggers.length > 0) {
          const inserted = await tx.insert(triggers).values(input.triggers.map((trigger) => ({
            ...(trigger.id ? { id: trigger.id } : {}),
            automationId: row.id,
            content: trigger.content,
            scheduledAt: trigger.scheduledAt,
            status: trigger.status ?? "PENDING",
            attachmentMetadata: trigger.attachmentMetadata ?? null,
          }))).returning({ id: triggers.id });
          const targets = input.pilotTargets;
          if (targets?.length) await tx.insert(deliveryAttempts).values(inserted.flatMap(({ id }) =>
            targets.map((target) => ({
              triggerId: id, groupId: target.groupId, messagingConnectionId: target.connectionId,
              target, provider: "FUNNELCHAT", idempotencyKey: `trigger:${id}:group:${target.groupId}:funnelchat:1`,
            }))));
        }

        await tx.insert(eventLogs).values({
          lineId: input.lineId,
          automationId: row.id,
          userId: input.createdBy ?? null,
          event: input.event,
          description: input.eventDescription,
          metadata: input.eventMetadata ?? null,
        });

        return row.id;
      });

      return await this.requireHydrated(id);
    } catch (error) {
      this.rethrowDatabaseError(error);
    }
  }

  async updateAutomation(id: string, input: AutomationWrite): Promise<AutomationRecord> {
    try {
      await this.db.transaction(async (tx) => {
        const [updated] = await tx.update(automations).set({
          name: input.name,
          type: input.type,
          status: input.status,
          activatedAt: input.activatedAt ?? null,
          finishedAt: input.finishedAt ?? null,
          resumeStatus: input.resumeStatus ?? null,
          updatedAt: new Date(),
        }).where(eq(automations.id, id)).returning({ id: automations.id });

        if (!updated) throw new AppError(404, "AUTOMATION_NOT_FOUND", "Automatización no encontrada");

        await tx.delete(automationGroups).where(eq(automationGroups.automationId, id));
        if (input.groupIds.length > 0) {
          await tx.insert(automationGroups).values(input.groupIds.map((groupId) => ({
            automationId: id,
            groupId,
            lineId: input.lineId,
          })));
        }

        await tx.delete(triggers).where(eq(triggers.automationId, id));
        if (input.triggers.length > 0) {
          await tx.insert(triggers).values(input.triggers.map((trigger) => ({
            ...(trigger.id ? { id: trigger.id } : {}),
            automationId: id,
            content: trigger.content,
            scheduledAt: trigger.scheduledAt,
            status: trigger.status ?? "PENDING",
            attachmentMetadata: trigger.attachmentMetadata ?? null,
          })));
        }

        await tx.insert(eventLogs).values({
          lineId: input.lineId,
          automationId: id,
          userId: input.createdBy ?? null,
          event: input.event,
          description: input.eventDescription,
          metadata: input.eventMetadata ?? null,
        });
      });

      return await this.requireHydrated(id);
    } catch (error) {
      this.rethrowDatabaseError(error);
    }
  }

  async transitionAutomation(id: string, input: StatusTransition): Promise<AutomationRecord> {
    await this.db.transaction(async (tx) => {
      const values: {
        status: StatusTransition["status"];
        updatedAt: Date;
        resumeStatus?: "ACTIVE" | "SCHEDULED" | null;
        activatedAt?: Date | null;
        finishedAt?: Date | null;
      } = { status: input.status, updatedAt: new Date() };

      if (input.resumeStatus !== undefined) values.resumeStatus = input.resumeStatus;
      if (input.activatedAt !== undefined) values.activatedAt = input.activatedAt;
      if (input.finishedAt !== undefined) values.finishedAt = input.finishedAt;

      const [updated] = await tx.update(automations).set(values).where(eq(automations.id, id)).returning({
        lineId: automations.lineId,
        createdBy: automations.createdBy,
      });
      if (!updated) throw new AppError(404, "AUTOMATION_NOT_FOUND", "Automatización no encontrada");

      if (input.cancelPendingTriggers) {
        const pending = await tx.select({ id: triggers.id }).from(triggers).where(eq(triggers.automationId, id));
        if (pending.length) await tx.update(deliveryAttempts).set({
          status: "CANCELLED", completedAt: new Date(), updatedAt: new Date(),
        }).where(and(inArray(deliveryAttempts.triggerId, pending.map(({ id }) => id)),
          isNotNull(deliveryAttempts.groupId), eq(deliveryAttempts.status, "CREATED")));
        await tx.update(triggers).set({ status: "CANCELLED", updatedAt: new Date() }).where(and(
          eq(triggers.automationId, id),
          eq(triggers.status, "PENDING"),
        ));
      }

      await tx.insert(eventLogs).values({
        lineId: updated.lineId,
        automationId: id,
        userId: input.actorId,
        event: input.event,
        description: input.description,
        metadata: input.metadata ?? null,
      });
    });

    return this.requireHydrated(id);
  }

  async simulateTrigger(automationId: string, triggerId: string, status: "SENT" | "FAILED", actorId: string): Promise<AutomationRecord> {
    await this.db.transaction(async (tx) => {
      const [automation] = await tx.select({ lineId: automations.lineId, name: automations.name })
        .from(automations).where(eq(automations.id, automationId)).limit(1);
      if (!automation) throw new AppError(404, "AUTOMATION_NOT_FOUND", "Automatización no encontrada");

      const [updated] = await tx.update(triggers).set({ status, updatedAt: new Date() }).where(and(
        eq(triggers.id, triggerId),
        eq(triggers.automationId, automationId),
        eq(triggers.status, "PENDING"),
      )).returning({ id: triggers.id });
      if (!updated) throw new AppError(409, "TRIGGER_NOT_PENDING", "El disparo no existe o ya no está pendiente");

      await tx.update(automations).set({ updatedAt: new Date() }).where(eq(automations.id, automationId));
      await tx.insert(eventLogs).values({
        lineId: automation.lineId,
        automationId,
        userId: actorId,
        event: status === "SENT" ? "TRIGGER_SIMULATED_SENT" : "TRIGGER_SIMULATED_FAILED",
        description: `El disparo se marcó como ${status === "SENT" ? "enviado" : "fallido"} en simulación. No se envió ningún mensaje real.`,
        metadata: { triggerId },
      });
    });

    return this.requireHydrated(automationId);
  }

  async listEvents(lineId: string): Promise<EventLogRecord[]> {
    const rows = await this.db.select().from(eventLogs).where(eq(eventLogs.lineId, lineId)).orderBy(desc(eventLogs.createdAt));
    return rows.map(mapEvent);
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const [user] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);
    return user ?? null;
  }

  async createSession(input: CreateSessionInput): Promise<void> {
    await this.db.insert(sessions).values(input);
  }

  async getSessionPrincipal(tokenHash: string, now: Date): Promise<SessionPrincipal | null> {
    const [row] = await this.db.select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      userId: users.id,
      email: users.email,
      name: users.name,
    }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(and(
      eq(sessions.tokenHash, tokenHash),
      isNull(sessions.revokedAt),
      gt(sessions.expiresAt, now),
      eq(users.active, true),
    )).limit(1);
    if (!row) return null;

    const access = await this.db.select({ lineId: userLines.lineId, role: userLines.role })
      .from(userLines).where(eq(userLines.userId, row.userId));
    return {
      sessionId: row.sessionId,
      expiresAt: row.expiresAt,
      user: { id: row.userId, email: row.email, name: row.name, lineAccess: access },
    };
  }

  async touchSession(sessionId: string, now: Date): Promise<void> {
    await this.db.update(sessions).set({ lastUsedAt: now }).where(eq(sessions.id, sessionId));
  }

  async revokeSession(tokenHash: string, now: Date): Promise<void> {
    await this.db.update(sessions).set({ revokedAt: now }).where(and(
      eq(sessions.tokenHash, tokenHash),
      isNull(sessions.revokedAt),
    ));
  }

  private async hydrateAutomation(row: AutomationRow): Promise<AutomationRecord> {
    const [groupRows, triggerRows] = await Promise.all([
      this.db.select({ groupId: automationGroups.groupId }).from(automationGroups)
        .where(eq(automationGroups.automationId, row.id)).orderBy(asc(automationGroups.createdAt)),
      this.db.select().from(triggers).where(eq(triggers.automationId, row.id)).orderBy(asc(triggers.scheduledAt)),
    ]);
    const result = mapAutomation(row, groupRows.map(({ groupId }) => groupId), triggerRows);
    if ((row.pilotTarget || row.multiPilot) && triggerRows.length) {
      const attempts = await this.db.select({
        triggerId: deliveryAttempts.triggerId, groupId: deliveryAttempts.groupId, status: deliveryAttempts.status,
        errorCode: deliveryAttempts.errorCode, actionId: deliveryAttempts.providerJobId,
      }).from(deliveryAttempts).where(and(eq(deliveryAttempts.provider, "FUNNELCHAT"),
        inArray(deliveryAttempts.triggerId, triggerRows.map(({ id }) => id))));
      for (const trigger of result.triggers) {
        const matches = attempts.filter((attempt) => attempt.triggerId === trigger.id);
        if (row.multiPilot) trigger.deliveries = matches.flatMap(({ groupId, status, errorCode, actionId }) =>
          groupId ? [{ groupId, status, errorCode, actionId }] : []);
        else trigger.delivery = matches[0];
      }
    }
    return result;
  }

  private async requireHydrated(id: string): Promise<AutomationRecord> {
    const automation = await this.getAutomation(id);
    if (!automation) throw new AppError(500, "PERSISTENCE_ERROR", "La automatización guardada no se pudo recuperar");
    return automation;
  }

  private rethrowDatabaseError(error: unknown): never {
    if (error instanceof AppError) throw error;
    if (isPgUniqueViolation(error)) {
      throw new AppError(409, "DUPLICATE_VALUE", "Ya existe un registro con esos datos");
    }
    throw error;
  }
}
