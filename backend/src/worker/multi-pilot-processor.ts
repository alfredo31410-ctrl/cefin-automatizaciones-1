import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { AppDatabaseClient } from "../db/client.js";
import { automations, deliveryAttempts, eventLogs, pilotDeviceLimits, triggers } from "../db/schema.js";
import type { DeliveryStatus, PilotTarget } from "../domain/types.js";
import { createFunnelchatDeliveryClient, FunnelchatMessagingProvider } from "../messaging/funnelchat/messaging-provider.js";
import type { PilotDeliveryConfig } from "../messaging/funnelchat/pilot-config.js";
import { requireCurrentPilotTarget } from "../messaging/funnelchat/pilot-repository.js";
import type { SendMessageResult } from "../messaging/provider.js";
import type { WorkerLogger } from "./logger.js";
import { PostgresWorkerRepository } from "./postgres-worker-repository.js";

const CLAIM_LEASE_MS = 60_000;
const ACTION_DEADLINE_MS = 300_000;
const QUERY_INTERVAL_MS = 15_000;
const OPEN: DeliveryStatus[] = ["CREATED", "SUBMITTING", "ACCEPTED", "PENDING"];
const ACTIVE = ["ACTIVE", "SCHEDULED"] as const;
type Attempt = typeof deliveryAttempts.$inferSelect;
type Selected = { row: Attempt; lineId: string; automationId: string; content: string };
type Destination = Selected & { row: Attempt & { target: PilotTarget; triggerId: string } };

function isDestination(job: Selected): job is Destination {
  return !!job.row.target && !!job.row.triggerId && job.row.groupId === job.row.target.groupId &&
    job.lineId === job.row.target.lineId && job.row.messagingConnectionId === job.row.target.connectionId;
}

