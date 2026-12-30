import { and, eq, sql } from "drizzle-orm";
import { requireExplicitLineRole } from "../auth/authorization.js";
import type { AppDatabaseClient } from "../db/client.js";
import { eventLogs, groups, lines, messagingConnections, operationalGroupAssignments, pilotGroupApprovals, userLines, users } from "../db/schema.js";
import { AppError } from "../domain/errors.js";
import type { AuthenticatedUser } from "../domain/types.js";
import type { FunnelchatGroupDiscoveryService } from "./funnelchat/directory.js";
import { readVerifiedGroupCatalog } from "./group-sync-preview.js";
import { buildOperationalCatalog, canonicalGroupUid, usableRegistration, verifyOperationalCatalog } from "./operational-catalog.js";

type Transaction = Parameters<Parameters<AppDatabaseClient["transaction"]>[0]>[0];

async function readLocal(db: AppDatabaseClient | Transaction) {
  const [allLines, local] = await Promise.all([
    db.select({ id: lines.id, name: lines.name, slug: lines.slug, active: lines.active }).from(lines).orderBy(lines.name),
    db.select({
      id: groups.id, lineId: groups.lineId, name: groups.name, active: groups.active, staleAt: groups.staleAt,
      messagingConnectionId: groups.messagingConnectionId, providerGroupUid: groups.providerGroupUid,
      providerGroupId: groups.providerGroupId, providerDeviceId: groups.providerDeviceId, externalId: groups.externalId,
      assigned: sql<boolean>`${operationalGroupAssignments.groupId} is not null`,
      whatsappConfirmed: sql<boolean>`${pilotGroupApprovals.groupId} is not null`,
    }).from(groups)
      .leftJoin(operationalGroupAssignments, eq(operationalGroupAssignments.groupId, groups.id))
      .leftJoin(pilotGroupApprovals, eq(pilotGroupApprovals.groupId, groups.id)),
  ]);
  return { allLines, local };
}

export class OperationalCatalogService {
  constructor(
    private readonly db: AppDatabaseClient,
    private readonly directory: Pick<FunnelchatGroupDiscoveryService, "readGroupCatalog">,
    readonly linkingEnabled: boolean,
  ) {}

  private async connection(user: AuthenticatedUser, connectionId: string) {
    const [connection] = await this.db.select().from(messagingConnections).where(eq(messagingConnections.id, connectionId));
    if (!connection) throw new AppError(404, "RESOURCE_NOT_FOUND", "Conexión no encontrada");
    requireExplicitLineRole(user, connection.lineId, "ADMIN");
    return connection;
  }

  private read(connection: Awaited<ReturnType<OperationalCatalogService["connection"]>>) {
    return readVerifiedGroupCatalog({ getConnection: () => Promise.resolve(connection) }, this.directory, connection.id);
  }

  async preview(user: AuthenticatedUser, connectionId: string) {
    const connection = await this.connection(user, connectionId);
    const { catalog } = await this.read(connection);
    const { allLines, local } = await readLocal(this.db);
    const admins = new Set(user.lineAccess.filter((access) => access.role === "ADMIN").map(({ lineId }) => lineId));
    const complete = catalog.complete && catalog.device.connected === true && !catalog.warnings.length;
    return {
      connectionId,
      device: { alias: catalog.device.alias, phoneLast4: catalog.device.phoneLast4, connected: catalog.device.connected },
      complete, warnings: catalog.warnings, linkingEnabled: this.linkingEnabled,
      registeredOutsideDevice: catalog.registeredNotVisible.length,
      lines: allLines.filter((line) => admins.has(line.id)),
      rows: buildOperationalCatalog(connectionId, catalog, allLines, local, admins).map((row) => ({
        ...row, targetLineIds: complete ? row.targetLineIds : [],
      })),
    };
  }

  async link(user: AuthenticatedUser, connectionId: string, input: { uid: string; name: string; lineId: string }) {
    return (await this.linkSelected(user, connectionId, [input]))[0];
  }

