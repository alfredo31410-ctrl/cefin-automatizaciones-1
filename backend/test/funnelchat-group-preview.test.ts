import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { readEnvironment } from "../src/config/env.js";
import { APIError } from "@funnelchat-hq/sdk";
import { FunnelchatGroupDiscoveryService, type GroupCatalog, type RemoteGroup } from "../src/messaging/funnelchat/directory.js";
import { buildGroupSyncPreview, FunnelchatGroupSyncPreviewService, type PreviewConnection, type PreviewLocalGroup } from "../src/messaging/group-sync-preview.js";
import { InMemoryAppRepository } from "./support/in-memory-repository.js";

const connection = {
  id: "30000000-0000-4000-8000-000000000001",
  lineId: "line-a",
  externalDeviceId: "dev_cefin",
  provider: "FUNNELCHAT",
  status: "ACTIVE" as const,
};
const device = { id: "dev_cefin", alias: "CEFIN", connected: true, phoneLast4: null, provider: null };
const remote: RemoteGroup & { registeredGroupId: string; name: string } = {
  uid: "uid-1", name: "El ABC para Auxiliar - 1", visibleFromConnection: true, queriedDeviceId: device.id,
  registrationStatus: "REGISTERED", registeredGroupId: "grp_1", registeredDeviceId: device.id, status: null, type: null,
};
const unregistered: RemoteGroup = {
  ...remote, registrationStatus: "VISIBLE_UNREGISTERED", registeredGroupId: null, registeredDeviceId: null,
};

function catalog(groups: RemoteGroup[] = [remote]): GroupCatalog {
  return {
    device, complete: true, deviceValidated: true, groups, pageCount: 1, registeredPageCount: 1, rawCount: groups.length,
    registeredTotal: groups.filter(({ registrationStatus }) => registrationStatus === "REGISTERED").length,
    registeredNotVisible: [], warnings: groups.length ? [] : ["EMPTY_REMOTE_CATALOG"],
  };
}

function local(overrides: Partial<PreviewLocalGroup> = {}): PreviewLocalGroup {
  return {
    id: "local-1", lineId: connection.lineId, messagingConnectionId: connection.id, name: remote.name,
    providerGroupId: null, providerGroupUid: null, externalId: null, active: true,
    automationCount: 4, activeAutomationCount: 2, ...overrides,
  };
}

