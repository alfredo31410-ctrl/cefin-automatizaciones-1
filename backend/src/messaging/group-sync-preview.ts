import { AppError } from "../domain/errors.js";
import type { MessagingConnectionRecord } from "../domain/types.js";
import type { GroupCatalog, RemoteGroup } from "./funnelchat/directory.js";

export interface PreviewLocalGroup {
  id: string;
  lineId: string;
  messagingConnectionId: string | null;
  name: string;
  externalId: string | null;
  providerGroupId: string | null;
  providerGroupUid: string | null;
  active: boolean;
  automationCount: number;
  activeAutomationCount: number;
}

type PreviewCatalog = Pick<GroupCatalog, "groups" | "complete" | "registeredTotal" | "registeredNotVisible" | "warnings"> & {
  deviceValidated: boolean;
};

type Classification = "EXACT_MATCH" | "NEW" | "POSSIBLE_MATCH" | "CONFLICT" | "REMOTE_MISSING";

interface PreviewItem {
  classification: Classification;
  reasons: string[];
  remote: RemoteGroup | null;
  candidates: PreviewLocalGroup[];
}

const normalizeName = (name: string) => name.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();

function indexBy<T>(rows: readonly T[], keyFor: (row: T) => string | null): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyFor(row);
    if (!key) continue;
    const matches = index.get(key) ?? [];
    matches.push(row);
    index.set(key, matches);
  }
  return index;
}

function uniqueCandidates(candidates: PreviewLocalGroup[]): PreviewLocalGroup[] {
  return [...new Map(candidates.map((candidate) => [candidate.id, candidate])).values()];
}

export function buildGroupSyncPreview(
  connection: { id: string; lineId: string },
  catalog: PreviewCatalog,
  allLocalGroups: readonly PreviewLocalGroup[],
) {
  const local = allLocalGroups.filter((group) => group.lineId === connection.lineId);
  const linked = local.filter((group) => group.messagingConnectionId === connection.id);
  const unbound = local.filter((group) => group.messagingConnectionId === null);
  const foreign = local.filter((group) => group.messagingConnectionId !== null && group.messagingConnectionId !== connection.id);
  const byId = indexBy(linked, (group) => group.providerGroupId);
  const byUid = indexBy(linked, (group) => group.providerGroupUid);
  const foreignById = indexBy(foreign, (group) => group.providerGroupId);
  const foreignByUid = indexBy(foreign, (group) => group.providerGroupUid);
  const byLegacyId = indexBy(unbound, (group) => group.externalId);
  const unboundById = indexBy(unbound, (group) => group.providerGroupId);
  const unboundByUid = indexBy(unbound, (group) => group.providerGroupUid);
  const byName = indexBy(
    unbound.filter((group) => !group.providerGroupId && !group.providerGroupUid),
    (group) => normalizeName(group.name),
  );
  const remoteById = indexBy(catalog.groups, (group) => group.registeredGroupId);
  const uidByRegisteredId = new Map(catalog.registeredNotVisible.map(({ registeredGroupId, uid }) => [registeredGroupId, uid]));
  for (const { registeredGroupId, uid } of catalog.groups) {
    if (registeredGroupId) uidByRegisteredId.set(registeredGroupId, uid);
  }
  const remoteByUid = indexBy(catalog.groups, (group) => group.uid);
  const eligible = catalog.complete && catalog.deviceValidated;
  const items: PreviewItem[] = [];

  for (const remote of catalog.groups) {
    const remoteId = remote.registeredGroupId;
    const idMatches = remoteId ? byId.get(remoteId) ?? [] : [];
    const uidMatches = byUid.get(remote.uid) ?? [];
    const linkedMatches = uniqueCandidates([...uidMatches, ...idMatches]);
    const foreignMatches = uniqueCandidates([...(remoteId ? foreignById.get(remoteId) ?? [] : []), ...(foreignByUid.get(remote.uid) ?? [])]);
    const unboundIdentityMatches = uniqueCandidates([
      ...(remoteId ? unboundById.get(remoteId) ?? [] : []), ...(unboundByUid.get(remote.uid) ?? []),
    ]);
    const reasons: string[] = [];
    if (foreignMatches.length > 0) reasons.push("CONFLICT_OTHER_CONNECTION");
    if (unboundIdentityMatches.length > 0) reasons.push("CONFLICT_UNBOUND_PROVIDER_IDENTITY");
    if (linkedMatches.length > 1) {
      reasons.push(idMatches.length === 1 && uidMatches.length === 1
        ? "CONFLICT_ID_UID_DIFFERENT_ROWS"
        : "CONFLICT_MULTIPLE_LOCAL_CANDIDATES");
    }
    const [match] = linkedMatches;
    if (linkedMatches.length === 1) {
      const storedId = match.providerGroupId;
      const storedIdUid = storedId ? uidByRegisteredId.get(storedId) : undefined;
      if ((storedId && remoteId && storedId !== remoteId) ||
          (storedIdUid && storedIdUid !== remote.uid) ||
          (match.providerGroupUid && match.providerGroupUid !== remote.uid)) {
        reasons.push("CONFLICT_STORED_IDENTITY_MISMATCH");
      }
    }

    if (reasons.length > 0) {
      const candidates = uniqueCandidates([...linkedMatches, ...foreignMatches, ...unboundIdentityMatches]);
      items.push({ classification: "CONFLICT", reasons, remote, candidates });
    } else if (match) {
      const reason = idMatches.length && uidMatches.length ? "MATCH_EXTERNAL_ID_AND_UID"
        : idMatches.length ? "MATCH_EXTERNAL_ID" : "MATCH_EXTERNAL_UID";
      items.push({ classification: "EXACT_MATCH", reasons: [reason], remote, candidates: [match] });
    } else {
      const legacy = remoteId ? byLegacyId.get(remoteId) ?? [] : [];
      const named = remote.name ? byName.get(normalizeName(remote.name)) ?? [] : [];
      const candidates = uniqueCandidates([...legacy, ...named]);
      if (candidates.length > 1) {
        items.push({ classification: "CONFLICT", reasons: ["CONFLICT_MULTIPLE_LOCAL_CANDIDATES"], remote, candidates });
      } else if (candidates.length === 1) {
        const suggestions = [
          ...(legacy.length ? ["POSSIBLE_LEGACY_EXTERNAL_ID"] : []),
          ...(named.length ? ["POSSIBLE_NORMALIZED_NAME"] : []),
        ];
        items.push({ classification: "POSSIBLE_MATCH", reasons: suggestions, remote, candidates });
      } else {
        items.push({ classification: "NEW", reasons: ["NO_LOCAL_MATCH"], remote, candidates: [] });
      }
    }
  }

  // An empty or unverified catalog is not evidence of absence.
  if (eligible && catalog.groups.length > 0) {
    for (const group of linked) {
      if ((group.providerGroupId && remoteById.has(group.providerGroupId)) ||
          (group.providerGroupUid && remoteByUid.has(group.providerGroupUid))) continue;
      items.push({ classification: "REMOTE_MISSING", reasons: ["REMOTE_NOT_FOUND"], remote: null, candidates: [group] });
    }
  }

  const count = (classification: Classification) => items.filter((item) => item.classification === classification).length;
  const registeredVisible = catalog.groups.filter((group) => group.registrationStatus === "REGISTERED").length;
  const registeredNotVisibleRelevant = catalog.registeredNotVisible.filter(({ uid, registeredGroupId }) =>
    byUid.has(uid) || byId.has(registeredGroupId)).length;
  const summary = {
    remoteVisibleTotal: catalog.groups.length,
    registeredTotal: catalog.registeredTotal,
    registeredVisible,
    visibleUnregistered: catalog.groups.length - registeredVisible,
    registeredNotVisible: catalog.registeredNotVisible.length,
    registeredNotVisibleRelevant,
    exactMatches: count("EXACT_MATCH"),
    newGroups: count("NEW"),
    possibleMatches: count("POSSIBLE_MATCH"),
    conflicts: count("CONFLICT"),
    remoteMissing: count("REMOTE_MISSING"),
  };
  return {
    localCount: local.length,
    remoteCount: catalog.groups.length,
    summary,
    items,
    safeToApply: eligible && catalog.groups.length > 0 && catalog.warnings.length === 0 &&
      summary.visibleUnregistered === 0 && summary.registeredNotVisibleRelevant === 0 &&
      summary.conflicts === 0 && summary.possibleMatches === 0 && summary.remoteMissing === 0,
  };
}

