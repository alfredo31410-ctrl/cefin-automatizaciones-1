import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import {
  AUTOMATION_STATUSES,
  AUTOMATION_TYPES,
  type DeliveryStatus,
  type McpAuthorizationStatus,
  type MessagingConnectionStatus,
  type MessagingConnectionType,
  type PilotTarget,
  TRIGGER_STATUSES,
  USER_LINE_ROLES,
} from "../domain/types.js";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const automationTypeEnum = pgEnum("automation_type", AUTOMATION_TYPES);
export const automationStatusEnum = pgEnum("automation_status", AUTOMATION_STATUSES);
export const triggerStatusEnum = pgEnum("trigger_status", TRIGGER_STATUSES);
export const userLineRoleEnum = pgEnum("user_line_role", USER_LINE_ROLES);

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: varchar("email", { length: 320 }).notNull().unique(),
  name: varchar("name", { length: 160 }).notNull(),
  passwordHash: text("password_hash").notNull(),
  active: boolean("active").notNull().default(true),
  ...timestamps,
}, (table) => [check("users_email_not_blank", sql`length(trim(${table.email})) > 3`)]);

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (table) => [
  index("sessions_user_id_idx").on(table.userId),
  index("sessions_expires_at_idx").on(table.expiresAt),
]);

export const lines = pgTable("lines", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 160 }).notNull(),
  slug: varchar("slug", { length: 100 }).notNull().unique(),
  active: boolean("active").notNull().default(true),
  ...timestamps,
}, (table) => [check("lines_name_not_blank", sql`length(trim(${table.name})) > 0`)]);

export const messagingConnections = pgTable("messaging_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  lineId: uuid("line_id").notNull().references(() => lines.id, { onDelete: "restrict" }),
  provider: varchar("provider", { length: 50 }).notNull().default("FUNNELCHAT"),
  externalAccountId: varchar("external_account_id", { length: 255 }),
  externalDeviceId: varchar("external_device_id", { length: 255 }),
  connectionType: varchar("connection_type", { length: 50 }).$type<MessagingConnectionType>().notNull(),
  status: varchar("status", { length: 50 }).$type<MessagingConnectionStatus>().notNull().default("ACTIVE"),
  authorizationStatus: varchar("authorization_status", { length: 50 }).$type<McpAuthorizationStatus>().notNull().default("UNAUTHORIZED"),
  credentialReference: varchar("credential_reference", { length: 255 }),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  ...timestamps,
}, (table) => [
  unique("messaging_connections_line_provider_device_unique").on(table.lineId, table.provider, table.externalDeviceId),
  index("messaging_connections_line_id_idx").on(table.lineId),
  index("messaging_connections_status_idx").on(table.status),
  index("messaging_connections_authorization_status_idx").on(table.authorizationStatus),
  index("messaging_connections_credential_reference_idx").on(table.credentialReference),
]);

export const mcpCredentials = pgTable("mcp_credentials", {
  id: uuid("id").primaryKey().defaultRandom(),
  provider: varchar("provider", { length: 50 }).notNull(),
  encryptedPayload: text("encrypted_payload").notNull(),
  encryptionIv: varchar("encryption_iv", { length: 64 }).notNull(),
  authTag: varchar("auth_tag", { length: 64 }).notNull(),
  encryptionKeyVersion: integer("encryption_key_version").notNull().default(1),
  version: integer("version").notNull().default(1),
  ...timestamps,
}, (table) => [
  index("mcp_credentials_provider_idx").on(table.provider),
  check("mcp_credentials_key_version_positive", sql`${table.encryptionKeyVersion} > 0`),
  check("mcp_credentials_version_positive", sql`${table.version} > 0`),
]);

export const oauthAuthorizationFlows = pgTable("oauth_authorization_flows", {
  id: uuid("id").primaryKey().defaultRandom(),
  messagingConnectionId: uuid("messaging_connection_id").notNull().references(() => messagingConnections.id, { onDelete: "cascade" }),
  initiatedByUserId: uuid("initiated_by_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  stateHash: varchar("state_hash", { length: 64 }).notNull().unique(),
  encryptedPayload: text("encrypted_payload").notNull(),
  encryptionIv: varchar("encryption_iv", { length: 64 }).notNull(),
  authTag: varchar("auth_tag", { length: 64 }).notNull(),
  encryptionKeyVersion: integer("encryption_key_version").notNull().default(1),
  issuer: varchar("issuer", { length: 2048 }),
  redirectUri: varchar("redirect_uri", { length: 2048 }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("oauth_authorization_flows_connection_idx").on(table.messagingConnectionId),
  index("oauth_authorization_flows_expires_at_idx").on(table.expiresAt),
  check("oauth_authorization_flows_key_version_positive", sql`${table.encryptionKeyVersion} > 0`),
]);

export const userLines = pgTable("user_lines", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  lineId: uuid("line_id").notNull().references(() => lines.id, { onDelete: "cascade" }),
  role: userLineRoleEnum("role").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.lineId], name: "user_lines_pk" }),
  index("user_lines_line_id_idx").on(table.lineId),
]);