describe("group sync preview matching", () => {
  it.each([
    [{ providerGroupId: remote.registeredGroupId }, "MATCH_EXTERNAL_ID"],
    [{ providerGroupUid: remote.uid }, "MATCH_EXTERNAL_UID"],
    [{ providerGroupId: remote.registeredGroupId, providerGroupUid: remote.uid }, "MATCH_EXTERNAL_ID_AND_UID"],
  ])("matches exact identity and exposes usage without mutating inputs", (identity, reason) => {
    const group = Object.freeze(local(identity));
    const groups = Object.freeze([group]);
    const result = buildGroupSyncPreview(connection, catalog(), groups);
    expect(result).toEqual(buildGroupSyncPreview(connection, catalog(), groups));
    expect(result.safeToApply).toBe(true);
    expect(result.items).toMatchObject([{
      classification: "EXACT_MATCH", reasons: [reason], candidates: [{ automationCount: 4, activeAutomationCount: 2 }],
    }]);
  });

  it("suggests normalized names and never treats a historical row as exact", () => {
    const group = local({ messagingConnectionId: null, name: "  el abc PARA auxiliar  - 1 " });
    const result = buildGroupSyncPreview(connection, catalog(), [group]);
    expect(result.items).toMatchObject([{ classification: "POSSIBLE_MATCH", reasons: ["POSSIBLE_NORMALIZED_NAME"] }]);
    expect(result.safeToApply).toBe(false);
    const distinct = local({ ...group, name: "El ABC para Auxiliar - 2" });
    expect(buildGroupSyncPreview(connection, catalog(), [distinct]).items[0].classification).toBe("NEW");
  });

  it("does not match by name across lines or established connections", () => {
    const result = buildGroupSyncPreview(connection, catalog(), [
      local({ id: "x", lineId: "other", providerGroupId: remote.registeredGroupId }),
      local({ id: "y", messagingConnectionId: "other" }),
    ]);
    expect(result.items).toMatchObject([{ classification: "NEW", candidates: [] }]);
    expect(result.localCount).toBe(1);
  });

  it("blocks split identity, incompatible identifiers and conflicts with another connection", () => {
    const split = buildGroupSyncPreview(connection, catalog(), [
      local({ providerGroupId: remote.registeredGroupId }), local({ id: "local-2", providerGroupUid: remote.uid }),
    ]);
    expect(split.items[0].reasons).toContain("CONFLICT_ID_UID_DIFFERENT_ROWS");
    const mismatch = buildGroupSyncPreview(connection, catalog(), [
      local({ providerGroupId: remote.registeredGroupId, providerGroupUid: "different-uid" }),
    ]);
    expect(mismatch.items[0].reasons).toContain("CONFLICT_STORED_IDENTITY_MISMATCH");
    const cross = buildGroupSyncPreview(connection, catalog(), [
      local({ messagingConnectionId: "other", providerGroupUid: remote.uid }),
    ]);
    expect(cross.items[0].reasons).toContain("CONFLICT_OTHER_CONNECTION");
    expect([split, mismatch, cross].every(({ safeToApply }) => !safeToApply)).toBe(true);
  });

  it("blocks multiple historical candidates", () => {
    const possible = buildGroupSyncPreview(connection, catalog(), [
      local({ messagingConnectionId: null }), local({ id: "another", messagingConnectionId: null }),
    ]);
    expect(possible.items[0].reasons).toContain("CONFLICT_MULTIPLE_LOCAL_CANDIDATES");
  });

  it("reports registration independently and blocks visible unregistered groups", () => {
    const suggestions = buildGroupSyncPreview(connection, catalog([unregistered]), [
      local({ messagingConnectionId: null }),
    ]);
    expect(suggestions.items[0]).toMatchObject({
      classification: "POSSIBLE_MATCH", remote: { registrationStatus: "VISIBLE_UNREGISTERED" },
    });
    expect(suggestions.safeToApply).toBe(false);

    const result = buildGroupSyncPreview(connection, catalog([remote, {
      ...unregistered, uid: "uid-2",
    }]), []);
    expect(result.items).toMatchObject([
      { classification: "NEW", remote: { registrationStatus: "REGISTERED" } },
      { classification: "NEW", remote: { registrationStatus: "VISIBLE_UNREGISTERED", registeredGroupId: null } },
    ]);
    expect(result.summary).toMatchObject({
      remoteVisibleTotal: 2, registeredTotal: 1, registeredVisible: 1, visibleUnregistered: 1, registeredNotVisible: 0,
    });
    expect(result.safeToApply).toBe(false);

    const exact = buildGroupSyncPreview(connection, catalog([unregistered]), [
      local({ providerGroupUid: unregistered.uid, providerGroupId: "grp_historical" }),
    ]);
    expect(exact.items[0]).toMatchObject({ classification: "EXACT_MATCH", reasons: ["MATCH_EXTERNAL_UID"] });
    expect(exact.safeToApply).toBe(false);
  });

  it("blocks a registered-only group relevant to this connection and ignores unrelated registrations", () => {
    const outside = { ...catalog(), registeredTotal: 2, registeredNotVisible: [{ uid: "outside", registeredGroupId: "grp_outside" }] };
    const result = buildGroupSyncPreview(connection, outside, []);
    expect(result.summary).toMatchObject({ registeredNotVisible: 1, registeredNotVisibleRelevant: 0 });
    expect(result.items).toHaveLength(1);
    expect(result.safeToApply).toBe(true);

    const linked = buildGroupSyncPreview(connection, outside, [local({ providerGroupUid: "outside" })]);
    expect(linked.summary).toMatchObject({ registeredNotVisible: 1, registeredNotVisibleRelevant: 1, remoteMissing: 1 });
    expect(linked.safeToApply).toBe(false);

    const inconsistent = buildGroupSyncPreview(connection, {
      ...outside, groups: [unregistered],
    }, [local({ providerGroupUid: unregistered.uid, providerGroupId: "grp_outside" })]);
    expect(inconsistent.items[0]).toMatchObject({
      classification: "CONFLICT", reasons: ["CONFLICT_STORED_IDENTITY_MISMATCH"],
    });
  });

  it("blocks application when the catalog has warnings", () => {
    expect(buildGroupSyncPreview(connection, {
      ...catalog(), warnings: ["FUNNELCHAT_DEVICE_CONNECTION_UNCONFIRMED"],
    }, []).safeToApply).toBe(false);
  });

  it("flags an existing provider identity whose connection was removed", () => {
    const result = buildGroupSyncPreview(connection, catalog(), [
      local({ messagingConnectionId: null, providerGroupUid: remote.uid }),
    ]);
    expect(result.items[0]).toMatchObject({
      classification: "CONFLICT",
      reasons: ["CONFLICT_UNBOUND_PROVIDER_IDENTITY"],
    });
    expect(result.safeToApply).toBe(false);
  });

  it("reports missing linked groups only from a complete nonempty verified catalog", () => {
    const linked = local({ providerGroupId: "missing" });
    const result = buildGroupSyncPreview(connection, catalog(), [linked]);
    expect(result.items[1]).toMatchObject({ classification: "REMOTE_MISSING", candidates: [{ id: linked.id, active: true }] });
    expect(result.safeToApply).toBe(false);
    for (const unsafe of [catalog([]), { ...catalog(), complete: false }, { ...catalog(), deviceValidated: false }]) {
      const result = buildGroupSyncPreview(connection, unsafe, [linked]);
      expect(result.summary.remoteMissing).toBe(0);
      expect(result.safeToApply).toBe(false);
    }
  });
});

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const syncUrl = `/api/v1/messaging/connections/${connection.id}/sync-groups`;
const previewUrl = `${syncUrl}/preview`;
const devicesUrl = "/api/v1/messaging/funnelchat/devices";

