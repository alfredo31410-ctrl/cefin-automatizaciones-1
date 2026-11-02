import { and, asc, eq, inArray, lte } from "drizzle-orm";
import type { AppDatabaseClient } from "../db/client.js";
import {
  automationGroups,
  automations,
  deliveryAttempts,
  eventLogs,
  groups,
  messagingConnections,
  triggers,
} from "../db/schema.js";
import type { DeliveryAttemptRecord, GroupRecord, MessagingConnectionRecord } from "../domain/types.js";
import type { DeliveryResultUpdate, EnsureDeliveryAttemptInput } from "../messaging/types.js";
import type { ClaimedTrigger, DeliveryContext, WorkerRepository } from "./types.js";

const PROCESSABLE_AUTOMATION_STATUSES = ["SCHEDULED", "ACTIVE"] as const;

function mapGroup(row: typeof groups.$inferSelect): GroupRecord {
  return row;
}

function mapConnection(row: typeof messagingConnections.$inferSelect): MessagingConnectionRecord {
  return {
    ...row,
    externalAccountId: row.externalAccountId ?? null,
    externalDeviceId: row.externalDeviceId ?? null,
    credentialReference: row.credentialReference ?? null,
    metadata: row.metadata ?? null,
  };
}

function mapAttempt(row: typeof deliveryAttempts.$inferSelect): DeliveryAttemptRecord {
  return {
    ...row,
    triggerId: row.triggerId ?? null,
    messagingConnectionId: row.messagingConnectionId ?? null,
    providerResourceId: row.providerResourceId ?? null,
    providerJobId: row.providerJobId ?? null,
    rawProviderStatus: row.rawProviderStatus ?? null,
    errorCode: row.errorCode ?? null,
    errorMessage: row.errorMessage ?? null,
    metadata: row.metadata ?? null,
    acceptedAt: row.acceptedAt ?? null,
    completedAt: row.completedAt ?? null,
    lastCheckedAt: row.lastCheckedAt ?? null,
  };
}

export class PostgresWorkerRepository implements WorkerRepository {
  constructor(private readonly db: AppDatabaseClient) {}

  async claimDueTriggers(limit: number, now: Date): Promise<ClaimedTrigger[]> {
    return this.db.transaction(async (tx) => {
      const candidates = await tx.select({
        id: triggers.id,
        automationId: triggers.automationId,
        lineId: automations.lineId,
        scheduledAt: triggers.scheduledAt,
      }).from(triggers).innerJoin(automations, eq(automations.id, triggers.automationId)).where(and(
        eq(triggers.status, "PENDING"),
        lte(triggers.scheduledAt, now),
        inArray(automations.status, PROCESSABLE_AUTOMATION_STATUSES),
      )).orderBy(asc(triggers.scheduledAt), asc(triggers.id)).limit(limit).for("update", {
        of: triggers,
        skipLocked: true,
      });

      if (candidates.length === 0) return [];

      const ids = candidates.map(({ id }) => id);
      const claimed = await tx.update(triggers).set({ status: "PROCESSING", updatedAt: now }).where(and(
        inArray(triggers.id, ids),
        eq(triggers.status, "PENDING"),
      )).returning({ id: triggers.id, automationId: triggers.automationId, scheduledAt: triggers.scheduledAt });

      const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
      await tx.insert(eventLogs).values(claimed.map((trigger) => {
        const candidate = candidateById.get(trigger.id);
        if (!candidate) throw new Error("CLAIM_CONTEXT_MISSING");
        return {
          lineId: candidate.lineId,
          automationId: trigger.automationId,
          event: "TRIGGER_CLAIMED",
          description: "El Worker reclamó el disparo para procesamiento.",
          metadata: { triggerId: trigger.id, scheduledAt: trigger.scheduledAt.toISOString() },
          createdAt: now,
        };
      }));

      return claimed;
    });
  }

