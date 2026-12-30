import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { AppError } from "../domain/errors.js";
import type { AppDatabaseClient } from "../db/client.js";
import { automationGroups, automations, eventLogs, groups, lines, messagingConnections, operationalGroupAssignments, pilotGroupApprovals } from "../db/schema.js";
import type { ProvisioningStore, ProvisioningTransaction, ProvisionRequest } from "./connection-provisioning.js";
import type { PreviewLocalGroup } from "./group-sync-preview.js";
import type { MessagingConnectionRecord } from "../domain/types.js";
import type {
  CreateMessagingConnectionInput,
  FunnelchatGroupSnapshot,
  GroupSyncSummary,
  MessagingRepository,
} from "./types.js";

function mapConnection(row: typeof messagingConnections.$inferSelect): MessagingConnectionRecord {
  return {
    ...row,
    externalAccountId: row.externalAccountId ?? null,
    externalDeviceId: row.externalDeviceId ?? null,
    credentialReference: row.credentialReference ?? null,
    metadata: row.metadata ?? null,
  };
}

function providerStatus(value: string | number | null): string | null {
  return value === null ? null : String(value);
}

type Transaction = Parameters<Parameters<AppDatabaseClient["transaction"]>[0]>[0];

async function insertConnection(tx: Transaction, input: CreateMessagingConnectionInput, ignoreIdentityConflict = false) {
  const insert = tx.insert(messagingConnections).values({
    lineId: input.lineId,
    provider: input.provider ?? "FUNNELCHAT",
    externalAccountId: input.externalAccountId ?? null,
    externalDeviceId: input.externalDeviceId ?? null,
    connectionType: input.connectionType,
    status: input.status ?? "ACTIVE",
    credentialReference: input.credentialReference ?? null,
    metadata: input.metadata ?? null,
  });
  const [created] = await (ignoreIdentityConflict ? insert.onConflictDoNothing({
    target: [messagingConnections.lineId, messagingConnections.provider, messagingConnections.externalDeviceId],
  }) : insert).returning();
  if (!created) return null;

  await tx.insert(eventLogs).values({
    lineId: input.lineId,
    event: "MESSAGING_CONNECTION_CREATED",
    description: "Se registró una conexión de mensajería para la línea.",
    metadata: { connectionId: created.id, provider: created.provider, status: created.status },
  });
  return mapConnection(created);
}

async function inspectProvisioning(db: AppDatabaseClient | Transaction, input: ProvisionRequest, lockLine = false) {
  const query = db.select({ id: lines.id, slug: lines.slug, active: lines.active })
    .from(lines).where(eq(lines.slug, input.lineSlug));
  const [line] = await (lockLine ? query.for("share") : query);
  if (!line?.active) return { line: line ?? null, connections: [] };

  const rows = await db.select().from(messagingConnections).where(and(
    eq(messagingConnections.provider, input.provider),
    eq(messagingConnections.externalDeviceId, input.externalDeviceId),
  ));
  return { line, connections: rows.map(mapConnection) };
}

export class PostgresMessagingRepository implements MessagingRepository, ProvisioningStore {
  constructor(private readonly db: AppDatabaseClient) {}

  async createConnection(input: CreateMessagingConnectionInput): Promise<MessagingConnectionRecord> {
    return this.db.transaction(async (tx) => {
      const created = await insertConnection(tx, input);
      if (!created) throw new Error("MESSAGING_CONNECTION_CREATE_FAILED");
      return created;
    });
  }

  inspect(input: ProvisionRequest) {
    return inspectProvisioning(this.db, input);
  }

