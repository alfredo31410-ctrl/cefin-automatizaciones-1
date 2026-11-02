import { and, eq, gt, isNull } from "drizzle-orm";
import type { AppDatabaseClient } from "../db/client.js";
import {
  eventLogs,
  mcpCredentials,
  messagingConnections,
  oauthAuthorizationFlows,
} from "../db/schema.js";
import { AppError } from "../domain/errors.js";
import type { EncryptedEnvelope } from "./encryption.js";
import {
  MCP_AUTH_EVENTS,
  type CreateAuthorizationFlowInput,
  type McpConnectionReference,
  type McpCredentialRecord,
  type McpOAuthRepository,
  type OAuthAuthorizationFlowRecord,
} from "./types.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function mapConnection(row: typeof messagingConnections.$inferSelect): McpConnectionReference {
  return {
    id: row.id,
    lineId: row.lineId,
    provider: row.provider,
    authorizationStatus: row.authorizationStatus,
    credentialReference: row.credentialReference ?? null,
  };
}

function mapFlow(row: typeof oauthAuthorizationFlows.$inferSelect): OAuthAuthorizationFlowRecord {
  return {
    ...row,
    issuer: row.issuer ?? null,
    usedAt: row.usedAt ?? null,
  };
}

function mapCredential(row: typeof mcpCredentials.$inferSelect): McpCredentialRecord {
  return row;
}

export class PostgresMcpOAuthRepository implements McpOAuthRepository {
  constructor(private readonly db: AppDatabaseClient) {}

  async getConnection(id: string): Promise<McpConnectionReference | null> {
    const [row] = await this.db.select().from(messagingConnections).where(eq(messagingConnections.id, id)).limit(1);
    return row ? mapConnection(row) : null;
  }

  async createAuthorizationFlow(input: CreateAuthorizationFlowInput): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [connection] = await tx.select().from(messagingConnections)
        .where(eq(messagingConnections.id, input.messagingConnectionId)).limit(1);
      if (!connection || connection.provider !== "FUNNELCHAT") {
        throw new AppError(404, "MESSAGING_CONNECTION_NOT_FOUND", "Conexión de mensajería no encontrada");
      }

