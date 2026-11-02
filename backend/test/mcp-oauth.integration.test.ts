import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FetchLike } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { McpClientFactory } from "../src/mcp/client-factory.js";
import { McpEncryption } from "../src/mcp/encryption.js";
import { McpOAuthService } from "../src/mcp/oauth-service.js";
import { PersistentOAuthClientProvider, createInitialFlowPayload } from "../src/mcp/oauth-provider.js";
import { InProcessRefreshCoordinator } from "../src/mcp/refresh-coordinator.js";
import { InMemoryMcpOAuthRepository } from "./support/in-memory-mcp-repository.js";

const connectionId = "30000000-0000-4000-8000-000000000001";
const userId = "00000000-0000-4000-8000-000000000001";
const endpoint = new URL("https://mcp.test/mcp");
const issuer = "https://auth.test";
const callbackUrl = "https://api.test/api/v1/integrations/funnelchat/oauth/callback";

type RegistrationMode = "dcr" | "cimd" | "pre-registered";
type ProtocolMode = "modern" | "legacy";

class FakeOAuthMcpServer {
  readonly requests: Array<{ url: string; method: string; authorization: string | null }> = [];
  readonly tokenRequests: URLSearchParams[] = [];
  registrations = 0;
  acceptedAccessToken = "access-one";
  nextAccessToken = "access-two";
  nextRefreshToken = "refresh-two";
  invalidGrant = false;
  useOidcDiscovery = false;

  constructor(
    readonly registrationMode: RegistrationMode = "dcr",
    readonly protocolMode: ProtocolMode = "modern",
  ) {}

  readonly fetch: FetchLike = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    this.requests.push({ url: url.toString(), method: request.method, authorization: request.headers.get("authorization") });

