import { Funnelchat } from "@funnelchat-hq/sdk";
import { vi } from "vitest";

export const qaDeviceId = "dev_qa_001";
export const qaMetadataDeviceId = "12345";
export const qaGroupUid = "120363000000000001@g.us";
export const qaRegisteredGroupId = "grp_qa_001";
export const qaActionId = "action_qa_1";
export const qaMessageId = "message_qa_1";

export interface QaSdkOptions {
  wrongDevice?: boolean;
  notAdmin?: boolean;
  metadataRejected?: boolean;
  wrongRegistration?: boolean;
  sendStatus?: number;
  disconnectOnSubmit?: boolean;
  actions?: Array<"queued" | "running" | "completed" | "failed" | "mismatch" | "missing-message">;
}

export function stubQaSdk(options: QaSdkOptions = {}) {
  const actions = [...(options.actions ?? ["completed"])];
  const fetch = vi.fn(async (url: URL, init?: RequestInit) => {
    const path = decodeURIComponent(url.pathname);
    if (path === "/api/v1/devices/" + qaDeviceId && init?.method === "GET") {
      return Response.json({
        id: options.wrongDevice ? "dev_other" : qaDeviceId,
        connection: "qr",
        connected: 1,
        normalized_number: "15550000123",
        capabilities: { messages: { text: true }, groups: { send: true } },
      });
    }
    if (path === "/api/v1/groups/" + qaGroupUid + "/metadata" && init?.method === "GET") {
      if (options.metadataRejected || url.searchParams.get("device_id") !== qaMetadataDeviceId) {
        return Response.json({
          error: "validation_failed",
          message: "fixture-private-message",
          fields: {
            device_id: ["validation.integer", "fixture-private-value"],
            participants: ["validation.required"],
          },
        }, { status: 422, headers: { "X-Request-Id": "req_fixture_422" } });
      }
      return Response.json({ verifiedAdmin: true, admins_numbers: [options.notAdmin ? "15550000456" : "+15550000123"] });
    }
    if (path === "/api/v1/groups/" + qaGroupUid && init?.method === "GET") {
      return Response.json({ id: qaRegisteredGroupId, uid: qaGroupUid, deviceId: options.wrongRegistration ? "dev_other" : qaDeviceId });
    }
    if (path === "/api/v1/groups/" + qaGroupUid + "/messages" && init?.method === "POST") {
      if (options.disconnectOnSubmit) throw new Error("simulated transport failure");
      if (options.sendStatus) return Response.json({ error: "permission_denied" }, { status: options.sendStatus });
      return Response.json({ action_id: qaActionId, status: "queued" }, { status: 202 });
    }
    if (path === "/api/v1/groups/actions/" + qaActionId && init?.method === "GET") {
      const next = actions.shift() ?? "running";
      return Response.json({ data: {
        action_id: qaActionId,
        type: "send_message",
        device_id: next === "mismatch" ? "dev_other" : qaDeviceId,
        group: { uid: qaGroupUid },
        status: next === "mismatch" || next === "missing-message" ? "completed" : next,
        result: next === "completed" ? { message: { uid: qaMessageId } } : null,
      } });
    }
    throw new Error("unexpected SDK request");
  });

  return {
    fetch,
    client: new Funnelchat({ apiKey: "fixture-key", baseUrl: "https://fixture.invalid", maxRetries: 4,
      fetch: (input, init) => fetch(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url), init),
    }),
    posts: () => fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
  };
}
