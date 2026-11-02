import type { McpAuthorizationStatus } from "../../src/domain/types.js";
import type { EncryptedEnvelope } from "../../src/mcp/encryption.js";
import type {
  CreateAuthorizationFlowInput,
  McpConnectionReference,
  McpCredentialRecord,
  McpOAuthRepository,
  OAuthAuthorizationFlowRecord,
} from "../../src/mcp/types.js";

interface MutableConnection extends McpConnectionReference {
  authorizationStatus: McpAuthorizationStatus;
}

export class InMemoryMcpOAuthRepository implements McpOAuthRepository {
  readonly connections = new Map<string, MutableConnection>();
  readonly flows = new Map<string, OAuthAuthorizationFlowRecord>();
  readonly credentials = new Map<string, McpCredentialRecord>();
  readonly events: Array<{ event: string; description: string; metadata?: Record<string, unknown> }> = [];

  constructor(connectionId = "30000000-0000-4000-8000-000000000001", lineId = "10000000-0000-4000-8000-000000000001") {
    this.connections.set(connectionId, {
      id: connectionId,
      lineId,
      provider: "FUNNELCHAT",
      authorizationStatus: "UNAUTHORIZED",
      credentialReference: null,
    });
  }

  async getConnection(id: string): Promise<McpConnectionReference | null> {
    return this.connections.get(id) ?? null;
  }

  async createAuthorizationFlow(input: CreateAuthorizationFlowInput): Promise<void> {
    const connection = this.connections.get(input.messagingConnectionId);
    if (!connection) throw new Error("connection not found");
    connection.authorizationStatus = "AUTHORIZING";
    this.flows.set(input.id, { ...input, issuer: null, usedAt: null });
    this.events.push({ event: "MCP_AUTH_STARTED", description: "started", metadata: { messagingConnectionId: connection.id } });
  }

  async getAuthorizationFlow(id: string): Promise<OAuthAuthorizationFlowRecord | null> {
    return this.flows.get(id) ?? null;
  }

  async claimAuthorizationFlow(stateHash: string, now: Date): Promise<OAuthAuthorizationFlowRecord | null> {
    const flow = [...this.flows.values()].find((item) => item.stateHash === stateHash);
    if (!flow || flow.usedAt || flow.expiresAt <= now) return null;
    flow.usedAt = now;
    return flow;
  }

  async updateAuthorizationFlow(id: string, envelope: EncryptedEnvelope, issuer?: string): Promise<void> {
    const flow = this.flows.get(id);
    if (!flow) throw new Error("flow not found");
    Object.assign(flow, envelope, issuer ? { issuer } : {});
  }

  async markAuthorizationFailed(flowId: string, description: string): Promise<void> {
    const flow = this.flows.get(flowId);
    const connection = flow ? this.connections.get(flow.messagingConnectionId) : undefined;
    if (connection) connection.authorizationStatus = "ERROR";
    this.events.push({ event: "MCP_AUTH_FAILED", description });
  }

  async completeAuthorization(flowId: string, credentialId: string, envelope: EncryptedEnvelope): Promise<string> {
    const flow = this.flows.get(flowId);
    if (!flow?.usedAt) throw new Error("unclaimed flow");
    const connection = this.connections.get(flow.messagingConnectionId);
    if (!connection) throw new Error("connection not found");
    this.credentials.set(credentialId, { id: credentialId, provider: "FUNNELCHAT", version: 1, ...envelope });
    if (connection.credentialReference) this.credentials.delete(connection.credentialReference);
    connection.credentialReference = credentialId;
    connection.authorizationStatus = "AUTHORIZED";
    this.events.push({ event: "MCP_AUTHORIZED", description: "authorized" });
    return credentialId;
  }

  async revokeAuthorization(connectionId: string): Promise<void> {
    const connection = this.connections.get(connectionId);
    if (!connection) throw new Error("connection not found");
    if (connection.credentialReference) this.credentials.delete(connection.credentialReference);
    connection.credentialReference = null;
    connection.authorizationStatus = "REVOKED";
    this.events.push({ event: "MCP_AUTH_REVOKED", description: "revoked" });
  }

  async getCredential(reference: string): Promise<McpCredentialRecord | null> {
    return this.credentials.get(reference) ?? null;
  }

  async compareAndSwapCredential(reference: string, expectedVersion: number, envelope: EncryptedEnvelope): Promise<boolean> {
    const credential = this.credentials.get(reference);
    if (!credential || credential.version !== expectedVersion) return false;
    Object.assign(credential, envelope, { version: expectedVersion + 1 });
    return true;
  }

  async markReauthorizationRequired(reference: string, reason: string): Promise<void> {
    for (const connection of this.connections.values()) {
      if (connection.credentialReference === reference) connection.authorizationStatus = "REAUTH_REQUIRED";
    }
    this.events.push({ event: "MCP_REAUTH_REQUIRED", description: "reauth", metadata: { reason } });
  }
}