  async linkSelected(user: AuthenticatedUser, connectionId: string, inputs: { uid: string; name: string; lineId: string }[]) {
    if (!this.linkingEnabled) throw new AppError(409, "OPERATIONAL_LINK_DISABLED", "El vínculo selectivo está deshabilitado");
    const connection = await this.connection(user, connectionId);
    for (const input of inputs) requireExplicitLineRole(user, input.lineId, "ADMIN");
    if (new Set(inputs.map(({ uid }) => canonicalGroupUid(uid))).size !== inputs.length) {
      throw new AppError(400, "OPERATIONAL_DUPLICATE_SELECTION", "Selecciona cada UID una sola vez");
    }
    const { catalog } = await this.read(connection);
    verifyOperationalCatalog(catalog);
    const selected = inputs.map((input) => {
      const remote = catalog.groups.find((row) => row.uid === input.uid);
      const remoteId = remote?.registeredGroupId;
      if (!remote || !remoteId || remote.name !== input.name || !usableRegistration(remote, catalog.device.id)) {
        throw new AppError(409, "OPERATIONAL_GROUP_CHANGED", "El nombre o registro cambió. Actualiza el catálogo.");
      }
      return { input, remote, remoteId };
    });

    return this.db.transaction(async (tx) => {
      // Serialize group identity writes, including the existing legacy synchronization path.
      await tx.execute(sql`lock table ${groups} in share row exclusive mode`);
      const [current] = await tx.select().from(messagingConnections).where(eq(messagingConnections.id, connectionId)).for("share");
      if (!current || current.lineId !== connection.lineId || current.status !== "ACTIVE" ||
          current.provider !== "FUNNELCHAT" || current.externalDeviceId !== catalog.device.id) {
        throw new AppError(409, "OPERATIONAL_CONNECTION_CHANGED", "La conexión física cambió");
      }
      const grants = await tx.select({ lineId: userLines.lineId }).from(userLines)
        .innerJoin(users, eq(users.id, userLines.userId)).innerJoin(lines, eq(lines.id, userLines.lineId))
        .where(and(eq(userLines.userId, user.id), eq(userLines.role, "ADMIN"), eq(users.active, true), eq(lines.active, true)))
        .for("share", { of: [userLines, users, lines] });
      const adminLines = new Set(grants.map(({ lineId }) => lineId));
      if (!adminLines.has(current.lineId) || inputs.some(({ lineId }) => !adminLines.has(lineId))) {
        throw new AppError(403, "INSUFFICIENT_ROLE", "Se requiere permiso ADMIN explícito en ambas líneas");
      }
      const { allLines, local } = await readLocal(tx);
      const rows = new Map(buildOperationalCatalog(connectionId, catalog, allLines, local, adminLines).map((row) => [row.uid, row]));
      for (const { input } of selected) {
        if (!rows.get(input.uid)?.targetLineIds.includes(input.lineId)) {
          throw new AppError(409, "OPERATIONAL_GROUP_CONFLICT", "La identidad o pertenencia de un grupo requiere revisión");
        }
      }
      const results: { uid: string; groupId: string; result: "LINKED" | "EXISTING" }[] = [];
      for (const { input, remote, remoteId } of selected) {
      const existing = local.find((group) => group.providerGroupUid === remote.uid && group.providerGroupId === remoteId &&
        group.messagingConnectionId === connectionId && group.lineId === input.lineId);
      let groupId = existing?.id;
      if (!groupId) {
        const [created] = await tx.insert(groups).values({
          lineId: input.lineId, name: input.name, active: true, messagingConnectionId: connectionId,
          providerGroupUid: remote.uid, providerGroupId: remoteId, providerDeviceId: catalog.device.id,
        }).returning({ id: groups.id });
        groupId = created.id;
      }
      if (existing?.assigned || existing?.whatsappConfirmed) {
        results.push({ uid: input.uid, groupId, result: "EXISTING" });
        continue;
      }
      await tx.insert(operationalGroupAssignments).values({
        groupId, lineId: input.lineId, connectionId, canonicalUid: canonicalGroupUid(remote.uid), confirmedBy: user.id,
      });
      await tx.insert(eventLogs).values({
        lineId: input.lineId, userId: user.id, event: "OPERATIONAL_GROUP_CONFIRMED",
        description: "Se confirmó la pertenencia del grupo al directorio operativo.",
        metadata: { groupId, uid: remote.uid, connectionId },
      });
      results.push({ uid: input.uid, groupId, result: "LINKED" });
      }
      return results;
    });
  }
}
