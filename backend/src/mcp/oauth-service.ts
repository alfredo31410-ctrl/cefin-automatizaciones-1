import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { UnauthorizedError } from "@modelcontextprotocol/client";
import { AppError } from "../domain/errors.js";
import type { McpClientFactory } from "./client-factory.js";
import type { McpEncryption } from "./encryption.js";
import { PersistentOAuthClientProvider, createInitialFlowPayload } from "./oauth-provider.js";
import type { McpOAuthPayload, McpOAuthRepository, OAuthAuthorizationFlowRecord } from "./types.js";

export interface McpOAuthController {
  start(connectionId: string, userId: string): Promise<{ authorizationUrl: string }>;
  callback(params: URLSearchParams): Promise<"success" | "error">;
  revoke(connectionId: string, userId: string): Promise<void>;
}

export interface McpOAuthServiceOptions {
  repository: McpOAuthRepository;
  encryption: McpEncryption;
  clientFactory: McpClientFactory;
  redirectUrl: string;
  clientName: string;
  clientMetadataUrl?: string;
  stateTtlSeconds: number;
  allowedIssuers: ReadonlySet<string>;
  now?: () => Date;
}

export function hashOAuthState(state: string): string {
  return createHash("sha256").update(state, "utf8").digest("hex");
}

