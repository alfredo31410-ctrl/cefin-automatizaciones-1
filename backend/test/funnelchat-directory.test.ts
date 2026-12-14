import { APIConnectionError, APIConnectionTimeoutError, Funnelchat } from "@funnelchat-hq/sdk";
import { describe, expect, it, vi } from "vitest";
import { directoryRetryAfter, FunnelchatGroupDiscoveryService } from "../src/messaging/funnelchat/directory.js";

const device = { id: "dev_cefin", alias: "CEFIN", number: "+525500001234", connected: 1, provider: 2 };
const remote = { id: "grp_001", uid: "uid-001", name: "Grupo", deviceId: device.id };

function page(data: unknown[], current = 1, last = 1, total = data.length, perPage = 100) {
  return Response.json({ data, meta: { current_page: current, last_page: last, total, per_page: perPage } });
}

function setup(groupResponse: (url: URL) => Response | Promise<Response>, devices = Response.json([device])) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/api/v1/devices") return devices;
    if (url.pathname === "/api/v1/groups") return groupResponse(url);
    throw new Error("unexpected endpoint");
  });
  const client = new Funnelchat({ apiKey: "fixture-only", baseUrl: "https://directory.test", fetch });
  return { fetch, service: new FunnelchatGroupDiscoveryService(client) };
}

describe("Funnelchat public directory", () => {
  it("lists paginated devices without leaking raw fields or the full phone", async () => {
    const { service } = setup(() => page([]), page([{ ...device, hidden: "unused" }]));
    expect(await service.listDevices()).toEqual([
      { id: "dev_cefin", alias: "CEFIN", phoneLast4: "1234", connected: true, provider: "2" },
    ]);
  });

  it("walks every SDK page, keeps the filter, and normalizes string and numeric IDs", async () => {
    const { service, fetch } = setup((url) => {
      expect(url.searchParams.get("deviceId")).toBe(device.id);
      const current = Number(url.searchParams.get("page") ?? 1);
      const records = current === 1 ? [remote] : [{ id: 42, uid: "uid-042", name: "Otro", device_id: device.id }];
      return page(records, current, 2, 2, 1);
    });
    const result = await service.readGroupCatalog(device.id);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ complete: true, deviceValidated: true, pageCount: 2, rawCount: 2, normalizedCount: 2 });
    expect(result.groups.map(({ id }) => id)).toEqual(["grp_001", "42"]);
    const numeric = setup(() => page([{ ...remote, deviceId: 7 }]), Response.json([{ ...device, id: 7 }]));
    expect((await numeric.service.readGroupCatalog("7")).device.id).toBe("7");
  });

  it("deduplicates ID/UID pairs and flags independent duplicate IDs and UIDs", async () => {
    const result = await setup(() => page([
      remote, remote, { ...remote, uid: "other-uid" }, { ...remote, id: "other-id" },
    ])).service.readGroupCatalog(device.id);
    expect(result).toMatchObject({ rawCount: 4, normalizedCount: 3, duplicatesRemoved: 1 });
    expect(result.duplicateIds).toEqual(new Set([remote.id]));
    expect(result.duplicateUids).toEqual(new Set([remote.uid]));
  });

  it.each([
    [null, "FUNNELCHAT_DEVICE_ID_REQUIRED", 0],
    ["dev_wrong", "FUNNELCHAT_DEVICE_NOT_FOUND", 1],
  ])("rejects device %s before listing groups", async (selected, code, calls) => {
    const { fetch, service } = setup(() => page([]));
    await expect(service.readGroupCatalog(selected)).rejects.toMatchObject({ code });
    expect(fetch).toHaveBeenCalledTimes(calls);
  });

  it.each([
    [{ ...remote, deviceId: "dev_wrong" }, "FUNNELCHAT_DEVICE_FILTER_MISMATCH"],
    [{ ...remote, deviceId: null }, "FUNNELCHAT_UNVERIFIED_GROUP_DEVICE"],
    [{ ...remote, device_id: "dev_wrong" }, "FUNNELCHAT_UNVERIFIED_GROUP_DEVICE"],
    [{ ...remote, id: null }, "FUNNELCHAT_INVALID_GROUP_RESPONSE"],
  ])("rejects unverifiable remote identity", async (group, code) => {
    await expect(setup(() => page([group])).service.readGroupCatalog(device.id)).rejects.toMatchObject({ code });
  });

  it("signals a verified empty catalog explicitly", async () => {
    expect(await setup(() => page([])).service.readGroupCatalog(device.id)).toMatchObject({
      complete: true, groups: [], warnings: ["EMPTY_REMOTE_CATALOG"],
    });
  });

  it.each([
    ["empty middle", (url: URL) => url.searchParams.has("page") ? page([], 2, 2, 2, 1) : page([remote], 1, 2, 2, 1)],
    ["repeated page", () => page([remote], 1, 2, 2, 1)],
    ["changed total", (url: URL) => url.searchParams.has("page") ? page([remote], 2, 3, 3, 1) : page([remote], 1, 2, 2, 1)],
    ["metadata missing", () => Response.json({ data: [remote] })],
  ])("fails closed on %s", async (_case, response) => {
    await expect(setup(response).service.readGroupCatalog(device.id)).rejects.toMatchObject({ code: "FUNNELCHAT_INCOMPLETE_CATALOG" });
  });

  it.each([
    [401, "FUNNELCHAT_AUTHENTICATION_FAILED"],
    [403, "FUNNELCHAT_PERMISSION_DENIED"],
    [404, "FUNNELCHAT_REMOTE_NOT_FOUND"],
    [429, "FUNNELCHAT_DAILY_CAP_EXCEEDED"],
    [503, "FUNNELCHAT_UPSTREAM_ERROR"],
  ])("sanitizes provider %i and does not retry", async (status, code) => {
    const { service, fetch } = setup(() => Response.json(
      { message: "private-provider-data", error: "daily_cap_exceeded" },
      { status, headers: { "retry-after": "90" } },
    ));
    const result = service.readGroupCatalog(device.id);
    await expect(result).rejects.toMatchObject({ code });
    await expect(result).rejects.not.toThrow(/private-provider-data/u);
    await result.catch((error: unknown) => expect(directoryRetryAfter(error)).toBe(status === 429 ? 90 : undefined));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("drops the whole catalog if a later page is rate limited", async () => {
    const { service, fetch } = setup((url) => url.searchParams.has("page")
      ? Response.json({ error: "rate_limited" }, { status: 429 })
      : page([remote], 1, 2, 2, 1));
    await expect(service.readGroupCatalog(device.id)).rejects.toMatchObject({ code: "FUNNELCHAT_RATE_LIMITED" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    [new APIConnectionError("private details"), "FUNNELCHAT_NETWORK_ERROR"],
    [new APIConnectionTimeoutError(5), "FUNNELCHAT_TIMEOUT"],
  ])("sanitizes network/timeout errors", async (error, code) => {
    const service = new FunnelchatGroupDiscoveryService({
      devices: { list: () => Promise.reject(error) },
      groups: { list: () => Promise.reject(new Error("unexpected call")) },
    });
    await expect(service.readGroupCatalog(device.id)).rejects.toMatchObject({ code });
  });
});
