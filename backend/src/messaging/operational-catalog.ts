import { AppError } from "../domain/errors.js";
import type { GroupCatalog, RemoteGroup } from "./funnelchat/directory.js";
import { classifyGroupOwnership, parseStandardGroupName } from "./group-ownership.js";

export const canonicalGroupUid = (uid: string) => uid.replace(/@g\.us$/u, "");
export const operationalUid = /^\d{1,30}(?:@g\.us)?$/u;
const registeredId = /^(?:grp_[A-Za-z0-9_-]{1,100}|[1-9]\d{0,29})$/u;
const normalize = (name: string) => name.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();

export interface CatalogLine { id: string; slug: string; name: string; active: boolean }

export interface CatalogLocalGroup {
  id: string;
  lineId: string;
  name: string;
  messagingConnectionId: string | null;
  providerGroupId: string | null;
  providerGroupUid: string | null;
  providerDeviceId: string | null;
  externalId: string | null;
  active: boolean;
  staleAt: Date | null;
  assigned: boolean;
  whatsappConfirmed: boolean;
}

export function verifyOperationalCatalog(catalog: GroupCatalog) {
  if (!catalog.complete || !catalog.deviceValidated || catalog.device.connected !== true || catalog.warnings.length) {
    throw new AppError(409, "OPERATIONAL_CATALOG_INCOMPLETE", "Necesitas una vista previa completa del dispositivo");
  }
}

export function operationalName(name: string | null) {
  const parsed = parseStandardGroupName(name ?? "");
  if (!parsed.valid) return null;
  const parts = parsed.campaign.split(" - ").map((part) => part.trim());
  const tail = parts.at(-1);
  let date: string | null = null;
  if (tail && /^\d{4}-\d{2}-\d{2}$/u.test(tail)) {
    const parsedDate = new Date(tail + "T00:00:00.000Z");
    if (!Number.isFinite(+parsedDate) || parsedDate.toISOString().slice(0, 10) !== tail) return null;
    date = parts.pop() ?? null;
  }
  const eventType = parts.pop();
  const campaign = parts.join(" - ").trim();
  if (!campaign || !eventType || !/\p{L}/u.test(eventType) ||
      ["preventa", "venta", "retargeting", "calentamiento"].includes(normalize(eventType))) return null;
  return { campaign, eventType, date, groupNumber: parsed.groupNumber, lineCode: parsed.lineCode };
}

export function usableRegistration(group: RemoteGroup, deviceId: string) {
  return group.registrationStatus === "REGISTERED" && group.registeredDeviceId === deviceId &&
    !!group.registeredGroupId && registeredId.test(group.registeredGroupId) && operationalUid.test(group.uid);
}

export function buildOperationalCatalog(
  connectionId: string, catalog: GroupCatalog, lines: CatalogLine[], local: CatalogLocalGroup[],
  adminLines: ReadonlySet<string>,
) {
  const deviceId = catalog.device.id;
  const index = (key: (row: CatalogLocalGroup) => string | null) => {
    const result = new Map<string, CatalogLocalGroup[]>();
    for (const row of local) {
      const value = key(row);
      if (!value) continue;
      const matches = result.get(value) ?? [];
      matches.push(row);
      result.set(value, matches);
    }
    return result;
  };
  const localByUid = index((row) => row.providerGroupUid && canonicalGroupUid(row.providerGroupUid));
  const localById = index((row) => row.providerGroupId);
  const localByExternalId = index((row) => row.externalId);
  const localByName = index((row) => row.lineId + ":" + normalize(row.name));
  const uidCounts = new Map<string, number>();
  const nameCounts = new Map<string, number>();
  for (const group of catalog.groups) {
    const key = normalize(group.name ?? "");
    if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  for (const group of [...catalog.groups, ...catalog.registeredNotVisible]) {
    const key = canonicalGroupUid(group.uid);
    uidCounts.set(key, (uidCounts.get(key) ?? 0) + 1);
  }
  return catalog.groups.map((group) => {
    const key = canonicalGroupUid(group.uid);
    const id = group.registeredGroupId;
    const matching = [...new Set([
      ...(localByUid.get(key) ?? []), ...(id ? localById.get(id) ?? [] : []),
      ...(id ? localByExternalId.get(id) ?? [] : []),
    ])];
    const exact = matching.length === 1 && matching[0].providerGroupUid === group.uid &&
      matching[0].providerGroupId === group.registeredGroupId && matching[0].messagingConnectionId === connectionId &&
      matching[0].providerDeviceId === deviceId ? matching[0] : undefined;
    const parsed = operationalName(group.name);
    const ownership = classifyGroupOwnership({
      remoteGroup: { uid: group.uid, name: parsed ? group.name : null },
      lines, existingOwnership: exact && (exact.assigned || exact.whatsappConfirmed) ? { uid: group.uid, lineId: exact.lineId } : undefined,
    });
    const nameKey = normalize(group.name ?? "");
    const conflict = (uidCounts.get(key) ?? 0) !== 1 || (nameCounts.get(nameKey) ?? 0) > 1 || (matching.length > 0 && !exact) ||
      ownership.status === "OWNERSHIP_CONFLICT";
    const eligible = !conflict && !!group.name?.trim() && group.name.length <= 200 && usableRegistration(group, deviceId) && (!exact || (exact.active && !exact.staleAt));
    const targetLines = eligible ? lines.filter((line) =>
      line.active && adminLines.has(line.id) && (exact ? line.id === exact.lineId && (!ownership.suggestedLineId || ownership.suggestedLineId === line.id) :
        (!ownership.suggestedLineId || ownership.suggestedLineId === line.id) &&
        !localByName.has(line.id + ":" + nameKey))) : [];
    const canRead = exact && adminLines.has(exact.lineId);
    return {
      uid: group.uid, name: group.name, registration: group.registrationStatus, parsed,
      status: conflict ? "CONFLICT" as const : ownership.status,
      suggestedLineId: ownership.suggestedLineId && adminLines.has(ownership.suggestedLineId) ? ownership.suggestedLineId : null,
      assignedLineId: canRead ? exact.lineId : null,
      assigned: Boolean(canRead && (exact.assigned || exact.whatsappConfirmed)),
      active: canRead ? exact.active : null,
      whatsappConfirmed: canRead ? exact.whatsappConfirmed : null,
      targetLineIds: targetLines.map(({ id }) => id),
    };
  });
}