function fixture(record: PreviewConnection | null = connection) {
  const getConnection = vi.fn(async () => record);
  const listPreviewGroups = vi.fn(async () => [local({ providerGroupId: remote.registeredGroupId })]);
  const readGroupCatalog = vi.fn(async () => catalog());
  const previewService = new FunnelchatGroupSyncPreviewService({ getConnection, listPreviewGroups }, { readGroupCatalog });
  return { getConnection, listPreviewGroups, readGroupCatalog, previewService };
}

async function start(funnelchat?: Parameters<typeof buildApp>[0]["funnelchat"]) {
  const repository = new InMemoryAppRepository();
  const touch = vi.spyOn(repository, "touchSession");
  const instance = await buildApp({
    repository, allowedOrigins: [], healthCheck: async () => undefined, funnelchat,
    passwordHasher: { hash: async (value) => `${value}-hash`, verify: async (hash, value) => hash === `${value}-hash` },
  });
  app = instance;
  const login = async (role: "admin" | "operator" = "admin", remoteAddress = "127.0.0.1") => {
    const response = await instance.inject({
      method: "POST", url: "/api/v1/auth/login", payload: { email: `${role}@example.com`, password: role }, remoteAddress,
    });
    expect(response.statusCode).toBe(200);
    return { cookie: String(response.headers["set-cookie"]).split(";")[0] };
  };
  return { instance, login, touch };
}

