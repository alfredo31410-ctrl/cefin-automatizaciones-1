import { Funnelchat } from "@funnelchat-hq/sdk";
import {
  FunnelchatApiTransport,
  type FunnelchatReadonlyClient,
} from "./api-transport.js";

export function createFunnelchatApiTransportFromEnv(): FunnelchatApiTransport {
  if (!process.env.FUNNELCHAT_API_KEY) {
    throw new Error("FUNNELCHAT_API_KEY_REQUIRED");
  }

  const client = new Funnelchat() as unknown as FunnelchatReadonlyClient;

  return new FunnelchatApiTransport(client);
}
