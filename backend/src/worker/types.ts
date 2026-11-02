import type {
  AutomationStatus,
  DeliveryAttemptRecord,
  GroupRecord,
  MessagingConnectionRecord,
  TriggerStatus,
} from "../domain/types.js";
import type { DeliveryResultUpdate, EnsureDeliveryAttemptInput } from "../messaging/types.js";

export interface ClaimedTrigger {
  id: string;
  automationId: string;
  scheduledAt: Date;
}

export interface DeliveryContext {
  trigger: {
    id: string;
    automationId: string;
    content: string;
    scheduledAt: Date;
    status: TriggerStatus;
    attachmentMetadata: Record<string, unknown> | null;
  };
  automation: {
    id: string;
    lineId: string;
    status: AutomationStatus;
  };
  messagingConnection: MessagingConnectionRecord | null;
  groups: GroupRecord[];
}

export interface WorkerRepository {
  claimDueTriggers(limit: number, now: Date): Promise<ClaimedTrigger[]>;
  getDeliveryContext(triggerId: string): Promise<DeliveryContext | null>;
  ensureDeliveryAttempt(input: EnsureDeliveryAttemptInput): Promise<DeliveryAttemptRecord>;
  beginDeliveryAttempt(attemptId: string, startedAt: Date): Promise<boolean>;
  recordDeliveryPending(
    attemptId: string,
    status: "ACCEPTED" | "PENDING",
    update: DeliveryResultUpdate,
    recordedAt: Date,
  ): Promise<void>;
  completeDelivery(
    attemptId: string,
    triggerId: string,
    update: DeliveryResultUpdate,
    completedAt: Date,
  ): Promise<boolean>;
  failDelivery(
    attemptId: string,
    triggerId: string,
    update: DeliveryResultUpdate,
    completedAt: Date,
  ): Promise<boolean>;
  failClaimedTrigger(triggerId: string, failureCode: string, completedAt: Date): Promise<boolean>;
}