    if (url.origin === endpoint.origin && url.pathname === endpoint.pathname) return this.handleMcp(request);
    if (url.origin === endpoint.origin && url.pathname.includes(".well-known/oauth-protected-resource")) {
      return this.json({ resource: endpoint.toString(), authorization_servers: [issuer] });
    }
    if (url.origin === issuer && url.pathname.includes(".well-known/oauth-authorization-server")) {
      if (this.useOidcDiscovery) return new Response(null, { status: 404 });
      return this.json(this.authorizationMetadata());
    }
    if (url.origin === issuer && url.pathname.includes(".well-known/openid-configuration")) {
      return this.json(this.authorizationMetadata());
    }
    if (url.toString() === `${issuer}/register`) {
      this.registrations += 1;
      const registration = JSON.parse(await request.text()) as Record<string, unknown>;
      return this.json({ ...registration, client_id: "dcr-client", token_endpoint_auth_method: "none", issuer });
    }
    if (url.toString() === `${issuer}/token`) return this.handleToken(request);
    throw new Error(`Fake server received unexpected URL ${url.toString()}`);
  };

  private authorizationMetadata(): Record<string, unknown> {
    return {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      ...(this.registrationMode === "dcr" ? { registration_endpoint: `${issuer}/register` } : {}),
      ...(this.registrationMode === "cimd" ? { client_id_metadata_document_supported: true } : {}),
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      jwks_uri: `${issuer}/jwks`,
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
    };
  }

  private async handleMcp(request: Request): Promise<Response> {
    if (request.headers.get("authorization") !== `Bearer ${this.acceptedAccessToken}`) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: {
          "content-type": "application/json",
          "www-authenticate": `Bearer resource_metadata="${endpoint.origin}/.well-known/oauth-protected-resource/mcp"`,
        },
      });
    }

    if (request.method === "GET") return new Response(null, { status: 405 });
    const payload = JSON.parse(await request.text()) as { jsonrpc: string; id?: number | string; method: string };
    if (payload.method === "server/discover") {
      if (this.protocolMode === "legacy") {
        return this.json({ jsonrpc: "2.0", id: payload.id, error: { code: -32601, message: "Method not found" } });
      }
      return this.json({
        jsonrpc: "2.0",
        id: payload.id,
        result: {
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake-mcp", version: "1.0.0" } },
        },
      });
    }
    if (payload.method === "initialize") {
      return this.json({
        jsonrpc: "2.0",
        id: payload.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } },
      });
    }
    if (payload.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (payload.method === "tools/call") {
      return this.json({ jsonrpc: "2.0", id: payload.id, result: { resultType: "complete", content: [{ type: "text", text: "ok" }] } });
    }
    return this.json({ jsonrpc: "2.0", id: payload.id, error: { code: -32601, message: "Method not found" } });
  }

  private async handleToken(request: Request): Promise<Response> {
    const params = new URLSearchParams(await request.text());
    this.tokenRequests.push(params);
    if (params.get("grant_type") === "refresh_token") {
      if (this.invalidGrant) return this.json({ error: "invalid_grant" }, 400);
      this.acceptedAccessToken = this.nextAccessToken;
      return this.json({
        access_token: this.nextAccessToken,
        refresh_token: this.nextRefreshToken,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (!params.get("code_verifier")) return this.json({ error: "invalid_grant" }, 400);
    return this.json({ access_token: "access-one", refresh_token: "refresh-one", token_type: "Bearer", expires_in: 3600 });
  }

  private json(value: unknown, status = 200): Response {
    return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  }
}

function createFixture(server: FakeOAuthMcpServer, clientMetadataUrl?: string) {
  const repository = new InMemoryMcpOAuthRepository(connectionId);
  const encryption = new McpEncryption(new Map([[1, randomBytes(32)]]), 1);
  const coordinator = new InProcessRefreshCoordinator();
  const factory = new McpClientFactory({
    endpoint,
    connectTimeoutMs: 2_000,
    requestTimeoutMs: 2_000,
    refreshCoordinator: coordinator,
    fetch: server.fetch,
  });
  const service = new McpOAuthService({
    repository,
    encryption,
    clientFactory: factory,
    redirectUrl: callbackUrl,
    clientName: "CEFIN Test",
    clientMetadataUrl,
    stateTtlSeconds: 600,
    allowedIssuers: new Set([issuer]),
  });
  return { repository, encryption, coordinator, factory, service };
}

async function authorize(server: FakeOAuthMcpServer, clientMetadataUrl?: string) {
  const fixture = createFixture(server, clientMetadataUrl);
  const started = await fixture.service.start(connectionId, userId);
  const authorizationUrl = new URL(started.authorizationUrl);
  const state = authorizationUrl.searchParams.get("state")!;
  const result = await fixture.service.callback(new URLSearchParams({ code: "authorization-code", state, iss: issuer }));
  return { ...fixture, authorizationUrl, result };
}

describe("headless MCP OAuth with simulated servers", () => {
  it("completa PRM, metadata, DCR, PKCE, callback, persistencia y MCP modern sin red externa", async () => {
    const server = new FakeOAuthMcpServer("dcr", "modern");
    const { repository, encryption, factory, authorizationUrl, result } = await authorize(server);

    expect(result).toBe("success");
    expect(server.registrations).toBe(1);
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const verifier = server.tokenRequests[0]?.get("code_verifier");
    expect(verifier).toBeTruthy();
    expect(createHash("sha256").update(verifier!).digest("base64url")).toBe(authorizationUrl.searchParams.get("code_challenge"));

    const connection = repository.connections.get(connectionId)!;
    expect(connection.authorizationStatus).toBe("AUTHORIZED");
    expect(connection.credentialReference).toMatch(/^[0-9a-f-]{36}$/u);
    expect(connection.credentialReference).not.toContain("access");
    const credential = repository.credentials.get(connection.credentialReference!)!;
    expect(JSON.stringify(credential)).not.toContain("access-one");
    expect(JSON.stringify(credential)).not.toContain("refresh-one");
    expect(JSON.stringify(repository.events)).not.toContain("access-one");
    expect(JSON.stringify(repository.events)).not.toContain("refresh-one");
    expect(JSON.stringify(repository.events)).not.toContain("authorization-code");

    const restartedProvider = new PersistentOAuthClientProvider({
      repository,
      encryption,
      storage: { kind: "credential", reference: credential.id },
      redirectUrl: callbackUrl,
      clientName: "CEFIN Test",
    });
    await factory.withAuthorizedClient(credential.id, restartedProvider, async (handle) => {
      const response = await handle.callAllowedTool("check_account_health");
      expect(response.content).toEqual([{ type: "text", text: "ok" }]);
    });
    expect(server.requests.some((request) => request.authorization === "Bearer access-one")).toBe(true);
  });

  it("usa CIMD cuando el authorization server lo anuncia y soporta OIDC discovery", async () => {
    const server = new FakeOAuthMcpServer("cimd", "modern");
    server.useOidcDiscovery = true;
    const metadataUrl = "https://api.test/oauth/client-metadata.json";
    const { authorizationUrl } = await authorize(server, metadataUrl);

    expect(server.registrations).toBe(0);
    expect(authorizationUrl.searchParams.get("client_id")).toBe(metadataUrl);
    expect(server.requests.some(({ url }) => url.includes("openid-configuration"))).toBe(true);
  });

  it("reutiliza un cliente pre-registrado sin DCR", async () => {
    const server = new FakeOAuthMcpServer("pre-registered", "modern");
    const { repository, encryption, factory } = createFixture(server);
    const flowId = randomUUID();
    const state = "pre-state";
    await repository.createAuthorizationFlow({
      id: flowId,
      messagingConnectionId: connectionId,
      initiatedByUserId: userId,
      stateHash: createHash("sha256").update(state).digest("hex"),
      redirectUri: callbackUrl,
      expiresAt: new Date(Date.now() + 60_000),
      ...encryption.encrypt({
        ...createInitialFlowPayload(),
        lastIssuer: issuer,
        clientInformationByIssuer: { [issuer]: { client_id: "pre-registered-client", issuer } },
      }, `oauth-flow:${flowId}`),
    });
    const provider = new PersistentOAuthClientProvider({ repository, encryption, storage: { kind: "flow", id: flowId, state }, redirectUrl: callbackUrl, clientName: "CEFIN Test" });
    const handle = factory.create(provider);
    await expect(handle.connect()).rejects.toSatisfy((error: unknown) => error instanceof Error);

    expect(provider.getAuthorizationUrl()?.searchParams.get("client_id")).toBe("pre-registered-client");
    expect(server.registrations).toBe(0);
  });

  it("negocia la era legacy cuando server/discover no está disponible", async () => {
    const server = new FakeOAuthMcpServer("dcr", "legacy");
    const { repository, encryption, factory } = await authorize(server);
    const reference = repository.connections.get(connectionId)!.credentialReference!;
    const provider = new PersistentOAuthClientProvider({ repository, encryption, storage: { kind: "credential", reference }, redirectUrl: callbackUrl, clientName: "CEFIN Test" });
    await factory.withAuthorizedClient(reference, provider, async (handle) => {
      expect(handle.client.getProtocolEra()).toBe("legacy");
    });
  });

  it("refresca, persiste refresh token rotado y marca REAUTH_REQUIRED ante invalid_grant", async () => {
    const server = new FakeOAuthMcpServer();
    const { repository, encryption, factory } = await authorize(server);
    const reference = repository.connections.get(connectionId)!.credentialReference!;
    const makeProvider = () => new PersistentOAuthClientProvider({ repository, encryption, storage: { kind: "credential", reference }, redirectUrl: callbackUrl, clientName: "CEFIN Test" });

    server.acceptedAccessToken = "access-two";
    await factory.withAuthorizedClient(reference, makeProvider(), async () => undefined);
    expect((await makeProvider().tokens())?.refresh_token).toBe("refresh-two");

    server.acceptedAccessToken = "access-three";
    server.invalidGrant = true;
    await expect(factory.withAuthorizedClient(reference, makeProvider(), async () => undefined)).rejects.toBeInstanceOf(Error);
    expect(repository.connections.get(connectionId)?.authorizationStatus).toBe("REAUTH_REQUIRED");
  });

  it("rechaza state expirado y replay antes de intercambiar otro código", async () => {
    const server = new FakeOAuthMcpServer();
    const now = new Date("2026-01-01T00:00:00.000Z");
    let clock = now;
    const fixture = createFixture(server);
    const service = new McpOAuthService({
      repository: fixture.repository,
      encryption: fixture.encryption,
      clientFactory: fixture.factory,
      redirectUrl: callbackUrl,
      clientName: "CEFIN Test",
      stateTtlSeconds: 60,
      allowedIssuers: new Set([issuer]),
      now: () => clock,
    });
    const started = await service.start(connectionId, userId);
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    await expect(service.callback(new URLSearchParams({ code: "code", state: "incorrect-state", iss: issuer }))).rejects.toMatchObject({ code: "OAUTH_STATE_INVALID" });
    clock = new Date(now.getTime() + 61_000);
    await expect(service.callback(new URLSearchParams({ code: "code", state, iss: issuer }))).rejects.toMatchObject({ code: "OAUTH_STATE_INVALID" });

    const second = await fixture.service.start(connectionId, userId);
    const secondState = new URL(second.authorizationUrl).searchParams.get("state")!;
    await fixture.service.callback(new URLSearchParams({ code: "code", state: secondState, iss: issuer }));
    await expect(fixture.service.callback(new URLSearchParams({ code: "code-2", state: secondState, iss: issuer }))).rejects.toMatchObject({ code: "OAUTH_STATE_INVALID" });
  });

  it("rechaza issuer mismatch del callback y una conexión eliminada", async () => {
    const mismatchServer = new FakeOAuthMcpServer();
    const mismatchFixture = createFixture(mismatchServer);
    const mismatchService = new McpOAuthService({
      repository: mismatchFixture.repository,
      encryption: mismatchFixture.encryption,
      clientFactory: mismatchFixture.factory,
      redirectUrl: callbackUrl,
      clientName: "CEFIN Test",
      stateTtlSeconds: 600,
      allowedIssuers: new Set(),
    });
    const mismatchStart = await mismatchService.start(connectionId, userId);
    const mismatchState = new URL(mismatchStart.authorizationUrl).searchParams.get("state")!;
    expect(await mismatchService.callback(new URLSearchParams({ code: "code", state: mismatchState, iss: "https://evil.test" }))).toBe("error");
    expect(mismatchFixture.repository.connections.get(connectionId)?.authorizationStatus).toBe("ERROR");

    const deletedServer = new FakeOAuthMcpServer();
    const deletedFixture = createFixture(deletedServer);
    const deletedStart = await deletedFixture.service.start(connectionId, userId);
    const deletedState = new URL(deletedStart.authorizationUrl).searchParams.get("state")!;
    deletedFixture.repository.connections.delete(connectionId);
    await expect(deletedFixture.service.callback(new URLSearchParams({ code: "code", state: deletedState, iss: issuer }))).rejects.toMatchObject({ code: "OAUTH_CONNECTION_INVALID" });
  });
});
