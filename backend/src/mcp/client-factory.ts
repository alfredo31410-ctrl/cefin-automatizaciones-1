import {
  Client,
  OAuthError,
  OAuthErrorCode,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type FetchLike,
} from "@modelcontextprotocol/client";
import type { PersistentOAuthClientProvider } from "./oauth-provider.js";
import type { McpRefreshCoordinator } from "./types.js";

export const ALLOWED_FUNNELCHAT_TOOLS = ["check_account_health", "list_groups"] as const;
export type AllowedFunnelchatTool = (typeof ALLOWED_FUNNELCHAT_TOOLS)[number];

const allowedTools = new Set<string>(ALLOWED_FUNNELCHAT_TOOLS);

export function assertAllowedFunnelchatTool(name: string): asserts name is AllowedFunnelchatTool {
  if (!allowedTools.has(name)) throw new Error("MCP_TOOL_NOT_ALLOWED");
}

export interface McpClientFactoryOptions {
  endpoint: URL;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  refreshCoordinator: McpRefreshCoordinator;
  fetch?: FetchLike;
}

export interface McpClientHandle {
  client: Client;
  transport: StreamableHTTPClientTransport;
  connect(): Promise<void>;
  callAllowedTool(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

export class McpClientFactory {
  constructor(private readonly options: McpClientFactoryOptions) {}

  create(provider: PersistentOAuthClientProvider): McpClientHandle {
    const client = new Client(
      { name: "cefin-automatizaciones", version: "3.2.0" },
      { versionNegotiation: { mode: "auto", probe: { timeoutMs: this.options.connectTimeoutMs, maxRetries: 0 } } },
    );
    const transport = new StreamableHTTPClientTransport(this.options.endpoint, {
      authProvider: provider,
      fetch: this.options.fetch,
      onInsufficientScope: "throw",
      maxStepUpRetries: 0,
    });

    return {
      client,
      transport,
      connect: () => client.connect(transport, { timeout: this.options.connectTimeoutMs }),
      callAllowedTool: async (name, args = {}) => {
        assertAllowedFunnelchatTool(name);
        return client.callTool({ name, arguments: args }, { timeout: this.options.requestTimeoutMs });
      },
      close: () => client.close(),
    };
  }

  async withAuthorizedClient<T>(
    credentialReference: string,
    provider: PersistentOAuthClientProvider,
    operation: (handle: McpClientHandle) => Promise<T>,
  ): Promise<T> {
    return this.options.refreshCoordinator.runExclusive(credentialReference, async () => {
      const handle = this.create(provider);
      try {
        await handle.connect();
        return await operation(handle);
      } catch (error) {
        if (OAuthError.isInstance(error) && [OAuthErrorCode.InvalidGrant, OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient].includes(error.code as OAuthErrorCode)) {
          await provider.markReauthorizationRequired("OAUTH_REFRESH_REJECTED");
        }
        throw error;
      } finally {
        await handle.close().catch(() => undefined);
      }
    });
  }
}
