import type { MessagingProvider } from "../messaging/provider.js";
import { createDeliveryIdempotencyKey } from "../messaging/provider.js";
import { safeErrorKind, type WorkerLogger } from "./logger.js";
import type { ClaimedTrigger, DeliveryContext, WorkerRepository } from "./types.js";

const PROCESSABLE_AUTOMATION_STATUSES = new Set(["ACTIVE", "SCHEDULED"]);

export interface ProcessingSummary {
  claimed: number;
  sent: number;
  pending: number;
  failed: number;
}

class DeliveryValidationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "DeliveryValidationError";
  }
}

export class TriggerProcessor {
  constructor(
    private readonly repository: WorkerRepository,
    private readonly provider: MessagingProvider,
    private readonly logger: WorkerLogger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async runOnce(batchSize: number): Promise<ProcessingSummary> {
    const claimed = await this.repository.claimDueTriggers(batchSize, this.now());
    const summary: ProcessingSummary = { claimed: claimed.length, sent: 0, pending: 0, failed: 0 };

    for (const trigger of claimed) {
      const result = await this.processTrigger(trigger);
      summary[result] += 1;
    }

    return summary;
  }

  private async processTrigger(claimed: ClaimedTrigger): Promise<"sent" | "pending" | "failed"> {
    this.logger.info("trigger_claimed", { triggerId: claimed.id, automationId: claimed.automationId });
    let attemptId: string | undefined;
    try {
      const context = await this.repository.getDeliveryContext(claimed.id);
      if (!context) throw new DeliveryValidationError("DELIVERY_CONTEXT_MISSING");
      this.assertContext(context);

      const attemptNumber = 1;
      const idempotencyKey = createDeliveryIdempotencyKey(claimed.id, this.provider.provider, attemptNumber);
      const attempt = await this.repository.ensureDeliveryAttempt({
        triggerId: claimed.id,
        provider: this.provider.provider,
        messagingConnectionId: context.messagingConnection?.id ?? null,
        attempt: attemptNumber,
        idempotencyKey,
        createdAt: this.now(),
      });
      attemptId = attempt.id;

      if (attempt.status !== "CREATED") {
        this.logger.info("delivery_already_registered", {
          triggerId: claimed.id,
          deliveryAttemptId: attempt.id,
          status: attempt.status,
        });
        return attempt.status === "COMPLETED" ? "sent" : attempt.status === "FAILED" ? "failed" : "pending";
      }
      if (!await this.repository.beginDeliveryAttempt(attempt.id, this.now())) return "pending";

      const result = await this.provider.sendMessage({
        lineId: context.automation.lineId,
        automationId: context.automation.id,
        triggerId: context.trigger.id,
        idempotencyKey,
        messagingConnection: context.messagingConnection,
        groups: context.groups,
        content: context.trigger.content,
        attachmentMetadata: context.trigger.attachmentMetadata,
      });

      const update = {
        providerResourceId: result.providerResourceId,
        providerJobId: result.providerJobId,
        rawProviderStatus: result.rawProviderStatus,
        errorCode: result.errorCode,
        metadata: result.metadata,
      };
      if (result.status === "ACCEPTED" || result.status === "PENDING") {
        await this.repository.recordDeliveryPending(attempt.id, result.status, update, this.now());
        this.logger.info("delivery_pending", {
          triggerId: claimed.id,
          deliveryAttemptId: attempt.id,
          status: result.status,
        });
        return "pending";
      }
      if (result.status === "FAILED") {
        await this.repository.failDelivery(attempt.id, claimed.id, {
          ...update,
          errorCode: result.errorCode ?? "PROVIDER_REJECTED",
        }, this.now());
        return "failed";
      }

      const completed = await this.repository.completeDelivery(attempt.id, claimed.id, update, this.now());
      if (!completed) throw new DeliveryValidationError("TRIGGER_NOT_PROCESSING");
      this.logger.info("delivery_completed", { triggerId: claimed.id, deliveryAttemptId: attempt.id });
      return "sent";
    } catch (error) {
      const failureCode = error instanceof DeliveryValidationError ? error.code : "DELIVERY_FAILED";
      try {
        if (attemptId) {
          await this.repository.failDelivery(attemptId, claimed.id, { errorCode: failureCode }, this.now());
        } else {
          await this.repository.failClaimedTrigger(claimed.id, failureCode, this.now());
        }
      } catch (finalizationError) {
        this.logger.error("trigger_failure_persistence_failed", {
          triggerId: claimed.id,
          errorKind: safeErrorKind(finalizationError),
        });
      }
      this.logger.error("trigger_failed", {
        triggerId: claimed.id,
        automationId: claimed.automationId,
        failureCode,
        errorKind: safeErrorKind(error),
      });
      return "failed";
    }
  }

  private assertContext(context: DeliveryContext): void {
    if (context.trigger.status !== "PROCESSING") {
      throw new DeliveryValidationError("TRIGGER_NOT_PROCESSING");
    }
    if (!PROCESSABLE_AUTOMATION_STATUSES.has(context.automation.status)) {
      throw new DeliveryValidationError("AUTOMATION_NOT_PROCESSABLE");
    }
    if (context.groups.length === 0) {
      throw new DeliveryValidationError("NO_VALID_GROUPS");
    }
    if (context.groups.some((group) => group.lineId !== context.automation.lineId)) {
      throw new DeliveryValidationError("CROSS_LINE_GROUP");
    }
    if (context.groups.some((group) => !group.active)) {
      throw new DeliveryValidationError("INACTIVE_GROUP");
    }
  }
}
