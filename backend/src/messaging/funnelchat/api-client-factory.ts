import { Funnelchat } from "@funnelchat-hq/sdk";
import { FunnelchatApiTransport } from "./api-transport.js";

export function createFunnelchatApiTransportFromEnv(): FunnelchatApiTransport {
  if (!process.env.FUNNELCHAT_API_KEY) {
    throw new Error("FUNNELCHAT_API_KEY_REQUIRED");
  }

  return new FunnelchatApiTransport(new Funnelchat());
}