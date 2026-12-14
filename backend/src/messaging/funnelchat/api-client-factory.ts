import { Funnelchat } from "@funnelchat-hq/sdk";
import { FunnelchatApiTransport } from "./api-transport.js";
import { FunnelchatGroupDiscoveryService } from "./directory.js";

function createClient(apiKey = process.env.FUNNELCHAT_API_KEY): Funnelchat {
  if (!apiKey?.trim()) {
    throw new Error("FUNNELCHAT_API_KEY_REQUIRED");
  }

  return new Funnelchat({ apiKey: apiKey.trim(), maxRetries: 0, timeoutMs: 12_000 });
}

export function createFunnelchatApiTransportFromEnv(apiKey?: string): FunnelchatApiTransport {
  return new FunnelchatApiTransport(createClient(apiKey));
}

export function createFunnelchatGroupDiscovery(apiKey?: string): FunnelchatGroupDiscoveryService {
  return new FunnelchatGroupDiscoveryService(createClient(apiKey));
}
