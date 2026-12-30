import { Funnelchat } from "@funnelchat-hq/sdk";
import { z } from "zod";
import { FunnelchatMessagingProvider, METADATA_DEVICE_ID } from "../messaging/funnelchat/messaging-provider.js";
import type { DeliveryAttemptRecord } from "../domain/types.js";
import type { WorkerRepository } from "./types.js";

const approvalSchema = z.object({
  triggerId: z.uuid(),
  lineId: z.uuid(),
  connectionId: z.uuid(),
  groupId: z.uuid(),
  deviceId: z.string().regex(/^dev_[A-Za-z0-9_-]{1,100}$/u),
  metadataDeviceId: z.string().regex(METADATA_DEVICE_ID),
  groupUid: z.string().regex(/^\d{1,30}(?:@g\.us)?$/u),
  registeredGroupId: z.string().regex(/^(?:grp_[A-Za-z0-9_-]{1,100}|[1-9]\d{0,29})$/u),
  text: z.string().min(1).max(4096).refine((text) => text.trim().length > 0),
}).strict();

export const FUNNELCHAT_QA_POLL_MS = 15_000;
const RECONCILIATION_MS = 5 * 60_000;

export function configureFunnelchatQaDelivery(
  databaseUrl: string,
  nodeEnv: string,
  source: NodeJS.ProcessEnv = process.env,
) {
  const enabled = source.FUNNELCHAT_QA_DELIVERY_ENABLED ?? "false";
  if (enabled === "false") return null;
  if (enabled !== "true") throw new Error("FUNNELCHAT_QA_INVALID_FLAG");

  const target = URL.canParse(databaseUrl) ? new URL(databaseUrl) : null;
  if (nodeEnv !== "development" || !target || target.protocol !== "postgresql:" ||
      target.hostname !== "127.0.0.1" || target.port !== "5433" ||
      target.pathname !== "/cefin_automatizaciones_qa" || target.username !== "cefin_qa" ||
      target.search || target.hash) {
    throw new Error("FUNNELCHAT_QA_DATABASE_REQUIRED");
  }

  const apiKey = source.FUNNELCHAT_QA_DELIVERY_API_KEY?.trim();
  let input: unknown;
  try {
    input = JSON.parse(source.FUNNELCHAT_QA_DELIVERY_APPROVAL ?? "");
  } catch {
    throw new Error("FUNNELCHAT_QA_APPROVAL_REQUIRED");
  }
  const approval = approvalSchema.safeParse(input);
  if (!approval.success || !apiKey) throw new Error("FUNNELCHAT_QA_APPROVAL_REQUIRED");

  return {
    approval: approval.data,
    provider: new FunnelchatMessagingProvider(
      new Funnelchat({
        apiKey,
        maxRetries: 0,
        timeoutMs: 12_000,
        fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
      }),
      approval.data,
    ),
  };
}

interface ReconciliationRepository extends Pick<WorkerRepository, "recordDeliveryPending" | "completeDelivery" | "failDelivery"> {
  takeFunnelchatQaCheck(now: Date, dueBefore: Date): Promise<DeliveryAttemptRecord | null>;
}

export async function reconcileFunnelchatQaDelivery(
  repository: ReconciliationRepository,
  provider: Pick<FunnelchatMessagingProvider, "checkAction"> |
    ((attempt: DeliveryAttemptRecord) => Promise<Pick<FunnelchatMessagingProvider, "checkAction"> | null>),
  clock: () => Date = () => new Date(),
): Promise<void> {
  const now = clock();
  const attempt = await repository.takeFunnelchatQaCheck(now, new Date(now.getTime() - FUNNELCHAT_QA_POLL_MS));
  if (!attempt?.triggerId) return;

  const start = attempt.acceptedAt ?? attempt.updatedAt;
  const remainingMs = start.getTime() + RECONCILIATION_MS - now.getTime();
  const providerJobId = attempt.providerJobId ?? undefined;
  if ((attempt.status === "SUBMITTING" || attempt.status === "CREATED") && remainingMs > 0) return;

  // Do not seal an in-flight claim from a competing worker before the deadline.
  if (!providerJobId || remainingMs <= 0) {
    await repository.failDelivery(attempt.id, attempt.triggerId, {
      providerJobId,
      errorCode: providerJobId ? "FUNNELCHAT_ACTION_TIMEOUT" : "FUNNELCHAT_SUBMISSION_OUTCOME_UNKNOWN",
    }, now);
    return;
  }

  const actionReader = typeof provider === "function" ? await provider(attempt) : provider;
  if (!actionReader) return;
  const result = await actionReader.checkAction(providerJobId, remainingMs);
  const update = {
    providerJobId,
    providerResourceId: result.providerResourceId,
    rawProviderStatus: result.rawProviderStatus,
    errorCode: result.errorCode,
    metadata: result.metadata,
  };
  if (result.status === "COMPLETED") {
    await repository.completeDelivery(attempt.id, attempt.triggerId, update, clock());
  } else if (result.status === "FAILED") {
    await repository.failDelivery(attempt.id, attempt.triggerId, update, clock());
  } else if (result.rawProviderStatus && result.rawProviderStatus !== attempt.rawProviderStatus) {
    await repository.recordDeliveryPending(attempt.id, "PENDING", update, clock());
  }
}
