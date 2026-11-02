import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { McpEncryption } from "../src/mcp/encryption.js";
import { PersistentOAuthClientProvider, createInitialFlowPayload } from "../src/mcp/oauth-provider.js";
import { InMemoryMcpOAuthRepository } from "./support/in-memory-mcp-repository.js";

const connectionId = "30000000-0000-4000-8000-000000000001";
const userId = "00000000-0000-4000-8000-000000000001";

describe("PersistentOAuthClientProvider", () => {
  it("persiste PKCE, discovery, client y tokens cifrados y sobrevive un restart", async () => {
    const repository = new InMemoryMcpOAuthRepository(connectionId);
    const encryption = new McpEncryption(new Map([[1, randomBytes(32)]]), 1);
    const flowId = randomUUID();
    await repository.createAuthorizationFlow({
      id: flowId,
      messagingConnectionId: connectionId,
      initiatedByUserId: userId,
      stateHash: "a".repeat(64),
      redirectUri: "https://api.test/callback",
      expiresAt: new Date(Date.now() + 60_000),
      ...encryption.encrypt(createInitialFlowPayload(), `oauth-flow:${flowId}`),
    });

    const first = new PersistentOAuthClientProvider({
      repository,
      encryption,
      storage: { kind: "flow", id: flowId, state: "state-value" },
      redirectUrl: "https://api.test/callback",
      clientName: "CEFIN Test",
    });
    await first.saveCodeVerifier("pkce-secret");
    await first.saveDiscoveryState({
      authorizationServerUrl: "https://auth.test",
      authorizationServerMetadata: { issuer: "https://auth.test", authorization_endpoint: "https://auth.test/authorize", token_endpoint: "https://auth.test/token", response_types_supported: ["code"] },
    });
    await first.saveClientInformation({ client_id: "client-id", client_secret: "client-secret", issuer: "https://auth.test" }, { issuer: "https://auth.test" });
    await first.saveTokens({ access_token: "access-secret", refresh_token: "refresh-secret", token_type: "bearer", issuer: "https://auth.test" }, { issuer: "https://auth.test" });

    const persisted = repository.flows.get(flowId);
    expect(JSON.stringify(persisted)).not.toContain("pkce-secret");
    expect(JSON.stringify(persisted)).not.toContain("access-secret");
    expect(JSON.stringify(persisted)).not.toContain("client-secret");

    const restarted = new PersistentOAuthClientProvider({
      repository,
      encryption,
      storage: { kind: "flow", id: flowId, state: "state-value" },
      redirectUrl: "https://api.test/callback",
      clientName: "CEFIN Test",
    });
    expect(await restarted.codeVerifier()).toBe("pkce-secret");
    expect((await restarted.tokens())?.refresh_token).toBe("refresh-secret");
    expect((await restarted.clientInformation({ issuer: "https://auth.test" }))?.client_id).toBe("client-id");
  });

  it("mantiene el refresh token rotado mediante actualización optimista", async () => {
    const repository = new InMemoryMcpOAuthRepository(connectionId);
    const encryption = new McpEncryption(new Map([[1, randomBytes(32)]]), 1);
    const credentialId = randomUUID();
    repository.credentials.set(credentialId, {
      id: credentialId,
      provider: "FUNNELCHAT",
      version: 1,
      ...encryption.encrypt({
        ...createInitialFlowPayload(),
        lastIssuer: "https://auth.test",
        tokensByIssuer: { "https://auth.test": { access_token: "old", refresh_token: "refresh-old", token_type: "bearer", issuer: "https://auth.test" } },
      }, `mcp-credential:${credentialId}`),
    });
    const connection = repository.connections.get(connectionId)!;
    connection.credentialReference = credentialId;
    connection.authorizationStatus = "AUTHORIZED";

    const provider = new PersistentOAuthClientProvider({
      repository,
      encryption,
      storage: { kind: "credential", reference: credentialId },
      redirectUrl: "https://api.test/callback",
      clientName: "CEFIN Test",
    });
    await provider.saveTokens({ access_token: "new", refresh_token: "refresh-rotated", token_type: "bearer", issuer: "https://auth.test" });

    expect((await provider.tokens())?.refresh_token).toBe("refresh-rotated");
    expect(repository.credentials.get(credentialId)?.version).toBe(2);
  });
});