  withProvisioningLock<T>(input: ProvisionRequest, run: (tx: ProvisioningTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      // Serialize CLI attempts across lines for the same provider and device.
      const key = JSON.stringify(["messaging-connection", input.provider, input.externalDeviceId]);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      return run({
        inspect: () => inspectProvisioning(tx, input, true),
        createIfAbsent: (lineId) => insertConnection(tx, { ...input, lineId }, true),
      });
    }, { isolationLevel: "read committed" });
  }

  async getConnection(id: string): Promise<MessagingConnectionRecord | null> {
    const [row] = await this.db.select().from(messagingConnections).where(eq(messagingConnections.id, id)).limit(1);
    return row ? mapConnection(row) : null;
  }

  async listConnections(lineId: string): Promise<MessagingConnectionRecord[]> {
    const rows = await this.db.select().from(messagingConnections)
      .where(eq(messagingConnections.lineId, lineId)).orderBy(asc(messagingConnections.createdAt));
    return rows.map(mapConnection);
  }

  async listPreviewGroups(lineId: string): Promise<PreviewLocalGroup[]> {
    return this.db.select({
      id: groups.id,
      lineId: groups.lineId,
      messagingConnectionId: groups.messagingConnectionId,
      name: groups.name,
      externalId: groups.externalId,
      providerGroupId: groups.providerGroupId,
      providerGroupUid: groups.providerGroupUid,
      active: groups.active,
      automationCount: sql<number>`count(${automations.id})`.mapWith(Number),
      activeAutomationCount: sql<number>`count(${automations.id}) filter (where ${automations.status} in ('ACTIVE', 'SCHEDULED'))`.mapWith(Number),
    }).from(groups)
      .leftJoin(automationGroups, eq(automationGroups.groupId, groups.id))
      .leftJoin(automations, eq(automations.id, automationGroups.automationId))
      .where(eq(groups.lineId, lineId))
      .groupBy(groups.id)
      .orderBy(asc(groups.id));
  }

  async syncFunnelchatGroups(
    connection: MessagingConnectionRecord,
    remoteGroups: FunnelchatGroupSnapshot[],
    syncedAt: Date,
  ): Promise<GroupSyncSummary> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`lock table ${groups} in share row exclusive mode`);
      const [protectedGroup] = await tx.select({ id: groups.id }).from(groups)
        .leftJoin(operationalGroupAssignments, eq(operationalGroupAssignments.groupId, groups.id))
        .leftJoin(pilotGroupApprovals, eq(pilotGroupApprovals.groupId, groups.id))
        .where(and(eq(groups.messagingConnectionId, connection.id), or(
          ne(groups.lineId, connection.lineId),
          sql`${operationalGroupAssignments.groupId} is not null`,
          sql`${pilotGroupApprovals.groupId} is not null`,
        ))).limit(1);
      if (protectedGroup) throw new AppError(409, "FUNNELCHAT_SYNC_OWNERSHIP_PROTECTED", "La conexión tiene grupos con pertenencia protegida");
      const current = await tx.select({
        id: groups.id,
        providerGroupId: groups.providerGroupId,
        providerGroupUid: groups.providerGroupUid,
      })
        .from(groups).where(eq(groups.messagingConnectionId, connection.id));
      const currentByProviderId = new Map(current.map((group) => [group.providerGroupId, group]));
      const currentByProviderUid = new Map(current.map((group) => [group.providerGroupUid, group]));
      const seenGroupIds = new Set<string>();
      let created = 0;
      let updated = 0;

      const uniqueRemoteGroups = [...new Map(remoteGroups.map((group) => [String(group.id), group])).values()];
      for (const remote of uniqueRemoteGroups) {
        const numericId = String(remote.id);
        const values = {
          lineId: connection.lineId,
          name: remote.name,
          externalId: numericId,
          active: true,
          messagingConnectionId: connection.id,
          providerGroupId: numericId,
          providerGroupUid: remote.uid,
          providerDeviceId: String(remote.deviceId),
          providerType: remote.type,
          providerStatus: providerStatus(remote.status),
          providerIsApi: remote.isApi,
          providerOrigin: providerStatus(remote.origin),
          providerMetadata: null,
          lastSyncedAt: syncedAt,
          staleAt: null,
          updatedAt: syncedAt,
        };
        const existingById = currentByProviderId.get(numericId);
        const existingByUid = currentByProviderUid.get(remote.uid);
        if (existingById && existingByUid && existingById.id !== existingByUid.id) {
          throw new Error("FUNNELCHAT_GROUP_IDENTITY_CONFLICT");
        }
        const existing = existingById ?? existingByUid;
        if (existing) {
          await tx.update(groups).set(values).where(eq(groups.id, existing.id));
          seenGroupIds.add(existing.id);
          updated += 1;
        } else {
          const [inserted] = await tx.insert(groups).values(values).returning({ id: groups.id });
          if (!inserted) throw new Error("FUNNELCHAT_GROUP_CREATE_FAILED");
          seenGroupIds.add(inserted.id);
          created += 1;
        }
      }

      const staleIds = current
        .filter(({ id }) => !seenGroupIds.has(id))
        .map(({ id }) => id);
      if (staleIds.length > 0) {
        await tx.update(groups).set({ active: false, staleAt: syncedAt, updatedAt: syncedAt })
          .where(inArray(groups.id, staleIds));
      }

      const summary = { created, updated, stale: staleIds.length, total: uniqueRemoteGroups.length };
      await tx.insert(eventLogs).values({
        lineId: connection.lineId,
        event: "FUNNELCHAT_GROUPS_SYNCED",
        description: "Se sincronizó el directorio de grupos mediante transporte read-only.",
        metadata: { connectionId: connection.id, ...summary },
        createdAt: syncedAt,
      });
      return summary;
    });
  }
}
