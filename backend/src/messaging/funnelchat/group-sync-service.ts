import { AppError } from "../../domain/errors.js";
import type { MessagingConnectionRecord } from "../../domain/types.js";
import type { MessagingRepository, GroupSyncSummary } from "../types.js";
import type { FunnelchatTransport } from "./transport.js";

export class FunnelchatGroupSyncService {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly transport: FunnelchatTransport,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async sync(connectionId: string): Promise<GroupSyncSummary> {
    const connection = await this.requireActiveConnection(connectionId);
    const remoteGroups = await this.transport.listGroups({
      connectionId: connection.id,
      externalAccountId: connection.externalAccountId,
      externalDeviceId: connection.externalDeviceId,
      credentialReference: connection.credentialReference,
    });
    if (remoteGroups.length === 0) {
      throw new AppError(409, "EMPTY_REMOTE_CATALOG", "No se puede sincronizar un catálogo remoto vacío");
    }
    return this.repository.syncFunnelchatGroups(connection, remoteGroups, this.now());
  }

  private async requireActiveConnection(id: string): Promise<MessagingConnectionRecord> {
    const connection = await this.repository.getConnection(id);
    if (!connection) throw new Error("MESSAGING_CONNECTION_NOT_FOUND");
    if (connection.provider !== "FUNNELCHAT") throw new Error("MESSAGING_PROVIDER_NOT_SUPPORTED");
    if (connection.status !== "ACTIVE") throw new Error("MESSAGING_CONNECTION_INACTIVE");
    return connection;
  }
}
