import type {
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { McpAuthorizationStatus } from "../domain/types.js";
import type { EncryptedEnvelope } from "./encryption.js";

export const MCP_AUTH_EVENTS = {
  started: "MCP_AUTH_STARTED",
  authorized: "MCP_AUTHORIZED",
  reauthRequired: "MCP_REAUTH_REQUIRED",
  revoked: "MCP_AUTH_REVOKED",
  failed: "MCP_AUTH_FAILED",
} as const;

export interface McpOAuthPayload {
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
  lastIssuer?: string;
  clientInformationByIssuer: Record<string, StoredOAuthClientInformation>;
  tokensByIssuer: Record<string, StoredOAuthTokens>;
}

export function emptyOAuthPayload(): McpOAuthPayload {
  return { clientInformationByIssuer: {}, tokensByIssuer: {} };
}

export interface McpConnectionReference {
  id: string;
  lineId: string;
  provider: string;
  authorizationStatus: McpAuthorizationStatus;
  credentialReference: string | null;
}

export interface McpCredentialRecord extends EncryptedEnvelope {
  id: string;
  provider: string;
  version: number;
}

export interface OAuthAuthorizationFlowRecord extends EncryptedEnvelope {
  id: string;
  messagingConnectionId: string;
  initiatedByUserId: string;
  stateHash: string;
  issuer: string | null;
  redirectUri: string;
  expiresAt: Date;
  usedAt: Date | null;
}

export interface CreateAuthorizationFlowInput extends EncryptedEnvelope {
  id: string;
  messagingConnectionId: string;
  initiatedByUserId: string;
  stateHash: string;
  redirectUri: string;
  expiresAt: Date;
}

export interface McpOAuthRepository {
  getConnection(id: string): Promise<McpConnectionReference | null>;
  createAuthorizationFlow(input: CreateAuthorizationFlowInput): Promise<void>;
  getAuthorizationFlow(id: string): Promise<OAuthAuthorizationFlowRecord | null>;
  claimAuthorizationFlow(stateHash: string, now: Date): Promise<OAuthAuthorizationFlowRecord | null>;
  updateAuthorizationFlow(id: string, envelope: EncryptedEnvelope, issuer?: string): Promise<void>;
  markAuthorizationFailed(flowId: string, description: string): Promise<void>;
  completeAuthorization(flowId: string, credentialId: string, envelope: EncryptedEnvelope): Promise<string>;
  revokeAuthorization(connectionId: string, userId: string): Promise<void>;
  getCredential(reference: string): Promise<McpCredentialRecord | null>;
  compareAndSwapCredential(reference: string, expectedVersion: number, envelope: EncryptedEnvelope): Promise<boolean>;
  markReauthorizationRequired(reference: string, reason: string): Promise<void>;
}

export interface McpRefreshCoordinator {
  runExclusive<T>(credentialReference: string, task: () => Promise<T>): Promise<T>;
}
