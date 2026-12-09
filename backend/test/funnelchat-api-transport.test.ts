import { describe, expect, it } from "vitest";
import { FunnelchatApiTransport } from "../src/messaging/funnelchat/api-transport.js";

async function* groups() {
  yield {
    id: "grp_cefin_qa",
    uid: "120363000000000001@g.us",
    name: "CEFIN QA",
    deviceId: "dev_cefin_qa",
    type: "GROUP",
    status: "active",
    is_api: false,
    origin: "whatsapp",
  };

  yield {
    id: "grp_otro_grupo",
    uid: "120363000000000002@g.us",
    name: "Otro grupo",
    deviceId: "dev_otro_grupo",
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
      externalDeviceId: "dev_cefin_qa",
      credentialReference: "credential-1",
    });

    expect(result).toEqual([
      {
        id: "grp_cefin_qa",
        uid: "120363000000000001@g.us",
        name: "CEFIN QA",
        deviceId: "dev_cefin_qa",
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
        id: "grp_invalido",
        uid: "missing-device",
        name: "Grupo inválido",
        deviceId: null,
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
        externalDeviceId: "dev_cefin_qa",
        credentialReference: null,
      }),
    ).rejects.toThrow("FUNNELCHAT_INVALID_GROUP_RESPONSE");
  });
});