export type PreviewConnection = Pick<MessagingConnectionRecord, "id" | "lineId" | "provider" | "status" | "externalDeviceId">;

interface PreviewRepository {
  getConnection(id: string): Promise<PreviewConnection | null>;
  listPreviewGroups(lineId: string): Promise<PreviewLocalGroup[]>;
}

interface PreviewDirectory {
  readGroupCatalog(deviceId: string | null): Promise<GroupCatalog>;
}

export async function readVerifiedGroupCatalog(
  repository: Pick<PreviewRepository, "getConnection">, directory: PreviewDirectory, connectionId: string,
) {
  const connection = await repository.getConnection(connectionId);
  if (!connection) throw new AppError(404, "MESSAGING_CONNECTION_NOT_FOUND", "No existe la conexión de mensajería");
  if (connection.provider !== "FUNNELCHAT") {
    throw new AppError(409, "MESSAGING_PROVIDER_NOT_SUPPORTED", "La conexión no pertenece a Funnelchat");
  }
  if (connection.status !== "ACTIVE") throw new AppError(409, "MESSAGING_CONNECTION_INACTIVE", "La conexión está inactiva");
  if (!connection.externalDeviceId?.trim()) throw new AppError(409, "FUNNELCHAT_DEVICE_ID_REQUIRED", "La conexión no tiene dispositivo externo");
  const catalog = await directory.readGroupCatalog(connection.externalDeviceId);
  if (!catalog.deviceValidated || catalog.device.id !== connection.externalDeviceId.trim() ||
      catalog.groups.some(({ queriedDeviceId }) => queriedDeviceId !== catalog.device.id)) {
    throw new AppError(502, "FUNNELCHAT_INCOMPLETE_CATALOG", "El catálogo o su dispositivo no se pudieron verificar");
  }
  return { connection, catalog };
}

export class FunnelchatGroupSyncPreviewService {
  constructor(private readonly repository: PreviewRepository, private readonly directory: PreviewDirectory) {}

  async preview(connectionId: string) {
    const { connection, catalog } = await readVerifiedGroupCatalog(this.repository, this.directory, connectionId);
    const local = await this.repository.listPreviewGroups(connection.lineId);
    const comparison = buildGroupSyncPreview(connection, catalog, local);
    return {
      connection: { id: connection.id, lineId: connection.lineId, provider: connection.provider, status: connection.status },
      device: { id: catalog.device.id, alias: catalog.device.alias, phoneLast4: catalog.device.phoneLast4,
        connected: catalog.device.connected, provider: catalog.device.provider },
      catalog: {
        complete: catalog.complete, pageCount: catalog.pageCount, rawCount: catalog.rawCount,
        registeredPageCount: catalog.registeredPageCount, queriedDeviceId: catalog.device.id, warnings: catalog.warnings,
      },
      ...comparison,
      safeToApply: comparison.safeToApply && catalog.device.connected === true && catalog.warnings.length === 0,
    };
  }
}
