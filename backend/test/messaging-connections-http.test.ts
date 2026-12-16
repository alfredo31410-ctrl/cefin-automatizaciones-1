import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { MessagingConnectionRecord } from "../src/domain/types.js";
import { FIXTURE_IDS, InMemoryAppRepository } from "./support/in-memory-repository.js";

const { lineA, lineB } = FIXTURE_IDS;
const url = (lineId: string) => `/api/v1/lines/${lineId}/messaging/connections`;
const missingLine = "10000000-0000-4000-8000-000000000099";
const originalDevice = "dev_ABz3ccqbxODCF2lYzeTwOan";
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

function row(id: string, lineId: string, externalDeviceId: string | null): MessagingConnectionRecord {
  return {
    id, lineId, externalDeviceId, connectionType: "QR", provider: "FUNNELCHAT",
    status: "ACTIVE", authorizationStatus: "UNAUTHORIZED", externalAccountId: "fixture-account",
    credentialReference: "fixture-reference", metadata: { fixture: "private" },
    createdAt: new Date(0), updatedAt: new Date(0),
  };
}

async function start(rows: MessagingConnectionRecord[] = [], enabled = false) {
  const repository = new InMemoryAppRepository();
  const getLine = vi.spyOn(repository, "getLine");
  const touchSession = vi.spyOn(repository, "touchSession");
  const listConnections = vi.fn(async (lineId: string) => rows.filter((item) => item.lineId === lineId));
  const listDevices = vi.fn(async () => []);
  const preview = vi.fn(async () => { throw new Error("Unexpected preview"); });
  const instance = await buildApp({
    repository, allowedOrigins: [], healthCheck: async () => undefined,
    passwordHasher: { hash: async (value) => `${value}-hash`, verify: async (hash, value) => hash === `${value}-hash` },
    funnelchat: {
      connections: { getLine: (id) => repository.getLine(id), listConnections },
      ...(enabled ? { previewService: { preview }, discovery: { listDevices } } : {}),
    },
  });
  app = instance;
  async function login(role: "admin" | "operator" | "viewer" = "admin") {
    const res = await instance.inject({
      method: "POST", url: "/api/v1/auth/login", payload: { email: `${role}@example.com`, password: role },
    });
    expect(res.statusCode).toBe(200);
    return { cookie: String(res.headers["set-cookie"]).split(";")[0] };
  }
  return { instance, login, getLine, listConnections, touchSession, listDevices, preview };
}

describe("public messaging connection list", () => {
  it("requires a session and global ADMIN before reading lines or connections", async () => {
    const { instance, login, getLine, listConnections } = await start();
    expect((await instance.inject(url(lineA))).statusCode).toBe(401);
    for (const role of ["operator", "viewer"] as const) {
      expect((await instance.inject({ url: url(lineA), headers: await login(role) })).statusCode).toBe(403);
    }
    expect(getLine).not.toHaveBeenCalled();
    expect(listConnections).not.toHaveBeenCalled();
  });

  it("validates UUID and distinguishes missing lines from a line without connections", async () => {
    const { instance, login, getLine, listConnections, touchSession } = await start();
    const headers = await login();
    const invalid = await instance.inject({ url: url("bad-uuid"), headers });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(getLine).not.toHaveBeenCalled();
    const missing = await instance.inject({ url: url(missingLine), headers });
    expect(missing.statusCode).toBe(404);
    expect(listConnections).not.toHaveBeenCalled();
    const empty = await instance.inject({ url: url(lineA), headers });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ data: [], capabilities: { funnelchatPreview: false } });
    expect(touchSession).not.toHaveBeenCalled();
  });

  it("lists a configured connection while preview is disabled and projects only public data", async () => {
    const { instance, login } = await start([row("a", lineA, originalDevice)]);
    const result = await instance.inject({ url: url(lineA), headers: await login() });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({
      data: [{
        id: "a", lineId: lineA, provider: "FUNNELCHAT", connectionType: "QR",
        status: "ACTIVE", authorizationStatus: "UNAUTHORIZED", externalDeviceIdMasked: "…TwOan",
      }],
      capabilities: { funnelchatPreview: false },
    });
  });

  it("scopes multiple connections by line, masks short IDs and never calls Funnelchat or touches the session", async () => {
    const { instance, login, listConnections, touchSession, listDevices, preview } = await start([
      row("a", lineA, "short"), row("b", lineA, null), row("c", lineB, originalDevice),
    ], true);
    const headers = await login();
    const first = await instance.inject({ url: url(lineA), headers });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      data: [{ id: "a", externalDeviceIdMasked: "…" }, { id: "b", externalDeviceIdMasked: null }],
      capabilities: { funnelchatPreview: true },
    });
    const second = await instance.inject({ url: url(lineB), headers });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ data: [{ id: "c", lineId: lineB }] });
    expect(listConnections.mock.calls).toEqual([[lineA], [lineB]]);
    expect(listDevices).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(touchSession).not.toHaveBeenCalled();
  });
});
