import { Funnelchat } from "@funnelchat-hq/sdk";

export const fixtureDevice = "dev_e2_fixture";
export const fixtureMetadata = "12345";
export const fixtureGroups = [
  { uid: "120363000000000011@g.us", registered: "grp_e2_one", name: "CEFIN QA Alfa" },
  { uid: "120363000000000012@g.us", registered: "grp_e2_two", name: "CEFIN QA Beta" },
];

export function createMultiPilotStub() {
  const posts: { uid: string; sequence: number }[] = [];
  const submitFailures = new Map<number, "disconnect" | "rate-limit">();
  const actions = new Map<string, { uid: string; failed: boolean }>();
  const client = new Funnelchat({
    apiKey: "fixture-e2", baseUrl: "https://fixture.invalid",
    fetch: async (input, init) => {
      if (typeof input !== "string") throw new Error("Unexpected SDK URL");
      const url = new URL(input);
      const parts = decodeURIComponent(url.pathname).split("/");
      const id = parts.at(-1);
      if (parts.at(-2) === "devices" && id === fixtureDevice) {
        return Response.json({ id, connection: "qr", connected: 1, normalized_number: "15550000123",
          capabilities: { messages: { text: true }, groups: { send: true } } });
      }
      if (id === "metadata" && fixtureGroups.some((group) => group.uid === parts.at(-2)) &&
          url.searchParams.get("device_id") === fixtureMetadata) {
        return Response.json({ verifiedAdmin: true, admins_numbers: ["15550000123"] });
      }
      const group = fixtureGroups.find((item) => item.uid === id);
      if (group && init?.method === "GET") return Response.json({ id: group.registered, uid: group.uid, deviceId: fixtureDevice });
      if (id === "messages" && init?.method === "POST") {
        const destination = fixtureGroups.find((item) => item.uid === parts.at(-2));
        const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
        if (!destination || !body || typeof body !== "object" || !("device_id" in body) ||
            body.device_id !== fixtureDevice || !("type" in body) || body.type !== "text") throw new Error("Wrong destination");
        const sequence = posts.length + 1;
        const actionId = "action_e2_" + sequence;
        posts.push({ uid: destination.uid, sequence });
        if (submitFailures.get(sequence) === "disconnect") throw new Error("fixture connection interrupted");
        if (submitFailures.get(sequence) === "rate-limit") {
          return Response.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": "35" } });
        }
        actions.set(actionId, { uid: destination.uid, failed: destination === fixtureGroups[1] });
        return Response.json({ action_id: actionId, status: "queued" }, { status: 202 });
      }
      const action = id && actions.get(id);
      if (action && parts.at(-2) === "actions") {
        return Response.json({ data: {
          action_id: id, type: "send_message", device_id: fixtureDevice, group: { uid: action.uid },
          status: action.failed ? "failed" : "completed",
          result: action.failed ? null : { message: { uid: "message_" + id } },
        } });
      }
      throw new Error("Unexpected stub request");
    },
  });
  return { client, posts, submitFailures };
}
