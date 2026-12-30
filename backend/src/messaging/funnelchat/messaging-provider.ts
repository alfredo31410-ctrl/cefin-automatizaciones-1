import { APIError, Funnelchat } from "@funnelchat-hq/sdk";
import { operationalName } from "../operational-catalog.js";
import type { PilotTarget } from "../../domain/types.js";
import type { MessagingProvider, SendMessageInput, SendMessageResult } from "../provider.js";

export interface FunnelchatDeliveryApproval extends PilotTarget {
  triggerId: string;
  text: string;
}

export function createFunnelchatDeliveryClient(apiKey: string) {
  return new Funnelchat({
    apiKey, maxRetries: 0, timeoutMs: 12_000,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  });
}

type DeliveryClient = {
  devices: Pick<Funnelchat["devices"], "retrieve">;
  groups: Pick<Funnelchat["groups"], "retrieve" | "metadata" | "sendMessage" | "retrieveAction">;
};

const REQUEST_OPTIONS = { maxRetries: 0, timeoutMs: 12_000 };
const SEND_OPTIONS = { ...REQUEST_OPTIONS, retrySend: false };
export const METADATA_DEVICE_ID = /^[1-9][0-9]{0,18}$/u;
const VALIDATION_FIELDS = ["device_id", "group_uid", "type", "text"] as const;
const VALIDATION_RULES = new Set(["validation.integer", "validation.required", "validation.string", "validation.in", "validation.max", "validation.exists"]);
const PROVIDER_CODES = new Set([
  "validation_failed", "permission_denied", "device_not_group_admin", "device_not_connected",
  "device_not_found", "group_not_found", "import_permission_required", "rate_limited",
  "too_many_pending_actions", "action_not_found",
]);
type DeliveryStage = "approval" | "device" | "metadata" | "registration" | "submit" | "action";

const OPAQUE_ID = /^[A-Za-z0-9_.:@-]{1,255}$/u;

function phoneDigits(value: unknown): string | null {
  return typeof value === "string" && /^\+?[1-9]\d{6,14}$/u.test(value)
    ? value.replace(/^\+/u, "")
    : null;
}

function rejected(error: unknown): string | undefined {
  if (!(error instanceof APIError)) return undefined;
  if (error.status === 401 || error.status === 403) return "FUNNELCHAT_PERMISSION_DENIED";
  if (error.status === 422 && error.code === "device_not_group_admin") return "FUNNELCHAT_QR_ADMIN_REQUIRED";
  if (error.status === 404 || error.status === 422 || error.status === 429) return "FUNNELCHAT_REQUEST_REJECTED";
  return undefined;
}

function failed(errorCode: string, stage: DeliveryStage, error?: unknown): SendMessageResult {
  const metadata: Record<string, unknown> = { stage };
  if (error instanceof APIError) {
    metadata.httpStatus = error.status;
    if (error.code && PROVIDER_CODES.has(error.code)) metadata.providerCode = error.code;
    if (error.requestId && /^[A-Za-z0-9_-]{1,80}$/u.test(error.requestId)) metadata.requestId = error.requestId;
    if (error.status === 422) {
      // The SDK exposes errors, but the metadata endpoint can return fields.
      const body = error.body;
      const fields = body && typeof body === "object" && "fields" in body ? body.fields : undefined;
      const validationFields: Record<string, string[]> = {};
      for (const source of [error.errors, fields]) {
        if (!source || typeof source !== "object") continue;
        for (const field of VALIDATION_FIELDS) {
          const value: unknown = Reflect.get(source, field);
          if (!Array.isArray(value)) continue;
          const rules = value.filter((rule: unknown): rule is string => typeof rule === "string" && VALIDATION_RULES.has(rule));
          validationFields[field] = [...new Set([...(validationFields[field] ?? []), ...rules])];
        }
      }
      if (Object.keys(validationFields).length) metadata.validationFields = validationFields;
    }
  }
  const retryAfterMs = error instanceof APIError && error.status === 429 && Number.isFinite(error.retryAfter)
    ? Math.max(0, (error.retryAfter ?? 0) * 1000) : undefined;
  return { status: "FAILED", errorCode, metadata, ...(retryAfterMs ? { retryAfterMs } : {}) };
}

export class FunnelchatMessagingProvider implements MessagingProvider {
  readonly provider = "FUNNELCHAT";

  constructor(
    private readonly client: DeliveryClient,
    private readonly approval: FunnelchatDeliveryApproval,
  ) {}

