import type { AutomationInput, Line } from "../domain/types";

export interface UserLineAccess {
  lineId: string;
  role: "ADMIN" | "OPERATOR" | "VIEWER";
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  lineAccess: UserLineAccess[];
}

export interface ApiGroup {
  id: string;
  lineId: string;
  name: string;
  externalId: string | null;
  memberCount: number | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PilotGroup {
  id: string;
  name: string;
  active: boolean;
  confirmable: boolean;
  confirmed: boolean;
  ready: boolean;
  confirmedAt?: string;
}

export interface DeliveryProgress {
  status: "CREATED" | "SUBMITTING" | "ACCEPTED" | "PENDING" | "COMPLETED" | "FAILED" | "CANCELLED";
  errorCode: string | null;
  actionId: string | null;
}

export interface ApiTrigger {
  delivery?: DeliveryProgress;
  deliveries?: (DeliveryProgress & { groupId: string })[];
  id: string;
  automationId: string;
  content: string;
  scheduledAt: string;
  status: "PENDING" | "PROCESSING" | "SENT" | "FAILED" | "CANCELLED";
  attachmentMetadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiAutomation {
  pilotTarget?: { groupId: string } | null;
  multiPilot?: boolean;
  id: string;
  lineId: string;
  name: string;
  type: "PREVENTA" | "VENTA" | "RETARGETING" | "CALENTAMIENTO";
  status: "DRAFT" | "SCHEDULED" | "ACTIVE" | "PAUSED" | "COMPLETED" | "ERROR" | "CANCELLED";
  groupIds: string[];
  triggers: ApiTrigger[];
  createdAt: string;
  updatedAt: string;
  activatedAt: string | null;
  finishedAt: string | null;
  resumeStatus: "ACTIVE" | "SCHEDULED" | null;
}

export interface ApiEvent {
  id: string;
  lineId: string;
  automationId: string | null;
  userId: string | null;
  event: string;
  description: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface MessagingConnection {
  id: string;
  lineId: string;
  provider: string;
  connectionType: "QR" | "CLOUD_API" | "OTHER";
  status: "ACTIVE" | "INACTIVE" | "ERROR";
  authorizationStatus: "UNAUTHORIZED" | "AUTHORIZING" | "AUTHORIZED" | "REAUTH_REQUIRED" | "REVOKED" | "ERROR";
  externalDeviceIdMasked: string | null;
}

export interface MessagingConnectionsResponse {
  data: MessagingConnection[];
  capabilities: { funnelchatPreview: boolean; operationalCatalog?: boolean };
}

export interface OperationalCatalog {
  connectionId: string;
  device: { alias: string | null; phoneLast4: string | null; connected: boolean | null };
  complete: boolean;
  warnings: string[];
  linkingEnabled: boolean;
  registeredOutsideDevice: number;
  lines: { id: string; name: string; slug: string; active: boolean }[];
  rows: {
    uid: string;
    name: string | null;
    registration: PreviewRegistration;
    parsed: { campaign: string; eventType: string; date: string | null; groupNumber: string; lineCode: string } | null;
    status: "CONFLICT" | "OWNERSHIP_CONFLICT" | "CONFIRMED" | "SUGGESTED" | "REVIEW_REQUIRED" | "UNASSIGNED";
    suggestedLineId: string | null;
    assignedLineId: string | null;
    assigned: boolean;
    active: boolean | null;
    whatsappConfirmed: boolean | null;
    targetLineIds: string[];
  }[];
}

export type PreviewClassification = "EXACT_MATCH" | "NEW" | "POSSIBLE_MATCH" | "CONFLICT" | "REMOTE_MISSING";
export type PreviewRegistration = "REGISTERED" | "VISIBLE_UNREGISTERED";

export interface GroupPreviewItem {
  classification: PreviewClassification;
  reasons: string[];
  remote: { uid: string; name: string | null; registrationStatus: PreviewRegistration } | null;
  candidates: { id: string; name: string; automationCount: number; activeAutomationCount: number }[];
}

export interface GroupPreview {
  connection: { id: string; lineId: string };
  device: { alias: string | null; connected: boolean | null };
  catalog: { complete: boolean; warnings: string[] };
  summary: {
    remoteVisibleTotal: number;
    registeredTotal: number;
    registeredVisible: number;
    visibleUnregistered: number;
    registeredNotVisible: number;
    registeredNotVisibleRelevant: number;
    exactMatches: number;
    newGroups: number;
    possibleMatches: number;
    conflicts: number;
    remoteMissing: number;
  };
  items: GroupPreviewItem[];
  safeToApply: boolean;
}

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly retryAfter: string | null = null) {
    super(message);
    this.name = "ApiError";
  }
}

const API_PREFIX = "/api/backend/api/v1";

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    const headers = new Headers(init?.headers);
    if (typeof init?.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    response = await fetch(`${API_PREFIX}${path}`, {
      ...init,
      credentials: "include",
      cache: "no-store",
      headers,
    });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new ApiError(503, "API_UNAVAILABLE", "La API no está disponible en este momento");
  }

  const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
  if (!response.ok) {
    throw new ApiError(response.status, body?.error?.code ?? "API_ERROR", body?.error?.message ?? "No fue posible completar la solicitud", response.headers.get("retry-after"));
  }
  return body as T;
}

