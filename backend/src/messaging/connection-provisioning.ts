import { parseArgs } from "node:util";
import { MESSAGING_CONNECTION_TYPES, type MessagingConnectionRecord } from "../domain/types.js";

const PROVIDERS = {
  FUNNELCHAT: /^dev_[A-Za-z0-9_-]+$/u,
} as const;

export interface ProvisionRequest {
  lineSlug: string;
  provider: keyof typeof PROVIDERS;
  connectionType: MessagingConnectionRecord["connectionType"];
  externalDeviceId: string;
  externalAccountId: string | null;
}

export interface ProvisioningState {
  line: { id: string; slug: string; active: boolean } | null;
  connections: MessagingConnectionRecord[];
}

export interface ProvisioningTransaction {
  inspect(): Promise<ProvisioningState>;
  createIfAbsent(lineId: string): Promise<MessagingConnectionRecord | null>;
}

export interface ProvisioningStore {
  inspect(input: ProvisionRequest): Promise<ProvisioningState>;
  withProvisioningLock<T>(input: ProvisionRequest, run: (tx: ProvisioningTransaction) => Promise<T>): Promise<T>;
}

export class ProvisioningInputError extends Error {}

export function parseProvisionArgs(args: string[]) {
  const { values, tokens } = parseArgs({
    args, strict: true, tokens: true, options: {
      line: { type: "string" },
      provider: { type: "string" },
      "connection-type": { type: "string" },
      "external-device-id": { type: "string" },
      "external-account-id": { type: "string" },
      apply: { type: "boolean" },
    },
  });

  const options = tokens.flatMap((token) => token.kind === "option" ? [token.name] : []);
  if (new Set(options).size !== options.length) throw new ProvisioningInputError("DUPLICATE_OPTION");
  const lineSlug = values.line?.trim() ?? "";
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(lineSlug) || lineSlug.length > 100) {
    throw new ProvisioningInputError("INVALID_LINE_SLUG");
  }
  const provider = values.provider;
  if (provider !== "FUNNELCHAT") throw new ProvisioningInputError("INVALID_PROVIDER");
  const connectionType = MESSAGING_CONNECTION_TYPES.find((type) => type === values["connection-type"]);
  if (!connectionType) throw new ProvisioningInputError("INVALID_CONNECTION_TYPE");
  const externalDeviceId = values["external-device-id"]?.trim() ?? "";
  if (externalDeviceId.length > 255 || !PROVIDERS[provider].test(externalDeviceId)) {
    throw new ProvisioningInputError("INVALID_EXTERNAL_DEVICE_ID");
  }
  const externalAccountId = values["external-account-id"]?.trim() ?? null;
  if (externalAccountId !== null && (externalAccountId.length > 255 || !/^[A-Za-z0-9_-]+$/u.test(externalAccountId))) {
    throw new ProvisioningInputError("INVALID_EXTERNAL_ACCOUNT_ID");
  }
  const input: ProvisionRequest = { lineSlug, provider, connectionType, externalDeviceId, externalAccountId };
  return { input, apply: values.apply === true };
}

type Plan =
  | { action: "CONFLICT"; reason: string; lineId?: string }
  | { action: "CREATE"; lineId: string }
  | { action: "NOOP"; lineId: string; existing: MessagingConnectionRecord };

function plan(input: ProvisionRequest, { line, connections }: ProvisioningState): Plan {
  if (!line) return { action: "CONFLICT", reason: "LINE_NOT_FOUND" };
  const lineId = line.id;
  if (!line.active) return { action: "CONFLICT", reason: "LINE_INACTIVE", lineId };
  if (connections.some((connection) => connection.lineId !== lineId)) {
    return { action: "CONFLICT", reason: "DEVICE_ASSIGNED_TO_ANOTHER_LINE", lineId };
  }
  const [existing] = connections;
  if (!existing) return { action: "CREATE", lineId };
  if (existing.connectionType !== input.connectionType || existing.status !== "ACTIVE" ||
      existing.externalAccountId !== input.externalAccountId) {
    return { action: "CONFLICT", reason: "INCOMPATIBLE_CONNECTION", lineId };
  }
  return { action: "NOOP", lineId, existing };
}

function report(input: ProvisionRequest, apply: boolean, decision: Plan, created?: MessagingConnectionRecord) {
  const existing = decision.action === "NOOP" ? decision.existing : undefined;
  const connection = created ?? existing;
  return {
    mode: apply ? "APPLY" : "DRY_RUN",
    result: created ? "CREATED" : decision.action === "CONFLICT" ? "CONFLICT" : existing ? "EXISTS" : "WOULD_CREATE",
    action: decision.action,
    ...(decision.action === "CONFLICT" ? { reason: decision.reason } : {}),
    line: { slug: input.lineSlug, id: decision.lineId ?? null },
    existingCompatibleConnection: existing !== undefined,
    connection: {
      id: connection?.id ?? null,
      provider: input.provider,
      connectionType: input.connectionType,
      externalDeviceId: input.externalDeviceId,
      status: connection?.status ?? "ACTIVE",
      authorizationStatus: connection?.authorizationStatus ?? "UNAUTHORIZED",
    },
    eventCreated: created !== undefined,
  } as const;
}

export async function provisionConnection(
  input: ProvisionRequest,
  apply: boolean,
  store: ProvisioningStore,
  confirm: (summary: ReturnType<typeof report>) => Promise<boolean>,
) {
  const initial = plan(input, await store.inspect(input));
  const summary = report(input, apply, initial);
  if (!apply || initial.action === "CONFLICT") return summary;
  if (!await confirm(summary)) throw new ProvisioningInputError("PROVISION_CONFIRMATION_REQUIRED");

  return store.withProvisioningLock(input, async (tx) => {
    const current = plan(input, await tx.inspect());
    if (current.action === "CONFLICT") return report(input, apply, current);
    if (current.lineId !== initial.lineId ||
        (initial.action === "NOOP" && (current.action === "CREATE" || current.existing.id !== initial.existing.id))) {
      return report(input, apply, { action: "CONFLICT", reason: "PLAN_CHANGED", lineId: current.lineId });
    }
    if (current.action === "NOOP") return report(input, apply, current);

    const created = await tx.createIfAbsent(current.lineId);
    if (created) return report(input, apply, current, created);

    const winner = plan(input, await tx.inspect());
    return report(input, apply, winner.action === "CREATE"
      ? { action: "CONFLICT", reason: "CONCURRENT_CONNECTION_CHANGED", lineId: current.lineId }
      : winner);
  });
}

export function provisioningErrorCode(error: unknown): string {
  if (error instanceof ProvisioningInputError) return error.message;
  if (error instanceof TypeError && "code" in error &&
      typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_")) return "INVALID_ARGUMENTS";
  return "PROVISIONING_FAILED";
}