export function safeStateMatches(state: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashOAuthState(state), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export class McpOAuthService implements McpOAuthController {
  private readonly now: () => Date;

  constructor(private readonly options: McpOAuthServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async start(connectionId: string, userId: string): Promise<{ authorizationUrl: string }> {
    const connection = await this.options.repository.getConnection(connectionId);
    if (!connection || connection.provider !== "FUNNELCHAT") {
      throw new AppError(404, "MESSAGING_CONNECTION_NOT_FOUND", "Conexión de mensajería no encontrada");
    }

    const flowId = randomUUID();
    const state = randomBytes(32).toString("base64url");
    const createdAt = this.now();
    await this.options.repository.createAuthorizationFlow({
      id: flowId,
      messagingConnectionId: connectionId,
      initiatedByUserId: userId,
      stateHash: hashOAuthState(state),
      redirectUri: this.options.redirectUrl,
      expiresAt: new Date(createdAt.getTime() + this.options.stateTtlSeconds * 1_000),
      ...this.options.encryption.encrypt(createInitialFlowPayload(), `oauth-flow:${flowId}`),
    });

    const provider = this.flowProvider(flowId, state);
    const handle = this.options.clientFactory.create(provider);
    try {
      await handle.connect();
      await this.failAndScrub(flowId, "El servidor MCP no solicitó autorización OAuth.");
      throw new AppError(409, "MCP_AUTH_NOT_REQUIRED", "El servidor MCP no inició el flujo OAuth esperado");
    } catch (error) {
      if (!UnauthorizedError.isInstance(error)) {
        if (!(error instanceof AppError)) {
          await this.failAndScrub(flowId, "No fue posible iniciar la autorización MCP.");
        }
        throw error;
      }
      const authorizationUrl = provider.getAuthorizationUrl();
      if (!authorizationUrl || authorizationUrl.protocol !== "https:") {
        await this.failAndScrub(flowId, "El servidor OAuth devolvió una URL de autorización inválida.");
        throw new AppError(502, "MCP_AUTH_URL_INVALID", "No fue posible iniciar la autorización MCP");
      }
      return { authorizationUrl: authorizationUrl.toString() };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async callback(params: URLSearchParams): Promise<"success" | "error"> {
    const state = params.get("state");
    if (!state) throw new AppError(400, "OAUTH_STATE_INVALID", "El estado OAuth no es válido");
    const flow = await this.options.repository.claimAuthorizationFlow(hashOAuthState(state), this.now());
    if (!flow || !safeStateMatches(state, flow.stateHash)) {
      throw new AppError(400, "OAUTH_STATE_INVALID", "El estado OAuth no es válido o expiró");
    }
    try {
      this.assertFlowBinding(flow);
    } catch (error) {
      await this.failAndScrub(flow.id, "El callback OAuth no coincide con el flujo iniciado.");
      throw error;
    }

    const connection = await this.options.repository.getConnection(flow.messagingConnectionId);
    if (!connection || connection.id !== flow.messagingConnectionId || connection.provider !== "FUNNELCHAT") {
      await this.failAndScrub(flow.id, "La conexión asociada al flujo OAuth ya no es válida.");
      throw new AppError(400, "OAUTH_CONNECTION_INVALID", "La conexión OAuth no es válida");
    }

    const callbackIssuer = params.get("iss");
    if (callbackIssuer && this.options.allowedIssuers.size > 0 && !this.options.allowedIssuers.has(callbackIssuer)) {
      await this.failAndScrub(flow.id, "El issuer OAuth no está autorizado.");
      throw new AppError(400, "OAUTH_ISSUER_INVALID", "El issuer OAuth no es válido");
    }

    if (params.has("error")) {
      await this.failAndScrub(flow.id, "El servidor OAuth rechazó la autorización.");
      return "error";
    }
    if (!params.get("code")) {
      await this.failAndScrub(flow.id, "El callback OAuth no incluyó un código.");
      throw new AppError(400, "OAUTH_CODE_MISSING", "El callback OAuth no es válido");
    }

    const provider = this.flowProvider(flow.id, state);
    const handle = this.options.clientFactory.create(provider);
    try {
      await handle.transport.finishAuth(params);
      const credentialId = randomUUID();
      const credentialPayload = await provider.credentialPayload();
      await this.options.repository.updateAuthorizationFlow(
        flow.id,
        this.options.encryption.encrypt(createInitialFlowPayload(), `oauth-flow:${flow.id}`),
      );
      await this.options.repository.completeAuthorization(
        flow.id,
        credentialId,
        this.options.encryption.encrypt(credentialPayload, `mcp-credential:${credentialId}`),
      );
      return "success";
    } catch {
      await this.failAndScrub(flow.id, "No fue posible completar la autorización MCP.");
      return "error";
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async revoke(connectionId: string, userId: string): Promise<void> {
    await this.options.repository.revokeAuthorization(connectionId, userId);
  }

  private flowProvider(flowId: string, state: string): PersistentOAuthClientProvider {
    return new PersistentOAuthClientProvider({
      repository: this.options.repository,
      encryption: this.options.encryption,
      storage: { kind: "flow", id: flowId, state },
      redirectUrl: this.options.redirectUrl,
      clientName: this.options.clientName,
      clientMetadataUrl: this.options.clientMetadataUrl,
    });
  }

  private assertFlowBinding(flow: OAuthAuthorizationFlowRecord): void {
    if (flow.redirectUri !== this.options.redirectUrl) {
      throw new AppError(400, "OAUTH_REDIRECT_MISMATCH", "El callback OAuth no coincide con el flujo iniciado");
    }
    const payload = this.options.encryption.decrypt<McpOAuthPayload>(flow, `oauth-flow:${flow.id}`);
    const discoveredIssuer = payload.discoveryState?.authorizationServerUrl ?? flow.issuer;
    if (this.options.allowedIssuers.size > 0 && (!discoveredIssuer || !this.options.allowedIssuers.has(discoveredIssuer))) {
      throw new AppError(400, "OAUTH_ISSUER_INVALID", "El issuer OAuth no es válido");
    }
  }

  private async failAndScrub(flowId: string, description: string): Promise<void> {
    await this.options.repository.updateAuthorizationFlow(
      flowId,
      this.options.encryption.encrypt(createInitialFlowPayload(), `oauth-flow:${flowId}`),
    ).catch(() => undefined);
    await this.options.repository.markAuthorizationFailed(flowId, description);
  }
}
