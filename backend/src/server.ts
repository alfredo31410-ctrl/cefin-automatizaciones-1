import { buildApp } from "./app.js";
import { parseAllowedIssuers, parseAllowedOrigins, readEnvironment, useSecureSessionCookie } from "./config/env.js";
import { createDatabaseConnection } from "./db/client.js";
import { McpClientFactory } from "./mcp/client-factory.js";
import { McpEncryption } from "./mcp/encryption.js";
import { McpOAuthService } from "./mcp/oauth-service.js";
import { PostgresMcpOAuthRepository } from "./mcp/postgres-oauth-repository.js";
import { PostgresRefreshCoordinator } from "./mcp/refresh-coordinator.js";
import { PostgresAppRepository } from "./repositories/postgres-app-repository.js";
import { createFunnelchatApiTransportFromEnv, createFunnelchatGroupDiscovery } from "./messaging/funnelchat/api-client-factory.js";
import { FunnelchatGroupSyncService } from "./messaging/funnelchat/group-sync-service.js";
import { PostgresMessagingRepository } from "./messaging/postgres-messaging-repository.js";
import { FunnelchatGroupSyncPreviewService } from "./messaging/group-sync-preview.js";
import { readPilotDelivery } from "./messaging/funnelchat/pilot-config.js";
import { PilotRepository } from "./messaging/funnelchat/pilot-repository.js";
import { OperationalCatalogService } from "./messaging/operational-catalog-service.js";
import type { FunnelchatRoutesOptions } from "./http/funnelchat-routes.js";

async function main(): Promise<void> {
  const environment = readEnvironment();
  const connection = createDatabaseConnection(environment.DATABASE_URL);
  const appRepository = new PostgresAppRepository(connection.db);
  const messagingRepository = new PostgresMessagingRepository(connection.db);
  const funnelchat: FunnelchatRoutesOptions = {
    connections: {
      getLine: (id) => appRepository.getLine(id),
      listConnections: (lineId) => messagingRepository.listConnections(lineId),
    },
  };
  if (environment.FUNNELCHAT_API_ENABLED) {
    const discovery = createFunnelchatGroupDiscovery(environment.FUNNELCHAT_API_KEY);
    funnelchat.discovery = discovery;
    funnelchat.operationalCatalog = new OperationalCatalogService(
      connection.db, discovery, environment.FUNNELCHAT_OPERATIONAL_LINK_ENABLED,
    );
    funnelchat.previewService = new FunnelchatGroupSyncPreviewService(messagingRepository, discovery);
    if (environment.FUNNELCHAT_GROUP_SYNC_WRITE_ENABLED) {
      funnelchat.syncService = new FunnelchatGroupSyncService(
        messagingRepository, createFunnelchatApiTransportFromEnv(environment.FUNNELCHAT_API_KEY),
      );
    }
  }
  const allowedOrigins = parseAllowedOrigins(environment.APP_ORIGIN);
  const frontendOrigin = allowedOrigins[0] ?? "http://localhost:3000";
  let mcpOAuth;
  if (environment.FUNNELCHAT_MCP_ENABLED) {
    const repository = new PostgresMcpOAuthRepository(connection.db);
    const encryption = McpEncryption.fromBase64(environment.MCP_CREDENTIALS_ENCRYPTION_KEY!);
    const clientFactory = new McpClientFactory({
      endpoint: new URL(environment.FUNNELCHAT_MCP_URL!),
      connectTimeoutMs: environment.MCP_CONNECT_TIMEOUT_MS,
      requestTimeoutMs: environment.MCP_REQUEST_TIMEOUT_MS,
      refreshCoordinator: new PostgresRefreshCoordinator(connection.pool),
    });
    mcpOAuth = {
      controller: new McpOAuthService({
        repository,
        encryption,
        clientFactory,
        redirectUrl: environment.FUNNELCHAT_OAUTH_CALLBACK_URL!,
        clientName: environment.FUNNELCHAT_OAUTH_CLIENT_NAME,
        clientMetadataUrl: environment.FUNNELCHAT_OAUTH_CLIENT_METADATA_URL || undefined,
        stateTtlSeconds: environment.MCP_OAUTH_STATE_TTL_SECONDS,
        allowedIssuers: parseAllowedIssuers(environment.MCP_OAUTH_ALLOWED_ISSUERS),
      }),
      successRedirectUrl: new URL("/settings/integrations?funnelchat=authorized", frontendOrigin).toString(),
      errorRedirectUrl: new URL("/settings/integrations?funnelchat=error", frontendOrigin).toString(),
    };
  }
  const app = await buildApp({
    repository: appRepository,
    healthCheck: connection.healthCheck,
    allowedOrigins,
    sessionTtlHours: environment.SESSION_TTL_HOURS,
    secureCookie: useSecureSessionCookie(environment),
    logger: true,
    onClose: connection.close,
    mcpOAuth,
    funnelchat,
    pilot: {
      repository: new PilotRepository(connection.db), config: readPilotDelivery(),
      confirmationConfig: process.env.FUNNELCHAT_PILOT_CONFIRMATION_CONNECTIONS ? readPilotDelivery({
        FUNNELCHAT_PILOT_CONNECTIONS: process.env.FUNNELCHAT_PILOT_CONFIRMATION_CONNECTIONS,
      }) : undefined,
    },
  });

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    app.log.info({ signal }, "Shutting down");
    await app.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ host: environment.HOST, port: environment.PORT });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "No se pudo iniciar el backend");
  process.exit(1);
});
