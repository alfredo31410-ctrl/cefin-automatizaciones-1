import type { FunnelchatGroupSnapshot } from "../types.js";
import type {
  FunnelchatConnectionReference,
  FunnelchatTransport,
} from "./transport.js";

export interface FunnelchatReadonlyGroup {
  id: number;
  uid: string;
  name: string;
  device_id?: number;
  deviceId?: number;
  type?: string | null;
  status?: string | number | null;
  is_api?: boolean;
  isApi?: boolean;
  origin?: string | number | null;
  [key: string]: unknown;
}

export interface FunnelchatReadonlyClient {
  groups: {
    list(): AsyncIterable<FunnelchatReadonlyGroup>;
  };
}

/**
 * Adaptador exclusivamente read-only.
 *
 * No expone métodos de envío, creación, actualización ni eliminación.
 * El cliente debe construirse fuera de esta clase con la API key server-side.
 */
export class FunnelchatApiTransport implements FunnelchatTransport {
  public readonly provider = "FUNNELCHAT";

  constructor(private readonly client: FunnelchatReadonlyClient) {}

  async listGroups(
    connection: FunnelchatConnectionReference,
  ): Promise<FunnelchatGroupSnapshot[]> {
    const expectedDeviceId = connection.externalDeviceId?.trim();

    if (!expectedDeviceId || !/^[1-9]\d*$/u.test(expectedDeviceId)) {
      throw new Error("FUNNELCHAT_DEVICE_ID_REQUIRED");
    }

    const groups: FunnelchatGroupSnapshot[] = [];

    for await (const group of this.client.groups.list()) {
      const deviceId = group.device_id ?? group.deviceId;

      if (
        !Number.isSafeInteger(group.id) ||
        group.id <= 0 ||
        typeof group.uid !== "string" ||
        group.uid.trim().length === 0 ||
        typeof group.name !== "string" ||
        typeof deviceId !== "number" ||
        !Number.isSafeInteger(deviceId) ||
        deviceId <= 0
      ) {
        throw new Error("FUNNELCHAT_INVALID_GROUP_RESPONSE");
      }
      if (String(deviceId) !== expectedDeviceId) continue;

      groups.push({
        id: group.id,
        uid: group.uid,
        name: group.name,
        deviceId,
        type: group.type ?? null,
        status: group.status ?? null,
        isApi: group.is_api ?? group.isApi ?? false,
        origin: group.origin ?? null,
        metadata: {
          source: "funnelchat-api",
        },
      });
    }

    return groups;
  }
}
