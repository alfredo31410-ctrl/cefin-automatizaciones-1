import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { GroupRecord, MessagingConnectionRecord } from "../src/domain/types.js";
import { FunnelchatGroupSyncService } from "../src/messaging/funnelchat/group-sync-service.js";
import type { FunnelchatTransport } from "../src/messaging/funnelchat/transport.js";
import type {
  CreateMessagingConnectionInput,
  FunnelchatGroupSnapshot,
  GroupSyncSummary,
  MessagingRepository,
} from "../src/messaging/types.js";

const NOW = new Date("2026-11-02T18:00:00.000Z");
const FUNNELCHAT_GROUP: FunnelchatGroupSnapshot = {
  id: 577226,
  uid: "120363429430729859",
  name: "Grupo CEFIN",
  deviceId: 14340,
  type: "GROUP",
  status: 1,
  isApi: false,
  origin: 1,
};

class InMemoryMessagingRepository implements MessagingRepository {
  readonly connections: MessagingConnectionRecord[] = [];
  readonly groups: GroupRecord[] = [];
  readonly events: Array<{ event: string; connectionId: string }> = [];

  async createConnection(input: CreateMessagingConnectionInput): Promise<MessagingConnectionRecord> {
    const connection: MessagingConnectionRecord = {
      id: randomUUID(),
      lineId: input.lineId,
      provider: input.provider ?? "FUNNELCHAT",
      externalAccountId: input.externalAccountId ?? null,
      externalDeviceId: input.externalDeviceId ?? null,
      connectionType: input.connectionType,
      status: input.status ?? "ACTIVE",
      authorizationStatus: "UNAUTHORIZED",
      credentialReference: input.credentialReference ?? null,
      metadata: input.metadata ?? null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.connections.push(connection);
    this.events.push({ event: "MESSAGING_CONNECTION_CREATED", connectionId: connection.id });
    return connection;
  }

  async getConnection(id: string): Promise<MessagingConnectionRecord | null> {
    return this.connections.find((connection) => connection.id === id) ?? null;
  }

  async listConnections(lineId: string): Promise<MessagingConnectionRecord[]> {
    return this.connections.filter((connection) => connection.lineId === lineId);
  }

  async syncFunnelchatGroups(
    connection: MessagingConnectionRecord,
    snapshots: FunnelchatGroupSnapshot[],
    syncedAt: Date,
  ): Promise<GroupSyncSummary> {
    let created = 0;
    let updated = 0;
    let stale = 0;
    const seen = new Set(snapshots.map(({ id }) => String(id)));

    for (const snapshot of snapshots) {
      const providerGroupId = String(snapshot.id);
      const existing = this.groups.find((group) =>
        group.messagingConnectionId === connection.id && group.providerGroupId === providerGroupId);
      if (existing) {
        existing.name = snapshot.name;
        existing.externalId = providerGroupId;
        existing.providerGroupUid = snapshot.uid;
        existing.providerDeviceId = String(snapshot.deviceId);
        existing.providerType = snapshot.type;
        existing.providerStatus = snapshot.status === null ? null : String(snapshot.status);
        existing.providerIsApi = snapshot.isApi;
        existing.providerOrigin = snapshot.origin === null ? null : String(snapshot.origin);
        existing.active = true;
        existing.lastSyncedAt = syncedAt;
        existing.staleAt = null;
        existing.updatedAt = syncedAt;
        updated += 1;
      } else {
        this.groups.push({
          id: randomUUID(),
          lineId: connection.lineId,
          name: snapshot.name,
          externalId: providerGroupId,
          memberCount: null,
          active: true,
          messagingConnectionId: connection.id,
          providerGroupId,
          providerGroupUid: snapshot.uid,
          providerDeviceId: String(snapshot.deviceId),
          providerType: snapshot.type,
          providerStatus: snapshot.status === null ? null : String(snapshot.status),
          providerIsApi: snapshot.isApi,
          providerOrigin: snapshot.origin === null ? null : String(snapshot.origin),
          providerMetadata: null,
          lastSyncedAt: syncedAt,
          staleAt: null,
          createdAt: syncedAt,
          updatedAt: syncedAt,
        });
        created += 1;
      }
    }

    for (const group of this.groups) {
      if (group.messagingConnectionId !== connection.id || !group.providerGroupId || seen.has(group.providerGroupId)) {
        continue;
      }
      group.active = false;
      group.staleAt = syncedAt;
      group.updatedAt = syncedAt;
      stale += 1;
    }
    this.events.push({ event: "FUNNELCHAT_GROUPS_SYNCED", connectionId: connection.id });
    return { created, updated, stale, total: snapshots.length };
  }
}

class FakeFunnelchatTransport implements FunnelchatTransport {
  readonly listGroups = vi.fn(async () => [FUNNELCHAT_GROUP]);
}

describe("Messaging V3.1", () => {
  it("crea conexiones aisladas por línea sin exponer credenciales al transporte", async () => {
    const repository = new InMemoryMessagingRepository();
    const lineA = await repository.createConnection({
      lineId: "line-a",
      connectionType: "QR",
      externalDeviceId: "14340",
      credentialReference: "secret-ref/funnelchat/line-a",
    });
    const lineB = await repository.createConnection({
      lineId: "line-b",
      connectionType: "CLOUD_API",
      status: "INACTIVE",
    });

    expect(await repository.listConnections("line-a")).toEqual([lineA]);
    expect(lineA.status).toBe("ACTIVE");
    expect(lineB.status).toBe("INACTIVE");
    expect(repository.events[0]).toEqual({ event: "MESSAGING_CONNECTION_CREATED", connectionId: lineA.id });
  });

  it("sincroniza grupos read-only mediante un transporte falso", async () => {
    const repository = new InMemoryMessagingRepository();
    const connection = await repository.createConnection({
      lineId: "line-a",
      connectionType: "QR",
      externalDeviceId: "14340",
      credentialReference: "secret-ref/funnelchat/line-a",
    });
    const transport = new FakeFunnelchatTransport();
    const service = new FunnelchatGroupSyncService(repository, transport, () => NOW);

    await expect(service.sync(connection.id)).resolves.toEqual({ created: 1, updated: 0, stale: 0, total: 1 });
    expect(transport.listGroups).toHaveBeenCalledWith({
      connectionId: connection.id,
      externalAccountId: null,
      externalDeviceId: "14340",
      credentialReference: "secret-ref/funnelchat/line-a",
    });
    expect(repository.groups).toEqual([expect.objectContaining({
      lineId: "line-a",
      messagingConnectionId: connection.id,
      externalId: "577226",
      providerGroupId: "577226",
      providerGroupUid: "120363429430729859",
      providerDeviceId: "14340",
      providerStatus: "1",
      providerIsApi: false,
      providerOrigin: "1",
      active: true,
      lastSyncedAt: NOW,
    })]);
  });

  it("actualiza sin duplicar y conserva como stale un grupo ausente", async () => {
    const repository = new InMemoryMessagingRepository();
    const connection = await repository.createConnection({ lineId: "line-a", connectionType: "QR" });
    await repository.syncFunnelchatGroups(connection, [FUNNELCHAT_GROUP], NOW);
    const originalId = repository.groups[0].id;
    const later = new Date(NOW.getTime() + 60_000);

    await expect(repository.syncFunnelchatGroups(connection, [{
      ...FUNNELCHAT_GROUP,
      name: "Grupo CEFIN actualizado",
      status: "CONNECTED",
    }], later)).resolves.toEqual({ created: 0, updated: 1, stale: 0, total: 1 });
    expect(repository.groups).toHaveLength(1);
    expect(repository.groups[0]).toEqual(expect.objectContaining({
      id: originalId,
      name: "Grupo CEFIN actualizado",
      providerStatus: "CONNECTED",
    }));

    const staleAt = new Date(later.getTime() + 60_000);
    await expect(repository.syncFunnelchatGroups(connection, [], staleAt))
      .resolves.toEqual({ created: 0, updated: 0, stale: 1, total: 0 });
    expect(repository.groups[0]).toEqual(expect.objectContaining({ active: false, staleAt }));
  });

  it("permite la misma identidad externa en conexiones distintas sin colisión", async () => {
    const repository = new InMemoryMessagingRepository();
    const first = await repository.createConnection({ lineId: "line-a", connectionType: "QR" });
    const second = await repository.createConnection({ lineId: "line-b", connectionType: "QR" });

    await repository.syncFunnelchatGroups(first, [FUNNELCHAT_GROUP], NOW);
    await repository.syncFunnelchatGroups(second, [FUNNELCHAT_GROUP], NOW);

    expect(repository.groups).toHaveLength(2);
    expect(repository.groups.map(({ lineId, providerGroupId, providerGroupUid }) => ({
      lineId,
      providerGroupId,
      providerGroupUid,
    }))).toEqual([
      { lineId: "line-a", providerGroupId: "577226", providerGroupUid: "120363429430729859" },
      { lineId: "line-b", providerGroupId: "577226", providerGroupUid: "120363429430729859" },
    ]);
  });

  it("permite cambiar MCP por API privada sin tocar el servicio de dominio", async () => {
    const repository = new InMemoryMessagingRepository();
    const connection = await repository.createConnection({ lineId: "line-a", connectionType: "OTHER" });
    const mcpListGroups = vi.fn(async () => [FUNNELCHAT_GROUP]);
    const apiListGroups = vi.fn(async () => [FUNNELCHAT_GROUP]);
    const fakeMcpTransport: FunnelchatTransport = { listGroups: mcpListGroups };
    const fakeApiTransport: FunnelchatTransport = { listGroups: apiListGroups };

    await new FunnelchatGroupSyncService(repository, fakeMcpTransport, () => NOW).sync(connection.id);
    await new FunnelchatGroupSyncService(repository, fakeApiTransport, () => NOW).sync(connection.id);

    expect(mcpListGroups).toHaveBeenCalledOnce();
    expect(apiListGroups).toHaveBeenCalledOnce();
    expect(repository.groups).toHaveLength(1);
  });

  it("rechaza sincronización para conexiones inactivas antes de invocar transporte", async () => {
    const repository = new InMemoryMessagingRepository();
    const connection = await repository.createConnection({
      lineId: "line-a",
      connectionType: "QR",
      status: "INACTIVE",
    });
    const transport = new FakeFunnelchatTransport();

    await expect(new FunnelchatGroupSyncService(repository, transport).sync(connection.id))
      .rejects.toThrow("MESSAGING_CONNECTION_INACTIVE");
    expect(transport.listGroups).not.toHaveBeenCalled();
  });

  it("rechaza una lectura vacía antes de escribir o marcar grupos stale", async () => {
    const repository = new InMemoryMessagingRepository();
    const connection = await repository.createConnection({ lineId: "line-a", connectionType: "QR" });
    await repository.syncFunnelchatGroups(connection, [FUNNELCHAT_GROUP], NOW);
    const write = vi.spyOn(repository, "syncFunnelchatGroups");
    const transport: FunnelchatTransport = { listGroups: async () => [] };

    await expect(new FunnelchatGroupSyncService(repository, transport).sync(connection.id))
      .rejects.toMatchObject({ statusCode: 409, code: "EMPTY_REMOTE_CATALOG" });
    expect(write).not.toHaveBeenCalled();
    expect(repository.groups[0]).toMatchObject({ active: true, staleAt: null });
  });
});
