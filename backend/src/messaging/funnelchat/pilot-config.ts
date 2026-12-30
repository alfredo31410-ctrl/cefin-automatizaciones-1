import { z } from "zod";
import type { PilotTarget } from "../../domain/types.js";
import { METADATA_DEVICE_ID } from "./messaging-provider.js";

const connectionSchema = z.object({
  lineId: z.uuid(),
  deviceId: z.string().regex(/^dev_[A-Za-z0-9_-]+$/u),
  metadataDeviceId: z.string().regex(METADATA_DEVICE_ID),
  apiKey: z.string().trim().min(1),
}).strict();

export function readPilotDelivery(source: NodeJS.ProcessEnv = process.env) {
  const flag = source.FUNNELCHAT_PILOT_DELIVERY_ENABLED ?? "false";
  if (flag !== "true" && flag !== "false") throw new Error("FUNNELCHAT_PILOT_FLAG_INVALID");
  const enabled = flag === "true";
  const interval = source.FUNNELCHAT_PILOT_DEVICE_INTERVAL_MS ?? "15000";
  if (!/^\d+$/u.test(interval) || Number(interval) < 1000 || Number(interval) > 300_000) {
    throw new Error("FUNNELCHAT_PILOT_DEVICE_INTERVAL_INVALID");
  }
  const connections = z.record(z.uuid(), connectionSchema);
  let raw: unknown;
  try {
    raw = JSON.parse(source.FUNNELCHAT_PILOT_CONNECTIONS || "{}");
  } catch {
    throw new Error("FUNNELCHAT_PILOT_CONNECTIONS_INVALID");
  }
  const parsed = connections.safeParse(raw);
  if (!parsed.success) throw new Error("FUNNELCHAT_PILOT_CONNECTIONS_INVALID");
  const entries = new Map(Object.entries(parsed.data));

  return {
    enabled,
    deviceIntervalMs: Number(interval),
    connection: (lineId: string, connectionId: string, deviceId: string) => {
      const entry = entries.get(connectionId);
      return entry?.lineId === lineId && entry.deviceId === deviceId ? entry : undefined;
    },
    keyFor: (target: PilotTarget) => {
      const entry = entries.get(target.connectionId);
      if (entry?.lineId === target.lineId && entry.deviceId === target.deviceId &&
          entry.metadataDeviceId === target.metadataDeviceId) return entry.apiKey;
    },
  };
}

export type PilotDeliveryConfig = ReturnType<typeof readPilotDelivery>;
