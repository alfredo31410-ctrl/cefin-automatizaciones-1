import type { FunnelchatGroupSnapshot } from "../types.js";

export interface FunnelchatConnectionReference {
  connectionId: string;
  externalAccountId: string | null;
  externalDeviceId: string | null;
  credentialReference: string | null;
}

/**
 * Read-only boundary for V3.1. A future MCP or Private API adapter can implement
 * this contract without changing group synchronization or the Worker domain.
 */
export interface FunnelchatTransport {
  listGroups(connection: FunnelchatConnectionReference): Promise<FunnelchatGroupSnapshot[]>;
}
