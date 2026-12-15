import { describe, expect, it, vi } from "vitest";
import type { MessagingConnectionRecord } from "../src/domain/types.js";
import {
  parseProvisionArgs, provisionConnection, provisioningErrorCode,
  type ProvisioningState, type ProvisioningStore,
} from "../src/messaging/connection-provisioning.js";

const args = ["--line", "qa-line", "--provider", "FUNNELCHAT", "--connection-type", "QR", "--external-device-id", "dev_fixture"];
const { input } = parseProvisionArgs(args);
const line = { id: "51f715da-f267-4d58-9f50-fc91a83491f0", slug: input.lineSlug, active: true };
const record: MessagingConnectionRecord = {
  ...input, id: "0ddd36bf-b069-4fbc-828a-ea15208c101c", lineId: line.id, status: "ACTIVE",
  authorizationStatus: "UNAUTHORIZED", metadata: null, credentialReference: null, createdAt: new Date(0), updatedAt: new Date(0),
};

function fixture(state: ProvisioningState = { line, connections: [] }) {
  let events = 0;
  const inspect = vi.fn(async () => state);
  const createIfAbsent = vi.fn(async (): Promise<MessagingConnectionRecord | null> => {
    state.connections.push(record);
    events += 1;
    return record;
  });
  const lock = vi.fn();
  const store: ProvisioningStore = {
    inspect,
    withProvisioningLock: async (request, run) => {
      lock(request);
      return run({ inspect, createIfAbsent });
    },
  };
  const confirm = vi.fn(async () => true);
  return { store, confirm, inspect, createIfAbsent, lock, eventCount: () => events };
}

describe("connection provisioning arguments", () => {
  it.each([0, 2, 4, 6])("rejects a required option missing at index %i", (index) => {
    expect(() => parseProvisionArgs(args.filter((_, position) => position !== index && position !== index + 1))).toThrow();
  });
  it.each([[3, "UNSUPPORTED"], [5, "qr"], [7, "--"], [7, ""], [7, "dev_a b"], [7, "1234"]] as const)(
    "rejects invalid input at index %i",
    (index, value) => expect(() => parseProvisionArgs(args.map((arg, position) => position === index ? value : arg))).toThrow(),
  );
  it("defaults to dry run and permits an explicit account and apply", () => {
    expect(parseProvisionArgs(args)).toMatchObject({ apply: false, input: { externalAccountId: null } });
    expect(parseProvisionArgs([...args, "--external-account-id", "workspace_qa", "--apply"]))
      .toMatchObject({ apply: true, input: { externalAccountId: "workspace_qa" } });
  });
  it("rejects repeated options and secret-bearing arguments without leaking input", () => {
    expect(() => parseProvisionArgs([...args, "--apply", "--apply"])).toThrow("DUPLICATE_OPTION");
    for (const option of ["--api-key", "--authorization", "--metadata", "--credential-reference"]) {
      try {
        parseProvisionArgs([...args, option, "private-fixture"]);
        expect.unreachable();
      } catch (error) {
        expect(provisioningErrorCode(error)).toBe("INVALID_ARGUMENTS");
      }
    }
    expect(provisioningErrorCode(new Error("postgres://private-fixture"))).toBe("PROVISIONING_FAILED");
  });
});

describe("connection provisioning plan", () => {
  it.each([
    [null, "LINE_NOT_FOUND"],
    [{ ...line, active: false }, "LINE_INACTIVE"],
  ] as const)("rejects an unavailable line", async (selected, reason) => {
    const f = fixture({ line: selected, connections: [] });
    expect(await provisionConnection(input, true, f.store, f.confirm)).toMatchObject({ action: "CONFLICT", reason, eventCreated: false });
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.createIfAbsent).not.toHaveBeenCalled();
  });
  it("simulates by default without acquiring a write lock or creating an event", async () => {
    const f = fixture();
    expect(await provisionConnection(input, false, f.store, f.confirm)).toMatchObject({
      result: "WOULD_CREATE", action: "CREATE", eventCreated: false, line: { id: line.id, slug: line.slug },
    });
    expect(f.inspect).toHaveBeenCalledWith(input);
    expect(f.lock).not.toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.eventCount()).toBe(0);
  });
  it("requires confirmation, creates once, and returns the same UUID on repeated apply", async () => {
    const f = fixture();
    await expect(provisionConnection(input, true, f.store, async () => false)).rejects.toThrow("PROVISION_CONFIRMATION_REQUIRED");
    expect(f.lock).not.toHaveBeenCalled();
    expect(await provisionConnection(input, true, f.store, f.confirm)).toMatchObject({
      result: "CREATED", eventCreated: true, connection: { id: record.id, authorizationStatus: "UNAUTHORIZED" },
    });
    expect(await provisionConnection(input, true, f.store, f.confirm)).toMatchObject({
      result: "EXISTS", action: "NOOP", eventCreated: false, connection: { id: record.id },
    });
    expect(f.createIfAbsent).toHaveBeenCalledExactlyOnceWith(line.id);
    expect(f.eventCount()).toBe(1);
  });
  it.each([
    [{ connectionType: "CLOUD_API" }, "INCOMPATIBLE_CONNECTION"],
    [{ externalAccountId: "different" }, "INCOMPATIBLE_CONNECTION"],
    [{ status: "INACTIVE" }, "INCOMPATIBLE_CONNECTION"],
    [{ lineId: "other-line" }, "DEVICE_ASSIGNED_TO_ANOTHER_LINE"],
  ] as const)("reports incompatible connections without changing them", async (overrides, reason) => {
    const f = fixture({ line, connections: [{ ...record, ...overrides }] });
    expect(await provisionConnection(input, true, f.store, f.confirm)).toMatchObject({
      result: "CONFLICT", reason, eventCreated: false,
    });
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.eventCount()).toBe(0);
  });
  it.each([
    [record, "EXISTS"],
    [{ ...record, connectionType: "OTHER" } as const, "CONFLICT"],
  ] as const)("classifies the winning row after ON CONFLICT", async (winner, result) => {
    const state: ProvisioningState = { line, connections: [] };
    const f = fixture(state);
    f.createIfAbsent.mockImplementationOnce(async () => {
      state.connections.push(winner);
      return null;
    });
    const output = await provisionConnection(input, true, f.store, f.confirm);
    expect(output).toMatchObject({ result, eventCreated: false });
    if (result === "EXISTS") expect(output.connection.id).toBe(record.id);
    expect(f.inspect).toHaveBeenCalledTimes(3);
    expect(f.eventCount()).toBe(0);
  });
  it("checks the plan again after confirmation and hides stored metadata and references", async () => {
    const state: ProvisioningState = { line, connections: [] };
    const f = fixture(state);
    const result = await provisionConnection(input, true, f.store, async () => {
      state.connections.push({ ...record, metadata: { key: "private-fixture" }, credentialReference: "private-fixture" });
      return true;
    });
    expect(result.result).toBe("EXISTS");
    expect(JSON.stringify(result)).not.toContain("private-fixture");
    expect(f.eventCount()).toBe(0);
  });
});