  async getDeliveryContext(triggerId: string): Promise<DeliveryContext | null> {
    const [row] = await this.db.select({
      triggerId: triggers.id,
      automationId: triggers.automationId,
      content: triggers.content,
      scheduledAt: triggers.scheduledAt,
      triggerStatus: triggers.status,
      attachmentMetadata: triggers.attachmentMetadata,
      lineId: automations.lineId,
      automationStatus: automations.status,
    }).from(triggers).innerJoin(automations, eq(automations.id, triggers.automationId))
      .where(eq(triggers.id, triggerId)).limit(1);
    if (!row) return null;

    const groupRows = await this.db.select({ group: groups }).from(automationGroups)
      .innerJoin(groups, eq(groups.id, automationGroups.groupId))
      .where(eq(automationGroups.automationId, row.automationId))
      .orderBy(asc(automationGroups.createdAt));

    const connectionIds = new Set(groupRows.map(({ group }) => group.messagingConnectionId).filter((id): id is string => id !== null));
    let messagingConnection: MessagingConnectionRecord | null = null;
    if (connectionIds.size === 1) {
      const connectionId = connectionIds.values().next().value;
      if (connectionId) {
        const [connection] = await this.db.select().from(messagingConnections)
          .where(eq(messagingConnections.id, connectionId)).limit(1);
        if (connection) messagingConnection = mapConnection(connection);
      }
    }

    return {
      trigger: {
        id: row.triggerId,
        automationId: row.automationId,
        content: row.content,
        scheduledAt: row.scheduledAt,
        status: row.triggerStatus,
        attachmentMetadata: row.attachmentMetadata ?? null,
      },
      automation: { id: row.automationId, lineId: row.lineId, status: row.automationStatus },
      messagingConnection,
      groups: groupRows.map(({ group }) => mapGroup(group)),
    };
  }

  async ensureDeliveryAttempt(input: EnsureDeliveryAttemptInput): Promise<DeliveryAttemptRecord> {
    return this.db.transaction(async (tx) => {
      const [created] = await tx.insert(deliveryAttempts).values({
        triggerId: input.triggerId,
        provider: input.provider,
        messagingConnectionId: input.messagingConnectionId,
        attempt: input.attempt,
        idempotencyKey: input.idempotencyKey,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      }).onConflictDoNothing({ target: deliveryAttempts.idempotencyKey }).returning();

      if (created) {
        const [context] = await tx.select({
          lineId: automations.lineId,
          automationId: automations.id,
        }).from(triggers).innerJoin(automations, eq(automations.id, triggers.automationId))
          .where(eq(triggers.id, input.triggerId)).limit(1);
        if (!context) throw new Error("DELIVERY_CONTEXT_MISSING");
        await tx.insert(eventLogs).values({
          lineId: context.lineId,
          automationId: context.automationId,
          event: "DELIVERY_CREATED",
          description: "Se creó un intento lógico de entrega.",
          metadata: {
            triggerId: input.triggerId,
            deliveryAttemptId: created.id,
            provider: input.provider,
            attempt: input.attempt,
          },
          createdAt: input.createdAt,
        });
        return mapAttempt(created);
      }

      const [existing] = await tx.select().from(deliveryAttempts)
        .where(eq(deliveryAttempts.idempotencyKey, input.idempotencyKey)).limit(1);
      if (!existing) throw new Error("DELIVERY_ATTEMPT_LOOKUP_FAILED");
      return mapAttempt(existing);
    });
  }

  async beginDeliveryAttempt(attemptId: string, startedAt: Date): Promise<boolean> {
    const [updated] = await this.db.update(deliveryAttempts).set({
      status: "SUBMITTING",
      updatedAt: startedAt,
    }).where(and(
      eq(deliveryAttempts.id, attemptId),
      eq(deliveryAttempts.status, "CREATED"),
    )).returning({ id: deliveryAttempts.id });
    return Boolean(updated);
  }

