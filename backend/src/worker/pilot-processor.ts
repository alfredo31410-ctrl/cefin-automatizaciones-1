import type { AppDatabaseClient } from "../db/client.js";
import type { PilotDeliveryConfig } from "../messaging/funnelchat/pilot-config.js";
import { createFunnelchatDeliveryClient, FunnelchatMessagingProvider } from "../messaging/funnelchat/messaging-provider.js";
import { createMultiPilotProcessor } from "./multi-pilot-processor.js";
import { reconcileFunnelchatQaDelivery } from "./funnelchat-qa.js";
import type { WorkerLogger } from "./logger.js";
import { PostgresWorkerRepository } from "./postgres-worker-repository.js";
import { TriggerProcessor } from "./trigger-processor.js";

export function createPilotProcessor(
  db: AppDatabaseClient, pilot: PilotDeliveryConfig, logger: WorkerLogger,
  client = createFunnelchatDeliveryClient, clock = () => new Date(),
) {
  const multi = createMultiPilotProcessor(db, pilot, logger, client, clock);
  const pilotRepository = new PostgresWorkerRepository(db, undefined, true);
  const pilotProcessor = new TriggerProcessor(pilotRepository, {
    provider: "FUNNELCHAT",
    async sendMessage(input) {
      const target = await pilotRepository.getPilotTarget(input.triggerId);
      const apiKey = target && pilot.keyFor(target);
      if (!target || !apiKey) return { status: "FAILED", errorCode: "PILOT_CONNECTION_NOT_CONFIGURED" };
      try {
        await pilotRepository.validatePilotTarget(target);
      } catch {
        return { status: "FAILED", errorCode: "PILOT_GROUP_NOT_CONFIRMED" };
      }
      return new FunnelchatMessagingProvider(client(apiKey), {
        ...target, triggerId: input.triggerId, text: input.content,
      }).sendMessage(input);
    },
  }, logger, clock);

  return {
    async runOnce(batchSize: number) {
      if (!pilot.enabled) return { claimed: 0, sent: 0, pending: 0, failed: 0 };
      await pilotRepository.expireUnstartedPilotClaims(clock());
      await reconcileFunnelchatQaDelivery(pilotRepository, async (attempt) => {
        if (!attempt.triggerId) return null;
        const target = await pilotRepository.getPilotTarget(attempt.triggerId);
        const apiKey = target && pilot.keyFor(target);
        if (!target || !apiKey || attempt.messagingConnectionId !== target.connectionId) return null;
        return new FunnelchatMessagingProvider(client(apiKey), {
          ...target, triggerId: attempt.triggerId, text: "",
        });
      }, clock);
      await multi.runOnce(batchSize);
      return pilotProcessor.runOnce(batchSize);
    },
  };
}