export const groups = pgTable("groups", {
  id: uuid("id").primaryKey().defaultRandom(),
  lineId: uuid("line_id").notNull().references(() => lines.id, { onDelete: "restrict" }),
  name: varchar("name", { length: 200 }).notNull(),
  externalId: varchar("external_id", { length: 255 }),
  memberCount: integer("member_count"),
  active: boolean("active").notNull().default(true),
  messagingConnectionId: uuid("messaging_connection_id").references(() => messagingConnections.id, { onDelete: "set null" }),
  providerGroupId: varchar("provider_group_id", { length: 255 }),
  providerGroupUid: varchar("provider_group_uid", { length: 255 }),
  providerDeviceId: varchar("provider_device_id", { length: 255 }),
  providerType: varchar("provider_type", { length: 100 }),
  providerStatus: varchar("provider_status", { length: 100 }),
  providerIsApi: boolean("provider_is_api"),
  providerOrigin: varchar("provider_origin", { length: 100 }),
  providerMetadata: jsonb("provider_metadata").$type<Record<string, unknown>>(),
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
  staleAt: timestamp("stale_at", { withTimezone: true }),
  ...timestamps,
}, (table) => [
  unique("groups_id_line_id_unique").on(table.id, table.lineId),
  unique("groups_connection_provider_id_unique").on(table.messagingConnectionId, table.providerGroupId),
  unique("groups_connection_provider_uid_unique").on(table.messagingConnectionId, table.providerGroupUid),
  index("groups_line_id_idx").on(table.lineId),
  index("groups_messaging_connection_id_idx").on(table.messagingConnectionId),
  check("groups_name_not_blank", sql`length(trim(${table.name})) > 0`),
  check("groups_member_count_non_negative", sql`${table.memberCount} is null or ${table.memberCount} >= 0`),
]);

export const operationalGroupAssignments = pgTable("operational_group_assignments", {
  groupId: uuid("group_id").primaryKey(),
  lineId: uuid("line_id").notNull(),
  connectionId: uuid("connection_id").notNull().references(() => messagingConnections.id),
  canonicalUid: varchar("canonical_uid", { length: 30 }).notNull().unique(),
  confirmedBy: uuid("confirmed_by").references(() => users.id, { onDelete: "set null" }),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ columns: [table.groupId, table.lineId], foreignColumns: [groups.id, groups.lineId], name: "operational_group_assignments_group_line_fk" }),
]);

export const pilotGroupApprovals = pgTable("pilot_group_approvals", {
  groupId: uuid("group_id").primaryKey(),
  lineId: uuid("line_id").notNull(),
  canonicalUid: varchar("canonical_uid", { length: 30 }).notNull().unique(),
  target: jsonb("target").$type<PilotTarget>().notNull(),
  confirmedBy: uuid("confirmed_by").references(() => users.id, { onDelete: "set null" }),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ columns: [table.groupId, table.lineId], foreignColumns: [groups.id, groups.lineId], name: "pilot_group_approvals_group_line_fk" }),
]);