export function createMultiPilotProcessor(
  db: AppDatabaseClient, config: PilotDeliveryConfig, logger: WorkerLogger,
  client = createFunnelchatDeliveryClient, clock = () => new Date(),
) {
  const contextRepository = new PostgresWorkerRepository(db);

  async function claim(now: Date) {
    return db.transaction(async (tx) => {
      const jobs = await tx.select({
        row: deliveryAttempts, lineId: automations.lineId, automationId: automations.id, content: triggers.content,
      }).from(deliveryAttempts).innerJoin(triggers, eq(triggers.id, deliveryAttempts.triggerId))
        .innerJoin(automations, eq(automations.id, triggers.automationId))
        .where(and(eq(automations.multiPilot, true), inArray(automations.status, ACTIVE),
          inArray(triggers.status, ["PENDING", "PROCESSING"]), lte(triggers.scheduledAt, now),
          eq(deliveryAttempts.status, "CREATED"), isNotNull(deliveryAttempts.groupId),
          sql`not exists (select 1 from ${pilotDeviceLimits} where ${pilotDeviceLimits.deviceId} = ${deliveryAttempts.target}->>'deviceId' and ${pilotDeviceLimits.nextAt} > ${now.toISOString()}::timestamptz)`))
        .orderBy(asc(triggers.scheduledAt), asc(triggers.id), asc(deliveryAttempts.id))
        .limit(1).for("update", { of: automations, skipLocked: true });
      const job = jobs[0];
      if (!job) return null;
      const lease = new Date(now.getTime() + CLAIM_LEASE_MS);
      const device = job.row.target?.deviceId;
      if (device) {
        const [reservation] = await tx.insert(pilotDeviceLimits).values({ deviceId: device, nextAt: lease })
          .onConflictDoUpdate({
            target: pilotDeviceLimits.deviceId, set: { nextAt: lease },
            setWhere: lte(pilotDeviceLimits.nextAt, now),
          }).returning();
        if (!reservation) return null;
      }
      const [updated] = await tx.update(deliveryAttempts).set({ status: "SUBMITTING", updatedAt: now })
        .where(and(eq(deliveryAttempts.id, job.row.id), eq(deliveryAttempts.status, "CREATED"))).returning();
      if (!updated || !updated.triggerId) throw new Error("MULTI_PILOT_CLAIM_INVALID");
      await tx.update(triggers).set({ status: "PROCESSING", updatedAt: now }).where(eq(triggers.id, updated.triggerId));
      return { job: { ...job, row: updated }, lease, device };
    });
  }

  async function takeCheck(now: Date) {
    return db.transaction(async (tx) => {
      const due = new Date(now.getTime() - QUERY_INTERVAL_MS);
      const deadline = new Date(now.getTime() - ACTION_DEADLINE_MS);
      const [job] = await tx.select({ row: deliveryAttempts, lineId: automations.lineId, automationId: automations.id, content: triggers.content })
        .from(deliveryAttempts).innerJoin(triggers, eq(triggers.id, deliveryAttempts.triggerId))
        .innerJoin(automations, eq(automations.id, triggers.automationId))
        .where(and(eq(automations.multiPilot, true), isNotNull(deliveryAttempts.groupId),
          or(and(eq(deliveryAttempts.status, "SUBMITTING"), lte(deliveryAttempts.updatedAt, deadline)),
            and(inArray(deliveryAttempts.status, ["ACCEPTED", "PENDING"]), lte(deliveryAttempts.updatedAt, due))),
          or(isNull(deliveryAttempts.lastCheckedAt), lte(deliveryAttempts.lastCheckedAt, due))))
        .orderBy(sql`${deliveryAttempts.lastCheckedAt} asc nulls first`, asc(deliveryAttempts.createdAt))
        .limit(1).for("update", { of: deliveryAttempts, skipLocked: true });
      if (job) await tx.update(deliveryAttempts).set({ lastCheckedAt: now }).where(eq(deliveryAttempts.id, job.row.id));
      return job;
    });
  }

  async function record(job: Selected, result: SendMessageResult, now: Date, checked: boolean) {
    await db.transaction(async (tx) => {
      const [automation] = await tx.select({ status: automations.status }).from(automations)
        .where(eq(automations.id, job.automationId)).for("update");
      const status = result.status;
      const terminal = status === "COMPLETED" || status === "FAILED";
      const [attempt] = await tx.update(deliveryAttempts).set({
        status, providerJobId: result.providerJobId, providerResourceId: result.providerResourceId,
        rawProviderStatus: result.rawProviderStatus, errorCode: result.errorCode,
        metadata: result.metadata, updatedAt: now, lastCheckedAt: now,
        ...(status === "ACCEPTED" ? { acceptedAt: now } : {}),
        ...(terminal ? { completedAt: now } : {}),
      }).where(and(eq(deliveryAttempts.id, job.row.id), eq(deliveryAttempts.status, job.row.status),
        checked ? eq(deliveryAttempts.lastCheckedAt, job.row.lastCheckedAt ?? now) : undefined)).returning();
      if (!attempt?.triggerId) return;
      if (terminal || status === "ACCEPTED" || status !== job.row.status) {
        await tx.insert(eventLogs).values({
          lineId: job.lineId, automationId: job.automationId, event: "PILOT_DESTINATION_" + status,
          description: "Se actualizó el estado de una entrega del piloto.",
          metadata: { triggerId: attempt.triggerId, groupId: attempt.groupId, attemptId: attempt.id, actionId: attempt.providerJobId, errorCode: attempt.errorCode },
        });
      }
      if (!terminal) return;
      const states = await tx.select({ status: deliveryAttempts.status }).from(deliveryAttempts)
        .where(eq(deliveryAttempts.triggerId, attempt.triggerId));
      if (states.some(({ status }) => OPEN.includes(status))) return;
      const triggerStatus = states.some(({ status }) => status === "FAILED") ? "FAILED"
        : states.some(({ status }) => status === "COMPLETED") ? "SENT" : "CANCELLED";
      await tx.update(triggers).set({ status: triggerStatus, updatedAt: now }).where(eq(triggers.id, attempt.triggerId));
      if (automation.status === "CANCELLED") return;
      const all = await tx.select({ status: triggers.status }).from(triggers).where(eq(triggers.automationId, job.automationId));
      if (!all.some(({ status }) => status === "PENDING" || status === "PROCESSING")) {
        await tx.update(automations).set({
          status: all.some(({ status }) => status === "FAILED") ? "ERROR" : "COMPLETED",
          finishedAt: now, updatedAt: now, resumeStatus: null,
        }).where(eq(automations.id, job.automationId));
      }
    });
  }

  async function deliver(job: Selected, lease: Date): Promise<SendMessageResult> {
    const failed = (errorCode: string): SendMessageResult => ({ status: "FAILED", errorCode });
    if (!isDestination(job)) return failed("PILOT_DESTINATION_INVALID");
    const { target, triggerId } = job.row;
    const key = config.keyFor(target);
    if (!key) return failed("PILOT_CONNECTION_NOT_CONFIGURED");
    try { await requireCurrentPilotTarget(db, target); } catch { return failed("PILOT_GROUP_NOT_CONFIRMED"); }
    const context = await contextRepository.getDeliveryContext(triggerId, target.groupId);
    if (!context) return failed("PILOT_DESTINATION_INVALID");
    const provider = new FunnelchatMessagingProvider(client(key), { ...target, triggerId, text: job.content });
    return provider.sendMessage({
      lineId: job.lineId, automationId: job.automationId, triggerId, idempotencyKey: job.row.idempotencyKey,
      messagingConnection: context.messagingConnection, groups: context.groups, content: job.content,
      attachmentMetadata: context.trigger.attachmentMetadata,
    }, () => clock().getTime() + 12_000 < lease.getTime());
  }

  async function reconcile(now: Date) {
    const job = await takeCheck(now);
    if (!job) return;
    const checkedJob = { ...job, row: { ...job.row, lastCheckedAt: now } };
    const remaining = (job.row.acceptedAt ?? job.row.updatedAt).getTime() + ACTION_DEADLINE_MS - now.getTime();
    if (!job.row.providerJobId || remaining <= 0) {
      await record(checkedJob, {
        status: "FAILED", errorCode: job.row.providerJobId ? "FUNNELCHAT_ACTION_TIMEOUT" : "FUNNELCHAT_SUBMISSION_OUTCOME_UNKNOWN",
      }, clock(), true);
      return;
    }
    if (!isDestination(job)) return;
    const key = config.keyFor(job.row.target);
    if (!key) return;
    const provider = new FunnelchatMessagingProvider(client(key), { ...job.row.target, triggerId: job.row.triggerId, text: "" });
    const result = await provider.checkAction(job.row.providerJobId, Math.min(12_000, remaining));
    if (result.status !== "PENDING" || (result.rawProviderStatus && result.rawProviderStatus !== job.row.rawProviderStatus)) {
      await record(checkedJob, result, clock(), true);
    }
  }

  return {
    async runOnce(batchSize: number) {
      if (!config.enabled) return;
      await reconcile(clock());
      for (let index = 0; index < batchSize; index++) {
        const claimed = await claim(clock());
        if (!claimed) break;
        let result: SendMessageResult;
        try { result = await deliver(claimed.job, claimed.lease); }
        catch { result = { status: "FAILED", errorCode: "FUNNELCHAT_SUBMISSION_OUTCOME_UNKNOWN" }; }
        const ended = clock();
        await record(claimed.job, result, ended, false);
        if (claimed.device) {
          const cooldown = Math.max(config.deviceIntervalMs, result.retryAfterMs ?? 0);
          await db.update(pilotDeviceLimits).set({ nextAt: new Date(ended.getTime() + cooldown) })
            .where(and(eq(pilotDeviceLimits.deviceId, claimed.device), eq(pilotDeviceLimits.nextAt, claimed.lease)));
        }
        logger.info("pilot_destination_result", { attemptId: claimed.job.row.id, status: result.status, errorCode: result.errorCode });
      }
    },
  };
}