  async sendMessage(input: SendMessageInput, canSubmit?: () => boolean): Promise<SendMessageResult> {
    const { triggerId, lineId, connectionId, groupId, deviceId, metadataDeviceId, groupUid, registeredGroupId, text } = this.approval;
    const connection = input.messagingConnection;
    const [group] = input.groups;
    if (input.triggerId !== triggerId || input.lineId !== lineId || !METADATA_DEVICE_ID.test(metadataDeviceId) ||
        input.content !== text || !text.trim() || input.attachmentMetadata !== null ||
        input.groups.length !== 1 || !group || group.id !== groupId ||
        group.lineId !== lineId || !group.active || group.staleAt !== null ||
        group.messagingConnectionId !== connectionId || group.providerGroupId !== registeredGroupId ||
        group.providerGroupUid !== groupUid || group.providerDeviceId !== deviceId ||
        !connection || connection.id !== connectionId || connection.lineId !== lineId ||
        connection.provider !== this.provider || connection.status !== "ACTIVE" ||
        connection.connectionType !== "QR" || connection.externalDeviceId !== deviceId) {
      return failed("FUNNELCHAT_TARGET_NOT_APPROVED", "approval");
    }

    const preflight = await this.verifyTarget();
    if (preflight) return preflight;
    if (canSubmit && !canSubmit()) return failed("PILOT_SUBMISSION_LEASE_EXPIRED", "submit");

    try {
      const result = await this.client.groups.sendMessage(
        groupUid, { device_id: deviceId, type: "text", text }, SEND_OPTIONS,
      );
      if (result.status !== "queued" || typeof result.action_id !== "string" || !OPAQUE_ID.test(result.action_id)) {
        return failed("FUNNELCHAT_SUBMISSION_OUTCOME_UNKNOWN", "submit");
      }
      return { status: "ACCEPTED", providerJobId: result.action_id, rawProviderStatus: result.status };
    } catch (error) {
      return failed(rejected(error) ?? "FUNNELCHAT_SUBMISSION_OUTCOME_UNKNOWN", "submit", error);
    }
  }

  async verifyTarget(expectedLine?: string): Promise<SendMessageResult | null> {
    const { deviceId, metadataDeviceId, groupUid, registeredGroupId } = this.approval;
    let stage: DeliveryStage = "device";
    try {
      const device = await this.client.devices.retrieve(deviceId, REQUEST_OPTIONS);
      if (device.id !== deviceId || device.connection !== "qr" || (device.connected !== 1 && !Object.is(device.connected, true)) ||
          device.capabilities?.messages?.text !== true || device.capabilities?.groups?.send !== true) {
        return failed("FUNNELCHAT_DEVICE_NOT_ELIGIBLE", stage);
      }

      stage = "metadata";
      const metadata = await this.client.groups.metadata(
        groupUid, { device_id: metadataDeviceId, group_uid: groupUid, type: "groups" }, REQUEST_OPTIONS,
      );
      const number = phoneDigits(device.normalized_number);
      const camelVerified = "verifiedAdmin" in metadata ? metadata.verifiedAdmin : undefined;
      const adminVerified = (metadata.verified_admin ?? camelVerified) === true &&
        (camelVerified === undefined || camelVerified === true);
      if (!number || !adminVerified || !Array.isArray(metadata.admins_numbers) ||
          !metadata.admins_numbers.some((admin) => phoneDigits(admin) === number)) {
        return failed("FUNNELCHAT_QR_ADMIN_REQUIRED", stage);
      }

      // Check registration immediately before the POST. The QA key must also
      // lack Manage groups, so a registration removed in between cannot be imported.
      stage = "registration";
      const registered = await this.client.groups.retrieve(groupUid, REQUEST_OPTIONS);
      const name = expectedLine ? operationalName(registered.name) : null;
      if (expectedLine && name && name.lineCode.toLowerCase() !== expectedLine) {
        return failed("PILOT_GROUP_OWNERSHIP_CONFLICT", stage);
      }
      if (registered.id !== registeredGroupId || registered.uid !== groupUid ||
          registered.deviceId !== deviceId ||
          (registered.device_id != null && registered.device_id !== deviceId)) {
        return failed("FUNNELCHAT_REGISTRATION_MISMATCH", stage);
      }
    } catch (error) {
      return failed("FUNNELCHAT_PREFLIGHT_FAILED", stage, error);
    }

    return null;
  }

  async checkAction(actionId: string, deadlineMs = REQUEST_OPTIONS.timeoutMs): Promise<SendMessageResult> {
    const update = { providerJobId: actionId };
    if (!OPAQUE_ID.test(actionId)) return { ...update, ...failed("FUNNELCHAT_ACTION_UNVERIFIED", "action") };

    try {
      const { data: action } = await this.client.groups.retrieveAction(actionId, {
        ...REQUEST_OPTIONS, timeoutMs: Math.min(REQUEST_OPTIONS.timeoutMs, deadlineMs),
      });
      if (action?.action_id !== actionId || action.type !== "send_message" ||
          action.device_id !== this.approval.deviceId || action.group?.uid !== this.approval.groupUid) {
        return { ...update, ...failed("FUNNELCHAT_ACTION_UNVERIFIED", "action") };
      }

      const rawProviderStatus = action.status;
      if (rawProviderStatus === "queued" || rawProviderStatus === "running") {
        return { ...update, status: "PENDING", rawProviderStatus };
      }
      if (rawProviderStatus === "failed") {
        return { ...update, ...failed("FUNNELCHAT_ACTION_FAILED", "action"), rawProviderStatus };
      }
      if (rawProviderStatus === "completed") {
        const message = action.result && "message" in action.result ? action.result.message : null;
        const uid = message && typeof message === "object" && "uid" in message ? message.uid : null;
        if (typeof uid === "string" && OPAQUE_ID.test(uid)) {
          return { ...update, status: "COMPLETED", rawProviderStatus, providerResourceId: uid };
        }
        return { ...update, ...failed("FUNNELCHAT_ACTION_UNVERIFIED", "action"), rawProviderStatus };
      }
      return { ...update, ...failed("FUNNELCHAT_ACTION_UNVERIFIED", "action") };
    } catch (error) {
      if (error instanceof APIError && (error.status === 401 || error.status === 403)) {
        return { ...update, ...failed("FUNNELCHAT_ACTION_READ_DENIED", "action", error) };
      }
      // Keep polling within the worker's deadline. No POST is attempted here.
      return { ...update, status: "PENDING" };
    }
  }
}