function automationBody(lineId: string, input: AutomationInput, activate?: boolean) {
  return {
    lineId,
    name: input.name,
    type: input.type,
    groupIds: input.groupIds,
    triggers: input.triggers.map((trigger) => ({
      content: trigger.content,
      scheduledAt: trigger.scheduledAt,
      attachmentMetadata: trigger.attachment ?? null,
    })),
    activate: activate ?? false,
  };
}

export const apiClient = {
  login: (email: string, password: string) => apiFetch<{ user: AuthenticatedUser; expiresAt: string }>("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) }),
  logout: () => apiFetch<{ ok: true }>("/auth/logout", { method: "POST" }),
  me: () => apiFetch<{ user: AuthenticatedUser; expiresAt: string }>("/auth/me"),
  listLines: () => apiFetch<{ data: Line[] }>("/lines"),
  createLine: (name: string) => apiFetch<{ data: Line }>("/lines", { method: "POST", body: JSON.stringify({ name }) }),
  updateLine: (lineId: string, input: { name?: string; active?: boolean }) => apiFetch<{ data: Line }>(`/lines/${lineId}`, { method: "PATCH", body: JSON.stringify(input) }),
  listMessagingConnections: (lineId: string, signal?: AbortSignal) =>
    apiFetch<MessagingConnectionsResponse>(`/lines/${encodeURIComponent(lineId)}/messaging/connections`, { signal }),
  previewOperationalGroups: (connectionId: string, signal?: AbortSignal) =>
    apiFetch<{ data: OperationalCatalog }>(`/messaging/connections/${encodeURIComponent(connectionId)}/operational-catalog/preview`, {
      method: "POST", signal,
    }),
  linkOperationalGroups: (connectionId: string, groups: { uid: string; name: string; lineId: string }[]) =>
    apiFetch<{ data: { uid: string; groupId: string; result: "LINKED" | "EXISTING" }[] }>(
      `/messaging/connections/${encodeURIComponent(connectionId)}/operational-catalog/link-selected`,
      { method: "POST", body: JSON.stringify({ groups, confirmed: true }) },
    ),
  previewFunnelchatGroups: (connectionId: string, signal?: AbortSignal) =>
    apiFetch<{ data: GroupPreview }>(`/messaging/connections/${encodeURIComponent(connectionId)}/sync-groups/preview`, {
      method: "POST", signal,
    }),
  listPilotGroups: (lineId: string, signal?: AbortSignal) =>
    apiFetch<{ data: PilotGroup[]; deliveryEnabled: boolean }>(`/lines/${lineId}/pilot/groups`, { signal }),
  confirmSelectedPilotGroups: (lineId: string, groupIds: string[]) =>
    apiFetch<{ data: ({ groupId: string; ok: true } | { groupId: string; ok: false; message: string })[] }>(
      `/lines/${lineId}/pilot/groups/confirm-selected`, {
        method: "POST", body: JSON.stringify({ groupIds, confirmed: true }),
      }),
  confirmPilotGroup: (lineId: string, groupId: string) =>
    apiFetch<{ ok: true }>(`/lines/${lineId}/pilot/groups/${groupId}/confirm`, {
      method: "POST", body: JSON.stringify({ confirmed: true }),
    }),
  getAutomation: (id: string, signal?: AbortSignal) =>
    apiFetch<{ data: ApiAutomation }>(`/automations/${id}`, { signal }),
  listGroups: (lineId: string) => apiFetch<{ data: ApiGroup[] }>(`/lines/${lineId}/groups`),
  listAutomations: (lineId: string) => apiFetch<{ data: ApiAutomation[] }>(`/lines/${lineId}/automations`),
  listEvents: (lineId: string) => apiFetch<{ data: ApiEvent[] }>(`/lines/${lineId}/events`),
  createAutomation: (lineId: string, input: AutomationInput, activate?: boolean, realRequestId?: string) =>
    apiFetch<{ data: ApiAutomation }>("/automations", {
      method: "POST", body: JSON.stringify({
        ...automationBody(lineId, input, activate),
        ...(realRequestId ? { deliveryMode: "REAL", requestId: realRequestId, pilotVersion: 2 } : {}),
      }),
    }),
  updateAutomation: (id: string, lineId: string, input: AutomationInput, activate?: boolean) => {
    const { lineId: _lineId, ...body } = automationBody(lineId, input, activate);
    void _lineId;
    return apiFetch<{ data: ApiAutomation }>(`/automations/${id}`, { method: "PATCH", body: JSON.stringify(body) });
  },
  duplicateAutomation: (id: string) => apiFetch<{ data: ApiAutomation }>(`/automations/${id}/duplicate`, { method: "POST" }),
  pauseAutomation: (id: string) => apiFetch<{ data: ApiAutomation }>(`/automations/${id}/pause`, { method: "POST" }),
  resumeAutomation: (id: string) => apiFetch<{ data: ApiAutomation }>(`/automations/${id}/resume`, { method: "POST" }),
  cancelAutomation: (id: string) => apiFetch<{ data: ApiAutomation }>(`/automations/${id}/cancel`, { method: "POST" }),
  simulateTrigger: (automationId: string, triggerId: string, status: "SENT" | "FAILED") => apiFetch<{ data: ApiAutomation }>(`/automations/${automationId}/triggers/${triggerId}/simulate`, { method: "POST", body: JSON.stringify({ status }) }),
};
