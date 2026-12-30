export const AUTOMATION_TYPES = ["PREVENTA", "VENTA", "RETARGETING", "CALENTAMIENTO"] as const;
export type AutomationType = (typeof AUTOMATION_TYPES)[number];

export const AUTOMATION_STATUSES = ["DRAFT", "SCHEDULED", "ACTIVE", "PAUSED", "COMPLETED", "ERROR", "CANCELLED"] as const;
export type AutomationStatus = (typeof AUTOMATION_STATUSES)[number];

export const TRIGGER_STATUSES = ["PENDING", "PROCESSING", "SENT", "FAILED", "CANCELLED"] as const;
export type TriggerStatus = (typeof TRIGGER_STATUSES)[number];

export const MESSAGING_CONNECTION_STATUSES = ["ACTIVE", "INACTIVE", "ERROR"] as const;
export type MessagingConnectionStatus = (typeof MESSAGING_CONNECTION_STATUSES)[number];

export const MCP_AUTHORIZATION_STATUSES = ["UNAUTHORIZED", "AUTHORIZING", "AUTHORIZED", "REAUTH_REQUIRED", "REVOKED", "ERROR"] as const;
export type McpAuthorizationStatus = (typeof MCP_AUTHORIZATION_STATUSES)[number];

export const MESSAGING_CONNECTION_TYPES = ["QR", "CLOUD_API", "OTHER"] as const;
export type MessagingConnectionType = (typeof MESSAGING_CONNECTION_TYPES)[number];

export const DELIVERY_STATUSES = ["CREATED", "SUBMITTING", "ACCEPTED", "PENDING", "COMPLETED", "FAILED", "CANCELLED"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const USER_LINE_ROLES = ["ADMIN", "OPERATOR", "VIEWER"] as const;
export type UserLineRole = (typeof USER_LINE_ROLES)[number];

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserLineAccess {
  lineId: string;
  role: UserLineRole;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  lineAccess: UserLineAccess[];
}

export interface SessionPrincipal {
  sessionId: string;
  expiresAt: Date;
  user: AuthenticatedUser;
}

export interface LineRecord {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface GroupRecord {
  id: string;
  lineId: string;
  name: string;
  externalId: string | null;
  memberCount: number | null;
  active: boolean;
  messagingConnectionId: string | null;
  providerGroupId: string | null;
  providerGroupUid: string | null;
  providerDeviceId: string | null;
  providerType: string | null;
  providerStatus: string | null;
  providerIsApi: boolean | null;
  providerOrigin: string | null;
  providerMetadata: Record<string, unknown> | null;
  lastSyncedAt: Date | null;
  staleAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessagingConnectionRecord {
  id: string;
  lineId: string;
  provider: string;
  externalAccountId: string | null;
  externalDeviceId: string | null;
  connectionType: MessagingConnectionType;
  status: MessagingConnectionStatus;
  authorizationStatus: McpAuthorizationStatus;
  credentialReference: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TriggerRecord {
  delivery?: { status: DeliveryStatus; errorCode: string | null; actionId: string | null };
  deliveries?: { groupId: string; status: DeliveryStatus; errorCode: string | null; actionId: string | null }[];
  id: string;
  automationId: string;
  content: string;
  scheduledAt: Date;
  status: TriggerStatus;
  attachmentMetadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PilotTarget {
  groupId: string;
  lineId: string;
  connectionId: string;
  deviceId: string;
  metadataDeviceId: string;
  groupUid: string;
  registeredGroupId: string;
}

export interface AutomationRecord {
  multiPilot?: boolean;
  pilotTarget?: PilotTarget | null;
  id: string;
  lineId: string;
  name: string;
  type: AutomationType;
  status: AutomationStatus;
  createdBy: string | null;
  groupIds: string[];
  triggers: TriggerRecord[];
  createdAt: Date;
  updatedAt: Date;
  activatedAt: Date | null;
  finishedAt: Date | null;
  resumeStatus: "ACTIVE" | "SCHEDULED" | null;
}

export interface EventLogRecord {
  id: string;
  lineId: string;
  automationId: string | null;
  userId: string | null;
  event: string;
  description: string;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

export interface DeliveryAttemptRecord {
  id: string;
  triggerId: string | null;
  provider: string;
  messagingConnectionId: string | null;
  providerResourceId: string | null;
  providerJobId: string | null;
  status: DeliveryStatus;
  attempt: number;
  idempotencyKey: string;
  rawProviderStatus: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
  acceptedAt: Date | null;
  completedAt: Date | null;
  lastCheckedAt: Date | null;
}

export interface LineWrite {
  name: string;
  slug: string;
  active?: boolean;
  actorId: string;
}

export interface TriggerInput {
  id?: string;
  content: string;
  scheduledAt: Date;
  status?: TriggerStatus;
  attachmentMetadata?: Record<string, unknown> | null;
}

export interface AutomationWrite {
  pilotTargets?: PilotTarget[];
  pilotTarget?: PilotTarget;
  id?: string;
  lineId: string;
  name: string;
  type: AutomationType;
  status: AutomationStatus;
  createdBy?: string | null;
  groupIds: string[];
  triggers: TriggerInput[];
  activatedAt?: Date | null;
  finishedAt?: Date | null;
  resumeStatus?: "ACTIVE" | "SCHEDULED" | null;
  event: string;
  eventDescription: string;
  eventMetadata?: Record<string, unknown> | null;
}
