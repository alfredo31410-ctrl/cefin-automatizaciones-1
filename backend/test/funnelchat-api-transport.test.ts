import { describe, expect, it } from "vitest";
import { FunnelchatApiTransport } from "../src/messaging/funnelchat/api-transport.js";

async function* groups() {
  yield {
    id: 12,
    uid: "120363000000000001@g.us",
    name: "CEFIN QA",
    device_id: 7,
    type: "GROUP",
    status: "active",
    is_api: false,
    origin: "whatsapp",
  };

  yield {
    id: 13,
    uid: "120363000000000002@g.us",
    name: "Otro grupo",
    device_id: 8,
    type: "GROUP",
    status: "active",
    is_api: false,
    origin: "whatsapp",
  };
}

describe("FunnelchatApiTransport", () => {
  it("lista y normaliza solo los grupos del dispositivo de la conexión", async () => {
    const client = {
      groups: {
        list: () => groups(),
      },
    };

    const transport = new FunnelchatApiTransport(client);

    const result = await transport.listGroups({
      connectionId: "connection-1",
      externalAccountId: null,
      externalDeviceId: "7",
      credentialReference: "credential-1",
    });

    expect(result).toEqual([
      {
        id: 12,
        uid: "120363000000000001@g.us",
        name: "CEFIN QA",
        deviceId: 7,
        type: "GROUP",
        status: "active",
        isApi: false,
        origin: "whatsapp",
        metadata: {
          source: "funnelchat-api",
        },
      },
    ]);
  });

  it("rechaza respuestas de grupo incompletas", async () => {
    async function* invalidGroups() {
      yield {
        id: 12,
        uid: "missing-device",
        name: "Grupo inválido",
      };
    }

    const transport = new FunnelchatApiTransport({
      groups: {
        list: () => invalidGroups(),
      },
    });

    await expect(
      transport.listGroups({
        connectionId: "connection-1",
        externalAccountId: null,
        externalDeviceId: "7",
        credentialReference: null,
      }),
    ).rejects.toThrow("FUNNELCHAT_INVALID_GROUP_RESPONSE");
  });
});