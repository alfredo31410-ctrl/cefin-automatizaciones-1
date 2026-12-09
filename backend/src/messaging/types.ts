import type {
  DeliveryAttemptRecord,
  MessagingConnectionRecord,
  MessagingConnectionStatus,
  MessagingConnectionType,
} from "../domain/types.js";

export interface CreateMessagingConnectionInput {
  lineId: string;
  provider?: string;
  externalAccountId?: string | null;
  externalDeviceId?: string | null;
  connectionType: MessagingConnectionType;
  status?: MessagingConnectionStatus;
  credentialReference?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface FunnelchatGroupSnapshot {
  id: string | number | null;
  uid: string;
  name: string;
  deviceId: string | number | null;
  type: string | null;
  status: string | number | null;
  isApi: boolean;
  origin: string | number | null;
  metadata?: Record<string, unknown>;
}

export interface GroupSyncSummary {
  created: number;
  updated: number;
  stale: number;
  total: number;
}

export interface MessagingRepository {
  createConnection(input: CreateMessagingConnectionInput): Promise<MessagingConnectionRecord>;
  getConnection(id: string): Promise<MessagingConnectionRecord | null>;
  listConnections(lineId: string): Promise<MessagingConnectionRecord[]>;
  syncFunnelchatGroups(
    connection: MessagingConnectionRecord,
    groups: FunnelchatGroupSnapshot[],
    syncedAt: Date,
  ): Promise<GroupSyncSummary>;
}

export interface EnsureDeliveryAttemptInput {
  triggerId: string;
  provider: string;
  messagingConnectionId: string | null;
  attempt: number;
  idempotencyKey: string;
  createdAt: Date;
}

export interface DeliveryResultUpdate {
  providerResourceId?: string;
  providerJobId?: string;
  rawProviderStatus?: string;
  errorCode?: string;
  errorMessage?: string;
  metadata?: Record<string, unknown>;
}

export type { DeliveryAttemptRecord };
