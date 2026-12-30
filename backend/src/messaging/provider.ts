import type { GroupRecord, MessagingConnectionRecord } from "../domain/types.js";

export const DELIVERY_SUBMISSION_STATUSES = ["ACCEPTED", "PENDING", "COMPLETED", "FAILED"] as const;
export type DeliverySubmissionStatus = (typeof DELIVERY_SUBMISSION_STATUSES)[number];

export interface SendMessageInput {
  lineId: string;
  automationId: string;
  triggerId: string;
  idempotencyKey: string;
  messagingConnection: MessagingConnectionRecord | null;
  groups: GroupRecord[];
  content: string;
  attachmentMetadata: Record<string, unknown> | null;
}

export interface SendMessageResult {
  retryAfterMs?: number;
  status: DeliverySubmissionStatus;
  providerResourceId?: string;
  providerJobId?: string;
  rawProviderStatus?: string;
  errorCode?: string;
  metadata?: Record<string, unknown>;
}

export interface MessagingProvider {
  readonly provider: string;
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>;
}

export function createDeliveryIdempotencyKey(triggerId: string, provider: string, attempt: number): string {
  return `trigger:${triggerId}:provider:${provider.toLowerCase()}:attempt:${attempt}`;
}