export const automations = pgTable("automations", {
  id: uuid("id").primaryKey().defaultRandom(),
  lineId: uuid("line_id").notNull().references(() => lines.id, { onDelete: "restrict" }),
  name: varchar("name", { length: 240 }).notNull(),
  type: automationTypeEnum("type").notNull(),
  status: automationStatusEnum("status").notNull().default("DRAFT"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  activatedAt: timestamp("activated_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  resumeStatus: automationStatusEnum("resume_status"),
  pilotTarget: jsonb("pilot_target").$type<PilotTarget>(),
  multiPilot: boolean("multi_pilot").notNull().default(false),
  ...timestamps,
}, (table) => [
  unique("automations_id_line_id_unique").on(table.id, table.lineId),
  index("automations_line_id_idx").on(table.lineId),
  index("automations_status_idx").on(table.status),
  index("automations_line_status_idx").on(table.lineId, table.status),
  check("automations_name_not_blank", sql`length(trim(${table.name})) > 0`),
  check("automations_resume_status_valid", sql`${table.resumeStatus} is null or ${table.resumeStatus} in ('ACTIVE', 'SCHEDULED')`),
]);

export const automationGroups = pgTable("automation_groups", {
  automationId: uuid("automation_id").notNull(),
  groupId: uuid("group_id").notNull(),
  lineId: uuid("line_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.automationId, table.groupId], name: "automation_groups_pk" }),
  foreignKey({ columns: [table.automationId, table.lineId], foreignColumns: [automations.id, automations.lineId], name: "automation_groups_automation_line_fk" }).onDelete("cascade"),
  foreignKey({ columns: [table.groupId, table.lineId], foreignColumns: [groups.id, groups.lineId], name: "automation_groups_group_line_fk" }).onDelete("restrict"),
  index("automation_groups_group_id_idx").on(table.groupId),
  index("automation_groups_line_id_idx").on(table.lineId),
]);

export const triggers = pgTable("triggers", {
  id: uuid("id").primaryKey().defaultRandom(),
  automationId: uuid("automation_id").notNull().references(() => automations.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
  status: triggerStatusEnum("status").notNull().default("PENDING"),
  attachmentMetadata: jsonb("attachment_metadata").$type<Record<string, unknown>>(),
  ...timestamps,
}, (table) => [
  index("triggers_automation_id_idx").on(table.automationId),
  index("triggers_status_idx").on(table.status),
  index("triggers_scheduled_at_idx").on(table.scheduledAt),
  index("triggers_pending_schedule_idx").on(table.status, table.scheduledAt),
  check("triggers_content_not_blank", sql`length(trim(${table.content})) > 0`),
]);

export const deliveryAttempts = pgTable("delivery_attempts", {
  id: uuid("id").primaryKey().defaultRandom(),
  triggerId: uuid("trigger_id").references(() => triggers.id, { onDelete: "set null" }),
  provider: varchar("provider", { length: 50 }).notNull(),
  messagingConnectionId: uuid("messaging_connection_id").references(() => messagingConnections.id, { onDelete: "set null" }),
  groupId: uuid("group_id").references(() => groups.id),
  target: jsonb("target").$type<PilotTarget>(),
  providerResourceId: varchar("provider_resource_id", { length: 255 }),
  providerJobId: varchar("provider_job_id", { length: 255 }),
  status: varchar("status", { length: 50 }).$type<DeliveryStatus>().notNull().default("CREATED"),
  attempt: integer("attempt").notNull().default(1),
  idempotencyKey: varchar("idempotency_key", { length: 255 }).notNull().unique(),
  rawProviderStatus: varchar("raw_provider_status", { length: 100 }),
  errorCode: varchar("error_code", { length: 100 }),
  errorMessage: text("error_message"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
}, (table) => [
  index("delivery_attempts_trigger_id_idx").on(table.triggerId),
  unique("delivery_attempts_destination_unique").on(table.triggerId, table.groupId, table.provider, table.attempt),
  index("delivery_attempts_destination_queue_idx").on(table.status, table.updatedAt).where(sql`${table.groupId} is not null`),
  check("delivery_attempts_target_pair", sql`(${table.groupId} is null) = (${table.target} is null)`),
  index("delivery_attempts_connection_id_idx").on(table.messagingConnectionId),
  index("delivery_attempts_status_idx").on(table.status),
  check("delivery_attempts_attempt_positive", sql`${table.attempt} > 0`),
]);

export const pilotDeviceLimits = pgTable("pilot_device_limits", {
  deviceId: varchar("device_id", { length: 255 }).primaryKey(),
  nextAt: timestamp("next_at", { withTimezone: true }).notNull(),
});

export const eventLogs = pgTable("event_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  lineId: uuid("line_id").notNull().references(() => lines.id, { onDelete: "restrict" }),
  automationId: uuid("automation_id"),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  event: varchar("event", { length: 100 }).notNull(),
  description: text("description").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ columns: [table.automationId, table.lineId], foreignColumns: [automations.id, automations.lineId], name: "event_logs_automation_line_fk" }).onDelete("restrict"),
  index("event_logs_line_id_idx").on(table.lineId),
  index("event_logs_created_at_idx").on(table.createdAt),
  index("event_logs_line_created_at_idx").on(table.lineId, table.createdAt),
]);