describe("Funnelchat preview HTTP", () => {
  it("defaults both flags off and permits enabling only the API read path", () => {
    const env = { DATABASE_URL: "postgresql://fixture.invalid/test" };
    expect(readEnvironment(env)).toMatchObject({ FUNNELCHAT_API_ENABLED: false, FUNNELCHAT_GROUP_SYNC_WRITE_ENABLED: false });
    expect(readEnvironment({ ...env, FUNNELCHAT_API_ENABLED: "true", FUNNELCHAT_API_KEY: "fixture" }))
      .toMatchObject({ FUNNELCHAT_API_ENABLED: true, FUNNELCHAT_GROUP_SYNC_WRITE_ENABLED: false });
  });

  it("returns explicit empty-catalog metadata and suppresses missing classifications", async () => {
    const { previewService, readGroupCatalog } = fixture();
    readGroupCatalog.mockResolvedValueOnce(catalog([]));
    const { instance, login } = await start({ previewService });
    const response = await instance.inject({ method: "POST", url: previewUrl, headers: await login() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: {
        catalog: { complete: true, warnings: ["EMPTY_REMOTE_CATALOG"] },
        remoteCount: 0, safeToApply: false, summary: { remoteMissing: 0 },
      },
    });
  });

  it("returns an incomplete catalog as unsafe without drawing conclusions from partial data", async () => {
    const { previewService, readGroupCatalog } = fixture();
    readGroupCatalog.mockResolvedValueOnce({
      ...catalog([]), complete: false, warnings: ["REGISTERED_CATALOG", "FUNNELCHAT_INCOMPLETE_CATALOG"],
    });
    const { instance, login } = await start({ previewService });
    const response = await instance.inject({ method: "POST", url: previewUrl, headers: await login() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: { catalog: { complete: false }, items: [], safeToApply: false, summary: { remoteMissing: 0 } },
    });
  });

  it("does not register either read route while disabled", async () => {
    const { instance } = await start();
    expect((await instance.inject({ method: "POST", url: previewUrl })).statusCode).toBe(404);
    expect((await instance.inject({ method: "GET", url: devicesUrl })).statusCode).toBe(404);
  });

  it("enforces auth and ADMIN, validates UUID, and reads without touching session or enabling writes", async () => {
    const { previewService, readGroupCatalog, listPreviewGroups } = fixture();
    const { instance, login, touch } = await start({ previewService, discovery: { listDevices: async () => [device] } });
    expect((await instance.inject({ method: "POST", url: previewUrl })).statusCode).toBe(401);
    const operator = await login("operator");
    expect((await instance.inject({ method: "POST", url: previewUrl, headers: operator })).statusCode).toBe(403);
    expect(readGroupCatalog).not.toHaveBeenCalled();
    const admin = await login("admin", "127.0.0.2");
    expect((await instance.inject({
      method: "POST", url: previewUrl.replace(connection.id, "bad-id"), headers: admin, remoteAddress: "127.0.0.2",
    })).statusCode).toBe(400);
    const result = await instance.inject({ method: "POST", url: previewUrl, headers: admin, remoteAddress: "127.0.0.2" });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ data: { safeToApply: true, summary: { exactMatches: 1 } } });
    expect(listPreviewGroups).toHaveBeenCalledExactlyOnceWith(connection.lineId);
    expect(readGroupCatalog).toHaveBeenCalledExactlyOnceWith(connection.externalDeviceId);
    expect((await instance.inject({ method: "GET", url: devicesUrl, headers: admin })).statusCode).toBe(200);
    expect((await instance.inject({ method: "POST", url: syncUrl, headers: admin })).statusCode).toBe(404);
    expect(touch).not.toHaveBeenCalled();
  });

  it.each([
    [null, 404, "MESSAGING_CONNECTION_NOT_FOUND"],
    [{ ...connection, provider: "MOCK" }, 409, "MESSAGING_PROVIDER_NOT_SUPPORTED"],
    [{ ...connection, status: "INACTIVE" as const }, 409, "MESSAGING_CONNECTION_INACTIVE"],
    [{ ...connection, externalDeviceId: null }, 409, "FUNNELCHAT_DEVICE_ID_REQUIRED"],
  ] as const)("rejects unusable connection records before external or local catalog reads", async (record, status, code) => {
    const { previewService, readGroupCatalog, listPreviewGroups } = fixture(record);
    const { instance, login } = await start({ previewService });
    const response = await instance.inject({ method: "POST", url: previewUrl, headers: await login() });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: { code } });
    expect(readGroupCatalog).not.toHaveBeenCalled();
    expect(listPreviewGroups).not.toHaveBeenCalled();
  });

  it("preserves safe Retry-After and rate limits preview by route", async () => {
    const { getConnection, listPreviewGroups } = fixture();
    const discovery = new FunnelchatGroupDiscoveryService({
      devices: { list: () => Promise.reject(APIError.from({
        status: 429, body: { error: "daily_cap_exceeded", message: "sensitive-upstream" },
        method: "GET", url: "https://directory.test/api/v1/devices", headers: new Headers({ "retry-after": "90" }),
      })) },
      groups: {
        list: () => Promise.reject(new Error("unexpected call")),
        listByDevice: () => Promise.reject(new Error("unexpected call")),
      },
    });
    const { instance, login } = await start({ previewService: new FunnelchatGroupSyncPreviewService({ getConnection, listPreviewGroups }, discovery) });
    const headers = await login();
    for (let i = 0; i < 3; i += 1) {
      const response = await instance.inject({ method: "POST", url: previewUrl, headers });
      expect(response.statusCode).toBe(429);
      expect(response.headers["retry-after"]).toBe("90");
      expect(response.body).not.toContain("sensitive-upstream");
      expect(response.json()).toMatchObject({ error: { code: "FUNNELCHAT_DAILY_CAP_EXCEEDED" } });
    }
    const limited = await instance.inject({ method: "POST", url: previewUrl, headers });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
    expect(getConnection).toHaveBeenCalledTimes(3);
    expect(listPreviewGroups).not.toHaveBeenCalled();
  });
});