  async recordDeliveryPending(
    attemptId: string,
    status: "ACCEPTED" | "PENDING",
    update: DeliveryResultUpdate,
    recordedAt: Date,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [attempt] = await tx.update(deliveryAttempts).set({
        status,
        providerResourceId: update.providerResourceId,
        providerJobId: update.providerJobId,
        rawProviderStatus: update.rawProviderStatus,
        errorCode: update.errorCode,
        metadata: update.metadata,
        ...(status === "ACCEPTED" ? { acceptedAt: recordedAt } : {}),
        lastCheckedAt: recordedAt,
        updatedAt: recordedAt,
      }).where(and(
        eq(deliveryAttempts.id, attemptId),
        inArray(deliveryAttempts.status, ["SUBMITTING", "ACCEPTED", "PENDING"]),
      )).returning({ triggerId: deliveryAttempts.triggerId });
      if (!attempt?.triggerId) throw new Error("DELIVERY_TRIGGER_MISSING");
      await this.insertDeliveryEvent(tx, attempt.triggerId, {
        event: status === "ACCEPTED" ? "DELIVERY_ACCEPTED" : "DELIVERY_PENDING",
        description: status === "ACCEPTED"
          ? "El provider aceptó la operación de entrega."
          : "La operación de entrega continúa pendiente en el provider.",
        attemptId,
        update,
        createdAt: recordedAt,
      });
    });
  }

  async completeDelivery(
    attemptId: string,
    triggerId: string,
    update: DeliveryResultUpdate,
    completedAt: Date,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [updatedTrigger] = await tx.update(triggers).set({ status: "SENT", updatedAt: completedAt }).where(and(
        eq(triggers.id, triggerId),
        eq(triggers.status, "PROCESSING"),
      )).returning({ id: triggers.id });
      if (!updatedTrigger) return false;

      const [updatedAttempt] = await tx.update(deliveryAttempts).set({
        status: "COMPLETED",
        providerResourceId: update.providerResourceId,
        providerJobId: update.providerJobId,
        rawProviderStatus: update.rawProviderStatus,
        metadata: update.metadata,
        completedAt,
        lastCheckedAt: completedAt,
        updatedAt: completedAt,
      }).where(and(
        eq(deliveryAttempts.id, attemptId),
        eq(deliveryAttempts.triggerId, triggerId),
        inArray(deliveryAttempts.status, ["SUBMITTING", "ACCEPTED", "PENDING"]),
      )).returning({ id: deliveryAttempts.id });
      if (!updatedAttempt) throw new Error("DELIVERY_ATTEMPT_NOT_PROCESSABLE");
      await this.insertDeliveryEvent(tx, triggerId, {
        event: "DELIVERY_COMPLETED",
        description: "La operación de entrega fue completada por el provider activo.",
        attemptId,
        update,
        createdAt: completedAt,
      });
      return true;
    });
  }

  async failDelivery(
    attemptId: string,
    triggerId: string,
    update: DeliveryResultUpdate,
    completedAt: Date,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [updatedTrigger] = await tx.update(triggers).set({ status: "FAILED", updatedAt: completedAt }).where(and(
        eq(triggers.id, triggerId),
        eq(triggers.status, "PROCESSING"),
      )).returning({ id: triggers.id });
      if (!updatedTrigger) return false;

      const [updatedAttempt] = await tx.update(deliveryAttempts).set({
        status: "FAILED",
        providerResourceId: update.providerResourceId,
        providerJobId: update.providerJobId,
        rawProviderStatus: update.rawProviderStatus,
        errorCode: update.errorCode ?? "DELIVERY_FAILED",
        errorMessage: update.errorMessage,
        metadata: update.metadata,
        completedAt,
        lastCheckedAt: completedAt,
        updatedAt: completedAt,
      }).where(and(
        eq(deliveryAttempts.id, attemptId),
        eq(deliveryAttempts.triggerId, triggerId),
        inArray(deliveryAttempts.status, ["CREATED", "SUBMITTING", "ACCEPTED", "PENDING"]),
      )).returning({ id: deliveryAttempts.id });
      if (!updatedAttempt) throw new Error("DELIVERY_ATTEMPT_NOT_PROCESSABLE");
      await this.insertDeliveryEvent(tx, triggerId, {
        event: "DELIVERY_FAILED",
        description: "La operación de entrega falló de forma controlada.",
        attemptId,
        update,
        createdAt: completedAt,
      });
      return true;
    });
  }

  async failClaimedTrigger(triggerId: string, failureCode: string, completedAt: Date): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [updated] = await tx.update(triggers).set({ status: "FAILED", updatedAt: completedAt }).where(and(
        eq(triggers.id, triggerId),
        eq(triggers.status, "PROCESSING"),
      )).returning({ id: triggers.id });
      if (!updated) return false;
      await this.insertDeliveryEvent(tx, triggerId, {
        event: "DELIVERY_FAILED",
        description: "El disparo no pudo preparar una operación de entrega válida.",
        attemptId: "unavailable",
        update: { errorCode: failureCode },
        createdAt: completedAt,
      });
      return true;
    });
  }

  private async insertDeliveryEvent(
    tx: Parameters<Parameters<AppDatabaseClient["transaction"]>[0]>[0],
    triggerId: string,
    input: {
      event: string;
      description: string;
      attemptId: string;
      update: DeliveryResultUpdate;
      createdAt: Date;
    },
  ): Promise<void> {
    const [context] = await tx.select({ lineId: automations.lineId, automationId: automations.id })
      .from(triggers).innerJoin(automations, eq(automations.id, triggers.automationId))
      .where(eq(triggers.id, triggerId)).limit(1);
    if (!context) throw new Error("AUTOMATION_CONTEXT_MISSING");
    await tx.insert(eventLogs).values({
      lineId: context.lineId,
      automationId: context.automationId,
      event: input.event,
      description: input.description,
      metadata: {
        triggerId,
        deliveryAttemptId: input.attemptId,
        providerResourceId: input.update.providerResourceId,
        providerJobId: input.update.providerJobId,
        rawProviderStatus: input.update.rawProviderStatus,
        errorCode: input.update.errorCode,
      },
      createdAt: input.createdAt,
    });
  }
}
