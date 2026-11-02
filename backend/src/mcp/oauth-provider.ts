import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { McpEncryption } from "./encryption.js";
import { emptyOAuthPayload, type McpOAuthPayload, type McpOAuthRepository } from "./types.js";

type ProviderStorage =
  | { kind: "flow"; id: string; state: string }
  | { kind: "credential"; reference: string };

export interface PersistentOAuthProviderOptions {
  repository: McpOAuthRepository;
  encryption: McpEncryption;
  storage: ProviderStorage;
  redirectUrl: string;
  clientName: string;
  clientMetadataUrl?: string;
}

export class McpReauthorizationRequiredError extends Error {
  constructor() {
    super("La conexión MCP requiere autorización administrativa");
    this.name = "McpReauthorizationRequiredError";
  }
}

export class PersistentOAuthClientProvider implements OAuthClientProvider {
  readonly redirectUrl: string;
  readonly clientMetadataUrl?: string;
  readonly clientMetadata: OAuthClientMetadata;
  private authorizationUrl?: URL;

  constructor(private readonly options: PersistentOAuthProviderOptions) {
    this.redirectUrl = options.redirectUrl;
    this.clientMetadataUrl = options.clientMetadataUrl;
    this.clientMetadata = {
      client_name: options.clientName,
      redirect_uris: [options.redirectUrl],
      response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
      application_type: "web",
    };
  }

  state(): string {
    if (this.options.storage.kind !== "flow") throw new McpReauthorizationRequiredError();
    return this.options.storage.state;
  }

  async clientInformation(ctx?: OAuthClientInformationContext): Promise<StoredOAuthClientInformation | undefined> {
    const payload = await this.loadPayload();
    const issuer = ctx?.issuer ?? payload.lastIssuer;
    return issuer ? payload.clientInformationByIssuer[issuer] : undefined;
  }

  async saveClientInformation(info: StoredOAuthClientInformation, ctx?: OAuthClientInformationContext): Promise<void> {
    const issuer = ctx?.issuer ?? info.issuer;
    if (!issuer) throw new Error("El SDK no proporcionó issuer para el registro OAuth");
    await this.mutatePayload((payload) => {
      payload.clientInformationByIssuer[issuer] = info;
      payload.lastIssuer = issuer;
    });
  }

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    const payload = await this.loadPayload();
    const issuer = ctx?.issuer ?? payload.lastIssuer ?? Object.keys(payload.tokensByIssuer)[0];
    return issuer ? payload.tokensByIssuer[issuer] : undefined;
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> {
    const issuer = ctx?.issuer ?? tokens.issuer;
    if (!issuer) throw new Error("El SDK no proporcionó issuer para los tokens OAuth");
    await this.mutatePayload((payload) => {
      payload.tokensByIssuer[issuer] = tokens;
      payload.lastIssuer = issuer;
    });
  }

  redirectToAuthorization(url: URL): void {
    if (this.options.storage.kind !== "flow") throw new McpReauthorizationRequiredError();
    this.authorizationUrl = new URL(url);
  }

  getAuthorizationUrl(): URL | undefined {
    return this.authorizationUrl ? new URL(this.authorizationUrl) : undefined;
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    if (this.options.storage.kind !== "flow") throw new McpReauthorizationRequiredError();
    await this.mutatePayload((payload) => { payload.codeVerifier = codeVerifier; });
  }

  async codeVerifier(): Promise<string> {
    const verifier = (await this.loadPayload()).codeVerifier;
    if (!verifier) throw new Error("El flujo OAuth no contiene un PKCE verifier");
    return verifier;
  }

  async saveDiscoveryState(discoveryState: OAuthDiscoveryState): Promise<void> {
    await this.mutatePayload((payload) => {
      payload.discoveryState = discoveryState;
      payload.lastIssuer = discoveryState.authorizationServerUrl;
    }, discoveryState.authorizationServerUrl);
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return (await this.loadPayload()).discoveryState;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    await this.mutatePayload((payload) => {
      if (scope === "all" || scope === "client") payload.clientInformationByIssuer = {};
      if (scope === "all" || scope === "tokens") payload.tokensByIssuer = {};
      if (scope === "all" || scope === "verifier") delete payload.codeVerifier;
      if (scope === "all" || scope === "discovery") delete payload.discoveryState;
    });
    if (this.options.storage.kind === "credential" && ["all", "client", "tokens"].includes(scope)) {
      await this.options.repository.markReauthorizationRequired(this.options.storage.reference, "OAUTH_CREDENTIAL_INVALID");
    }
  }

  async markReauthorizationRequired(reason: string): Promise<void> {
    if (this.options.storage.kind === "credential") {
      await this.options.repository.markReauthorizationRequired(this.options.storage.reference, reason);
    }
  }

  async credentialPayload(): Promise<McpOAuthPayload> {
    if (this.options.storage.kind !== "flow") throw new Error("Solo un flujo OAuth puede promover credenciales");
    const payload = await this.loadPayload();
    if (Object.keys(payload.tokensByIssuer).length === 0) throw new Error("El flujo OAuth no produjo tokens");
    const result: McpOAuthPayload = structuredClone(payload);
    delete result.codeVerifier;
    return result;
  }

  private async loadPayload(): Promise<McpOAuthPayload> {
    if (this.options.storage.kind === "flow") {
      const row = await this.options.repository.getAuthorizationFlow(this.options.storage.id);
      if (!row) throw new Error("Flujo OAuth no encontrado");
      return this.options.encryption.decrypt<McpOAuthPayload>(row, `oauth-flow:${row.id}`);
    }

    const row = await this.options.repository.getCredential(this.options.storage.reference);
    if (!row) throw new McpReauthorizationRequiredError();
    return this.options.encryption.decrypt<McpOAuthPayload>(row, `mcp-credential:${row.id}`);
  }

  private async mutatePayload(mutator: (payload: McpOAuthPayload) => void, issuer?: string): Promise<void> {
    if (this.options.storage.kind === "flow") {
      const row = await this.options.repository.getAuthorizationFlow(this.options.storage.id);
      if (!row) throw new Error("Flujo OAuth no encontrado");
      const payload = this.options.encryption.decrypt<McpOAuthPayload>(row, `oauth-flow:${row.id}`);
      mutator(payload);
      await this.options.repository.updateAuthorizationFlow(
        row.id,
        this.options.encryption.encrypt(payload, `oauth-flow:${row.id}`),
        issuer,
      );
      return;
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = await this.options.repository.getCredential(this.options.storage.reference);
      if (!row) throw new McpReauthorizationRequiredError();
      const payload = this.options.encryption.decrypt<McpOAuthPayload>(row, `mcp-credential:${row.id}`);
      mutator(payload);
      const updated = await this.options.repository.compareAndSwapCredential(
        row.id,
        row.version,
        this.options.encryption.encrypt(payload, `mcp-credential:${row.id}`),
      );
      if (updated) return;
    }
    throw new Error("No se pudo persistir la rotación OAuth por una actualización concurrente");
  }
}

export function createInitialFlowPayload(): McpOAuthPayload {
  return emptyOAuthPayload();
}
