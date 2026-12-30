import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import type { AppDatabaseClient } from "../../db/client.js";
import { eventLogs, groups, lines, messagingConnections, pilotGroupApprovals } from "../../db/schema.js";
import { AppError } from "../../domain/errors.js";
import type { PilotTarget } from "../../domain/types.js";
import type { PilotDeliveryConfig } from "./pilot-config.js";

type Transaction = Parameters<Parameters<AppDatabaseClient["transaction"]>[0]>[0];

export function samePilotTarget(a: PilotTarget, b: PilotTarget): boolean {
  return a.groupId === b.groupId && a.lineId === b.lineId && a.connectionId === b.connectionId &&
    a.deviceId === b.deviceId && a.metadataDeviceId === b.metadataDeviceId &&
    a.groupUid === b.groupUid && a.registeredGroupId === b.registeredGroupId;
}

export async function resolvePilotGroup(
  db: AppDatabaseClient | Transaction, lineId: string, groupId: string,
) {
  const [row] = await db.select({ group: groups, line: lines, connection: messagingConnections })
    .from(groups).innerJoin(lines, eq(lines.id, groups.lineId))
    .innerJoin(messagingConnections, eq(messagingConnections.id, groups.messagingConnectionId))
    .where(and(eq(groups.id, groupId), eq(groups.lineId, lineId)));
  if (!row) throw new AppError(404, "PILOT_GROUP_NOT_FOUND", "Grupo registrado no encontrado en la línea");
  const { group, line, connection } = row;
  const uid = group.providerGroupUid;
  const registered = group.providerGroupId;
  const device = connection.externalDeviceId;
  if (!line.active || line.slug !== "cefin" || !group.active || group.staleAt ||
      connection.lineId !== lineId || connection.provider !== "FUNNELCHAT" ||
      connection.connectionType !== "QR" || connection.status !== "ACTIVE" ||
      !uid || !/^\d{1,30}(?:@g\.us)?$/u.test(uid) ||
      !registered || !/^(?:grp_[A-Za-z0-9_-]+|[1-9]\d*)$/u.test(registered) ||
      !device || !/^dev_[A-Za-z0-9_-]+$/u.test(device) || group.providerDeviceId !== device) {
    throw new AppError(409, "PILOT_GROUP_INELIGIBLE", "El grupo o su conexión no son elegibles para el piloto");
  }
  const canonicalUid = uid.replace(/@g\.us$/u, "");
  const matches = await db.select({ id: groups.id }).from(groups)
    .where(or(inArray(groups.providerGroupUid, [canonicalUid, canonicalUid + "@g.us"]), eq(groups.providerGroupId, registered)))
    .limit(2);
  if (matches.length !== 1 || matches[0].id !== groupId) {
    throw new AppError(409, "PILOT_GROUP_AMBIGUOUS", "La identidad del grupo aparece en más de un registro");
  }
  return { groupId, lineId, connectionId: connection.id, deviceId: device, groupUid: uid, registeredGroupId: registered, canonicalUid };
}

export async function requireCurrentPilotTarget(
  db: AppDatabaseClient | Transaction, target: PilotTarget,
): Promise<void> {
  const current = await resolvePilotGroup(db, target.lineId, target.groupId);
  const [approval] = await db.select().from(pilotGroupApprovals)
    .where(and(eq(pilotGroupApprovals.groupId, target.groupId), eq(pilotGroupApprovals.lineId, target.lineId)));
  if (!approval || !samePilotTarget(approval.target, target) ||
      !samePilotTarget({ ...current, metadataDeviceId: target.metadataDeviceId }, target)) {
    throw new AppError(409, "PILOT_GROUP_NOT_CONFIRMED", "La identidad vigente del grupo requiere confirmación");
  }
}

export class PilotRepository {
  constructor(private readonly db: AppDatabaseClient) {}

