import { readWorkerEnvironment } from "./config/env.js";
import { createDatabaseConnection } from "./db/client.js";
import { readPilotDelivery } from "./messaging/funnelchat/pilot-config.js";
import { createPilotProcessor } from "./worker/pilot-processor.js";
import { MockMessagingProvider } from "./messaging/mock-messaging-provider.js";
import { jsonWorkerLogger, safeErrorKind } from "./worker/logger.js";
import { configureFunnelchatQaDelivery, FUNNELCHAT_QA_POLL_MS, reconcileFunnelchatQaDelivery } from "./worker/funnelchat-qa.js";
import { PollingWorker } from "./worker/polling-worker.js";
import { PostgresWorkerRepository } from "./worker/postgres-worker-repository.js";
import { TriggerProcessor } from "./worker/trigger-processor.js";

async function main(): Promise<void> {
  const environment = readWorkerEnvironment();
  const qa = configureFunnelchatQaDelivery(environment.DATABASE_URL, environment.NODE_ENV);
  const pilot = readPilotDelivery();
  if (qa && pilot.enabled) throw new Error("FUNNELCHAT_DELIVERY_MODES_CONFLICT");
  const connection = createDatabaseConnection(environment.DATABASE_URL);
  const repository = new PostgresWorkerRepository(connection.db, qa?.approval);
  const processor = new TriggerProcessor(repository, qa?.provider ?? new MockMessagingProvider(), jsonWorkerLogger);
  const pilotProcessor = pilot.enabled ? createPilotProcessor(connection.db, pilot, jsonWorkerLogger) : null;
  const pollProcessor = qa ? {
    async runOnce(batchSize: number) {
      await reconcileFunnelchatQaDelivery(repository, qa.provider);
      return processor.runOnce(batchSize);
    },
  } : pilotProcessor ? {
    async runOnce(batchSize: number) {
      const delivery = await pilotProcessor.runOnce(batchSize);
      const simulation = await processor.runOnce(batchSize);
      return {
        claimed: delivery.claimed + simulation.claimed, sent: delivery.sent + simulation.sent,
        pending: delivery.pending + simulation.pending, failed: delivery.failed + simulation.failed,
      };
    },
  } : processor;
  const worker = new PollingWorker(pollProcessor, {
    pollIntervalMs: qa ? FUNNELCHAT_QA_POLL_MS : environment.WORKER_POLL_INTERVAL_MS,
    batchSize: qa ? 1 : environment.WORKER_BATCH_SIZE,
  }, jsonWorkerLogger);

  const shutdown = (signal: NodeJS.Signals): void => {
    jsonWorkerLogger.info("signal_received", { signal });
    worker.stop();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  try {
    if (qa) {
      const result = await connection.pool.query<{ database_name: string; role_name: string }>(
        "select current_database() as database_name, current_user as role_name",
      );
      const target = result.rows[0];
      if (target?.database_name !== "cefin_automatizaciones_qa" || target.role_name !== "cefin_qa") {
        throw new Error("FUNNELCHAT_QA_DATABASE_REQUIRED");
      }
    }
    await worker.run();
  } finally {
    await connection.close();
    jsonWorkerLogger.info("database_pool_closed");
  }
}

main().catch((error: unknown) => {
  jsonWorkerLogger.error("worker_start_failed", { errorKind: safeErrorKind(error) });
  process.exitCode = 1;
});
