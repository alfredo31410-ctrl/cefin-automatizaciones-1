import type { FunnelchatGroupSnapshot } from "../types.js";
import type {
  FunnelchatConnectionReference,
  FunnelchatTransport,
} from "./transport.js";

export interface FunnelchatReadonlyGroup {
  id: string | number | null;
  uid: string;
  name: string;
  device_id?: string | number | null;
  deviceId?: string | number | null;
  type?: string | null;
  status?: string | number | null;
  is_api?: unknown;
  isApi?: unknown;
  origin?: string | number | null;
}

export interface FunnelchatReadonlyClient {
  groups: {
    list(): AsyncIterable<FunnelchatReadonlyGroup>;
  };
}

function normalizeExternalId(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim() || undefined;
  }

  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }

  return undefined;
}

/** Adaptador de solo lectura para listar grupos de Funnelchat. */
export class FunnelchatApiTransport implements FunnelchatTransport {
  public readonly provider = "FUNNELCHAT";

  constructor(private readonly client: FunnelchatReadonlyClient) {}

  async listGroups(
    connection: FunnelchatConnectionReference,
  ): Promise<FunnelchatGroupSnapshot[]> {
    const expectedDeviceId = normalizeExternalId(connection.externalDeviceId);

    if (!expectedDeviceId) {
      throw new Error("FUNNELCHAT_DEVICE_ID_REQUIRED");
    }

    const groups: FunnelchatGroupSnapshot[] = [];

    for await (const group of this.client.groups.list()) {
      const deviceId = normalizeExternalId(group.deviceId ?? group.device_id);

      if (!deviceId) {
        throw new Error("FUNNELCHAT_INVALID_GROUP_RESPONSE");
      }

      if (deviceId !== expectedDeviceId) continue;

      const id = normalizeExternalId(group.id);

      if (
        !id ||
        typeof group.uid !== "string" ||
        group.uid.trim().length === 0 ||
        typeof group.name !== "string"
      ) {
        throw new Error("FUNNELCHAT_INVALID_GROUP_RESPONSE");
      }

      groups.push({
        id,
        uid: group.uid,
        name: group.name,
        deviceId,
        type: group.type ?? null,
        status: group.status ?? null,
        isApi: (group.isApi ?? group.is_api) === true,
        origin: group.origin ?? null,
        metadata: { source: "funnelchat-api" },
      });
    }

    return groups;
  }
}