  async list(lineId: string, config: PilotDeliveryConfig, confirmation = config) {
    const rows = await this.db.select({ group: groups, approval: pilotGroupApprovals, connection: messagingConnections })
      .from(groups).innerJoin(lines, eq(lines.id, groups.lineId))
      .innerJoin(messagingConnections, and(eq(messagingConnections.id, groups.messagingConnectionId), eq(messagingConnections.lineId, lineId)))
      .leftJoin(pilotGroupApprovals, eq(pilotGroupApprovals.groupId, groups.id))
      .where(and(eq(groups.lineId, lineId), eq(lines.slug, "cefin"),
        eq(messagingConnections.provider, "FUNNELCHAT"), isNotNull(groups.providerGroupId)))
      .orderBy(groups.name);
    return rows.map(({ group, approval, connection }) => {
      const entry = config.connection(lineId, connection.id, connection.externalDeviceId ?? "");
      const readEntry = confirmation.connection(lineId, connection.id, connection.externalDeviceId ?? "");
      const target = approval?.target;
      const current = group.active && !group.staleAt && connection.status === "ACTIVE" && connection.connectionType === "QR" &&
        group.providerDeviceId === connection.externalDeviceId && Boolean(group.providerGroupUid);
      const confirmed = current && !!target && target.connectionId === connection.id &&
        target.deviceId === connection.externalDeviceId && target.groupUid === group.providerGroupUid &&
        target.registeredGroupId === group.providerGroupId;
      return {
        id: group.id, name: group.name, active: group.active,
        confirmable: current && Boolean(readEntry) && (!confirmed || target?.metadataDeviceId !== readEntry?.metadataDeviceId),
        confirmed, ready: confirmed && Boolean(entry && target?.metadataDeviceId === entry.metadataDeviceId),
        confirmedAt: confirmed ? approval?.confirmedAt : undefined,
        confirmedBy: confirmed ? approval?.confirmedBy : undefined,
      };
    });
  }

  async confirm(target: PilotTarget, actorId: string) {
    await this.db.transaction(async (tx) => {
      await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, target.groupId)).for("update");
      const current = await resolvePilotGroup(tx, target.lineId, target.groupId);
      if (!samePilotTarget({ ...current, metadataDeviceId: target.metadataDeviceId }, target)) {
        throw new AppError(409, "PILOT_GROUP_CHANGED", "El grupo cambió durante la verificación");
      }
      const now = new Date();
      const [saved] = await tx.insert(pilotGroupApprovals).values({
        groupId: target.groupId, lineId: target.lineId, canonicalUid: current.canonicalUid,
        target, confirmedBy: actorId, confirmedAt: now,
      }).onConflictDoNothing().returning();
      if (!saved) {
        const [existing] = await tx.select().from(pilotGroupApprovals).where(eq(pilotGroupApprovals.groupId, target.groupId));
        if (!existing || existing.canonicalUid !== current.canonicalUid ||
            !samePilotTarget({ ...existing.target, metadataDeviceId: target.metadataDeviceId }, target)) {
          throw new AppError(409, "PILOT_GROUP_CONFLICT", "Ya existe una confirmación para una identidad incompatible");
        }
        if (samePilotTarget(existing.target, target)) return;
        await tx.update(pilotGroupApprovals).set({ target, confirmedBy: actorId, confirmedAt: now })
          .where(eq(pilotGroupApprovals.groupId, target.groupId));
      }
      await tx.insert(eventLogs).values({
        lineId: target.lineId, userId: actorId, event: "PILOT_GROUP_CONFIRMED",
        description: "Se confirmó un grupo registrado para el piloto de CEFIN.",
        metadata: { groupId: target.groupId, connectionId: target.connectionId, groupUid: target.groupUid, registeredGroupId: target.registeredGroupId },
        createdAt: now,
      });
    });
  }

  async resolve(lineId: string, groupId: string) {
    const { canonicalUid, ...identity } = await resolvePilotGroup(this.db, lineId, groupId);
    void canonicalUid;
    return identity;
  }

  async approved(lineId: string, groupId: string) {
    const [approval] = await this.db.select().from(pilotGroupApprovals)
      .where(and(eq(pilotGroupApprovals.lineId, lineId), eq(pilotGroupApprovals.groupId, groupId)));
    if (!approval) throw new AppError(409, "PILOT_GROUP_NOT_CONFIRMED", "Confirma el grupo antes de programar una entrega real");
    await requireCurrentPilotTarget(this.db, approval.target);
    return approval.target;
  }
}