      await tx.insert(oauthAuthorizationFlows).values(input);
      await tx.update(messagingConnections).set({
        authorizationStatus: "AUTHORIZING",
        updatedAt: new Date(),
      }).where(eq(messagingConnections.id, connection.id));
      await tx.insert(eventLogs).values({
        lineId: connection.lineId,
        userId: input.initiatedByUserId,
        event: MCP_AUTH_EVENTS.started,
        description: "Se inició la autorización MCP de la conexión de mensajería.",
        metadata: { messagingConnectionId: connection.id, provider: connection.provider },
      });
    });
  }

  async getAuthorizationFlow(id: string): Promise<OAuthAuthorizationFlowRecord | null> {
    const [row] = await this.db.select().from(oauthAuthorizationFlows)
      .where(eq(oauthAuthorizationFlows.id, id)).limit(1);
    return row ? mapFlow(row) : null;
  }

  async claimAuthorizationFlow(stateHash: string, now: Date): Promise<OAuthAuthorizationFlowRecord | null> {
    const [row] = await this.db.update(oauthAuthorizationFlows).set({ usedAt: now, updatedAt: now }).where(and(
      eq(oauthAuthorizationFlows.stateHash, stateHash),
      isNull(oauthAuthorizationFlows.usedAt),
      gt(oauthAuthorizationFlows.expiresAt, now),
    )).returning();
    return row ? mapFlow(row) : null;
  }

  async updateAuthorizationFlow(id: string, envelope: EncryptedEnvelope, issuer?: string): Promise<void> {
    const values = { ...envelope, updatedAt: new Date(), ...(issuer ? { issuer } : {}) };
    const [updated] = await this.db.update(oauthAuthorizationFlows).set(values)
      .where(eq(oauthAuthorizationFlows.id, id)).returning({ id: oauthAuthorizationFlows.id });
    if (!updated) throw new Error("Flujo OAuth no encontrado");
  }

  async markAuthorizationFailed(flowId: string, description: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [flow] = await tx.select().from(oauthAuthorizationFlows)
        .where(eq(oauthAuthorizationFlows.id, flowId)).limit(1);
      if (!flow) return;
      const [connection] = await tx.update(messagingConnections).set({ authorizationStatus: "ERROR", updatedAt: new Date() })
        .where(eq(messagingConnections.id, flow.messagingConnectionId)).returning();
      if (!connection) return;
      await tx.insert(eventLogs).values({
        lineId: connection.lineId,
        userId: flow.initiatedByUserId,
        event: MCP_AUTH_EVENTS.failed,
        description,
        metadata: { messagingConnectionId: connection.id, provider: connection.provider },
      });
    });
  }

  async completeAuthorization(flowId: string, credentialId: string, envelope: EncryptedEnvelope): Promise<string> {
    return this.db.transaction(async (tx) => {
      const [flow] = await tx.select().from(oauthAuthorizationFlows)
        .where(eq(oauthAuthorizationFlows.id, flowId)).limit(1);
      if (!flow?.usedAt) throw new Error("El flujo OAuth no fue reclamado");
      const [connection] = await tx.select().from(messagingConnections)
        .where(eq(messagingConnections.id, flow.messagingConnectionId)).limit(1);
      if (!connection || connection.provider !== "FUNNELCHAT") throw new Error("Conexión OAuth inválida");

      await tx.insert(mcpCredentials).values({ id: credentialId, provider: connection.provider, ...envelope });
      await tx.update(messagingConnections).set({
        credentialReference: credentialId,
        authorizationStatus: "AUTHORIZED",
        updatedAt: new Date(),
      }).where(eq(messagingConnections.id, connection.id));
      await tx.insert(eventLogs).values({
        lineId: connection.lineId,
        userId: flow.initiatedByUserId,
        event: MCP_AUTH_EVENTS.authorized,
        description: "La conexión MCP fue autorizada correctamente.",
        metadata: { messagingConnectionId: connection.id, provider: connection.provider },
      });

      const previousReference = connection.credentialReference;
      if (previousReference && previousReference !== credentialId && uuidPattern.test(previousReference)) {
        await tx.delete(mcpCredentials).where(eq(mcpCredentials.id, previousReference));
      }
      return credentialId;
    });
  }

  async revokeAuthorization(connectionId: string, userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [connection] = await tx.select().from(messagingConnections)
        .where(eq(messagingConnections.id, connectionId)).limit(1);
      if (!connection || connection.provider !== "FUNNELCHAT") {
        throw new AppError(404, "MESSAGING_CONNECTION_NOT_FOUND", "Conexión de mensajería no encontrada");
      }
      await tx.update(messagingConnections).set({
        credentialReference: null,
        authorizationStatus: "REVOKED",
        updatedAt: new Date(),
      }).where(eq(messagingConnections.id, connectionId));
      if (connection.credentialReference && uuidPattern.test(connection.credentialReference)) {
        await tx.delete(mcpCredentials).where(eq(mcpCredentials.id, connection.credentialReference));
      }
      await tx.insert(eventLogs).values({
        lineId: connection.lineId,
        userId,
        event: MCP_AUTH_EVENTS.revoked,
        description: "Las credenciales MCP locales fueron revocadas.",
        metadata: { messagingConnectionId: connection.id, provider: connection.provider, remoteRevocation: false },
      });
    });
  }

  async getCredential(reference: string): Promise<McpCredentialRecord | null> {
    if (!uuidPattern.test(reference)) return null;
    const [row] = await this.db.select().from(mcpCredentials).where(eq(mcpCredentials.id, reference)).limit(1);
    return row ? mapCredential(row) : null;
  }

  async compareAndSwapCredential(reference: string, expectedVersion: number, envelope: EncryptedEnvelope): Promise<boolean> {
    if (!uuidPattern.test(reference)) return false;
    const [updated] = await this.db.update(mcpCredentials).set({
      ...envelope,
      version: expectedVersion + 1,
      updatedAt: new Date(),
    }).where(and(eq(mcpCredentials.id, reference), eq(mcpCredentials.version, expectedVersion)))
      .returning({ id: mcpCredentials.id });
    return Boolean(updated);
  }

  async markReauthorizationRequired(reference: string, reason: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const connections = await tx.select().from(messagingConnections)
        .where(eq(messagingConnections.credentialReference, reference));
      if (connections.length === 0) return;
      await tx.update(messagingConnections).set({ authorizationStatus: "REAUTH_REQUIRED", updatedAt: new Date() })
        .where(eq(messagingConnections.credentialReference, reference));
      await tx.insert(eventLogs).values(connections.map((connection) => ({
        lineId: connection.lineId,
        event: MCP_AUTH_EVENTS.reauthRequired,
        description: "La conexión MCP requiere una nueva autorización administrativa.",
        metadata: { messagingConnectionId: connection.id, provider: connection.provider, reason },
      })));
    });
  }
}
