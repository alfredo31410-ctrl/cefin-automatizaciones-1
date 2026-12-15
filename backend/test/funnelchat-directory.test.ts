import { APIConnectionError, APIConnectionTimeoutError, Funnelchat } from "@funnelchat-hq/sdk";
import { describe, expect, it, vi } from "vitest";
import { directoryRetryAfter, FunnelchatGroupDiscoveryService } from "../src/messaging/funnelchat/directory.js";

const device = { id: "dev_cefin", alias: "CEFIN", number: "+525500001234", connected: 1, provider: 2 };
const remote = { id: "grp_001", uid: "uid-001", name: "Grupo", deviceId: device.id };

function page(data: unknown[], current = 1, last = 1, total = data.length, perPage = 100) {
  return Response.json({ data, meta: { current_page: current, last_page: last, total, per_page: perPage } });
}

function setup(
  visibleResponse: (url: URL) => Response | Promise<Response>,
  devices = Response.json([device]),
  registeredResponse: (url: URL) => Response = () => page([]),
) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/api/v1/devices") return devices;
    if (url.pathname === "/api/v1/groups") return registeredResponse(url);
    if (/^\/api\/v1\/devices\/[^/]+\/groups$/u.test(url.pathname)) return visibleResponse(url);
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

  it("reads 100/100/62 visible rows and joins the complete workspace catalog by exact UID", async () => {
    const visible = Array.from({ length: 262 }, (_, index) => ({
      uid: `uid-${index}`, name: "Mismo nombre", device_id: index === 1 ? "dev_other" : null,
      participants: ["private-fixture"], number: "private-fixture",
    }));
    const registered = [
      { ...remote, uid: visible[0].uid, status: "active", type: "GROUP" },
      { ...remote, id: "grp_other_device", uid: visible[1].uid, deviceId: "dev_other" },
      { ...remote, id: "grp_outside", uid: "UID-2", name: visible[2].name },
    ];
    const { service, fetch } = setup((url) => {
      expect(url.pathname).toBe(`/api/v1/devices/${device.id}/groups`);
      expect(url.searchParams.get("pageSize")).toBe("100");
      const current = Number(url.searchParams.get("page"));
      return page(visible.slice((current - 1) * 100, current * 100), current, 3, visible.length);
    }, Response.json([device]), (url) => {
      expect(url.searchParams.get("perPage")).toBe("100");
      expect(url.searchParams.has("deviceId")).toBe(false);
      const current = Number(url.searchParams.get("page") ?? 1);
      return page(registered.slice((current - 1) * 2, current * 2), current, 2, registered.length, 2);
    });

    const result = await service.readGroupCatalog(device.id);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(result).toMatchObject({
      complete: true, deviceValidated: true, pageCount: 3, rawCount: 262, registeredPageCount: 2, registeredTotal: 3,
      registeredNotVisible: [{ uid: "UID-2", registeredGroupId: "grp_outside" }],
    });
    expect(result.groups).toHaveLength(262);
    expect(result.groups.slice(0, 3)).toMatchObject([
      { registrationStatus: "REGISTERED", registeredGroupId: remote.id, registeredDeviceId: device.id,
        visibleFromConnection: true, queriedDeviceId: device.id, status: "active", type: "GROUP" },
      { registrationStatus: "REGISTERED", registeredGroupId: "grp_other_device", registeredDeviceId: "dev_other",
        visibleFromConnection: true, queriedDeviceId: device.id },
      { registrationStatus: "VISIBLE_UNREGISTERED", registeredGroupId: null, registeredDeviceId: null, status: null, type: null },
    ]);
    expect(JSON.stringify(result)).not.toContain("private-fixture");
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
    [[{ ...remote, uid: null }], [], "VISIBLE_CATALOG", "FUNNELCHAT_INVALID_GROUP_UID"],
    [[remote, remote], [], "VISIBLE_CATALOG", "REMOTE_DUPLICATE_UID"],
    [[remote], [{ ...remote, uid: " uid-001 " }], "REGISTERED_CATALOG", "FUNNELCHAT_INVALID_GROUP_UID"],
    [[remote], [remote, remote], "REGISTERED_CATALOG", "REMOTE_DUPLICATE_UID"],
    [[remote], [remote, { ...remote, uid: "other" }], "REGISTERED_CATALOG", "REMOTE_DUPLICATE_ID"],
    [[remote], [{ ...remote, device_id: "dev_wrong" }], "REGISTERED_CATALOG", "FUNNELCHAT_UNVERIFIED_GROUP_DEVICE"],
    [[remote], [{ ...remote, id: null }], "REGISTERED_CATALOG", "FUNNELCHAT_INVALID_GROUP_RESPONSE"],
  ])("blocks incomplete or ambiguous identities", async (visible, registered, source, code) => {
    const { service } = setup(() => page(visible), Response.json([device]), () => page(registered));
    expect(await service.readGroupCatalog(device.id)).toMatchObject({
      complete: false, groups: [], warnings: [source, code],
    });
  });

  it("preserves nullable registration association and supports legacy numeric identifiers", async () => {
    const { service } = setup(() => page([remote]), Response.json([{ ...device, id: 7 }]),
      () => page([{ ...remote, id: 42, deviceId: null }]));
    expect(await service.readGroupCatalog("7")).toMatchObject({
      complete: true, groups: [{ queriedDeviceId: "7", registeredGroupId: "42", registeredDeviceId: null }],
    });
  });

  it("preserves identity when Funnelchat returns a blank display name", async () => {
    const { service } = setup(() => page([{ ...remote, name: "" }, { uid: "uid-002" }]),
      Response.json([device]), () => page([remote]));
    expect((await service.readGroupCatalog(device.id)).groups).toMatchObject([
      { uid: remote.uid, name: remote.name, registrationStatus: "REGISTERED" },
      { uid: "uid-002", name: null, registrationStatus: "VISIBLE_UNREGISTERED" },
    ]);
  });

  it("signals a verified empty catalog explicitly", async () => {
    expect(await setup(() => page([])).service.readGroupCatalog(device.id)).toMatchObject({
      complete: true, groups: [], warnings: ["EMPTY_REMOTE_CATALOG"],
    });
  });

  it.each([
    ["empty middle", (url: URL) => url.searchParams.get("page") === "2" ? page([], 2, 2, 2, 1) : page([remote], 1, 2, 2, 1)],
    ["repeated page", () => page([remote], 1, 2, 2, 1)],
    ["changed total", (url: URL) => url.searchParams.get("page") === "2" ? page([remote], 2, 3, 3, 1) : page([remote], 1, 2, 2, 1)],
    ["metadata missing", () => Response.json({ data: [remote] })],
  ])("fails closed on %s", async (_case, response) => {
    const { service, fetch } = setup(response);
    expect(await service.readGroupCatalog(device.id)).toMatchObject({
      complete: false, groups: [], warnings: ["VISIBLE_CATALOG", "FUNNELCHAT_INCOMPLETE_CATALOG"],
    });
    expect(fetch.mock.calls.some(([input]) => new URL(input instanceof Request ? input.url : input).pathname === "/api/v1/groups")).toBe(false);
  });

  it("discards visibility if registered pagination is incomplete", async () => {
    const { service } = setup(() => page([remote]), Response.json([device]), () => page([remote], 1, 2, 2, 1));
    expect(await service.readGroupCatalog(device.id)).toMatchObject({
      complete: false, groups: [], registeredNotVisible: [],
      warnings: ["REGISTERED_CATALOG", "FUNNELCHAT_INCOMPLETE_CATALOG"],
    });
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
    const { service, fetch } = setup((url) => url.searchParams.get("page") === "2"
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
      groups: {
        list: () => Promise.reject(new Error("unexpected call")),
        listByDevice: () => Promise.reject(new Error("unexpected call")),
      },
    });
    await expect(service.readGroupCatalog(device.id)).rejects.toMatchObject({ code });
  });
});
