import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDatabaseConnection, type DatabaseConnection } from "../src/db/client.js";
import { automations, deliveryAttempts, eventLogs, groups, lines, messagingConnections, pilotGroupApprovals, sessions, userLines, users } from "../src/db/schema.js";
import { PostgresAppRepository } from "../src/repositories/postgres-app-repository.js";
import { PilotRepository } from "../src/messaging/funnelchat/pilot-repository.js";
import { readPilotDelivery } from "../src/messaging/funnelchat/pilot-config.js";
import { MockMessagingProvider } from "../src/messaging/mock-messaging-provider.js";
import { PostgresWorkerRepository } from "../src/worker/postgres-worker-repository.js";
import { createPilotProcessor } from "../src/worker/pilot-processor.js";
import { TriggerProcessor } from "../src/worker/trigger-processor.js";
import { qaDeviceId, qaGroupUid, qaMetadataDeviceId, qaRegisteredGroupId, stubQaSdk } from "./funnelchat-qa-sdk-stub.js";

const isolatedUrl = process.env.PILOT_TEST_DATABASE_URL;
const lineId = randomUUID();
const otherLineId = randomUUID();
const groupId = randomUUID();
const connectionId = randomUUID();
const otherGroupId = randomUUID();
const adminId = randomUUID();
const operatorId = randomUUID();
const outsiderId = randomUUID();
const requestId = randomUUID();
const email = (id: string) => id + "@example.invalid";
const config = readPilotDelivery({
  FUNNELCHAT_PILOT_DELIVERY_ENABLED: "true",
  FUNNELCHAT_PILOT_CONNECTIONS: JSON.stringify({
    [connectionId]: { lineId, deviceId: qaDeviceId, metadataDeviceId: qaMetadataDeviceId, apiKey: "fixture" },
  }),
});

describe("Pilot credentials", () => {
  it("defaults off and isolates keys by the full device and connection identity", () => {
    expect(readPilotDelivery({}).enabled).toBe(false);
    expect(config.connection(otherLineId, connectionId, qaDeviceId)).toBeUndefined();
    expect(config.connection(lineId, randomUUID(), qaDeviceId)).toBeUndefined();
    expect(config.connection(lineId, connectionId, "dev_other")).toBeUndefined();
    expect(config.connection(lineId, connectionId, qaDeviceId)?.apiKey).toBe("fixture");
  });
});

describe.skipIf(!isolatedUrl)("Piloto HTTP, PostgreSQL y SDK simulado", () => {
  let connection: DatabaseConnection;
  let app: FastifyInstance;
  let repository: PostgresAppRepository;
  let pilot: PilotRepository;
  let sdk: ReturnType<typeof stubQaSdk>;
  let admin: string, operator: string, outsider: string;
  const groupsUrl = "/api/v1/lines/" + lineId + "/pilot/groups";
  const confirm = (id: string, cookie: string) => app.inject({
    method: "POST", url: groupsUrl + "/" + id + "/confirm", headers: { cookie }, payload: { confirmed: true },
  });

  beforeAll(async () => {
    if (!isolatedUrl || !/^cefin_e1_[a-z0-9_]+$/u.test(new URL(isolatedUrl).pathname.slice(1))) {
      throw new Error("Use una base de pruebas descartable cefin_e1_*");
    }
    connection = createDatabaseConnection(isolatedUrl);
    const { db } = connection;
    repository = new PostgresAppRepository(db);
    pilot = new PilotRepository(db);
    sdk = stubQaSdk({ actions: ["running", "completed", "failed"] });
    await db.insert(lines).values([{ id: lineId, name: "CEFIN", slug: "cefin" }, { id: otherLineId, name: "Otra", slug: "otra-pilot" }]);
    await db.insert(users).values([adminId, operatorId, outsiderId].map((id) => ({ id, name: "Fixture", email: email(id), passwordHash: "fixture" })));
    await db.insert(userLines).values([
      { userId: adminId, lineId, role: "ADMIN" },
      { userId: operatorId, lineId, role: "OPERATOR" },
      { userId: outsiderId, lineId: otherLineId, role: "ADMIN" },
    ]);
    await db.insert(messagingConnections).values({ id: connectionId, lineId, connectionType: "QR", externalDeviceId: qaDeviceId });
    await db.insert(groups).values([
      { id: groupId, lineId, name: "Grupo piloto", messagingConnectionId: connectionId, providerGroupId: qaRegisteredGroupId,
        providerGroupUid: qaGroupUid, providerDeviceId: qaDeviceId },
      { id: otherGroupId, lineId: otherLineId, name: "Grupo ajeno" },
    ]);
    app = await buildApp({
      repository, allowedOrigins: [], healthCheck: connection.healthCheck,
      passwordHasher: { hash: async (password) => password, verify: async (hash, password) => hash === password },
      pilot: { repository: pilot, config, client: () => sdk.client },
    });
    const login = async (id: string) => {
      const response = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: email(id), password: "fixture" } });
      expect(response.statusCode).toBe(200);
      return String(response.headers["set-cookie"]).split(";")[0];
    };
    [admin, operator, outsider] = await Promise.all([adminId, operatorId, outsiderId].map(login));
  });

  afterAll(async () => {
    await app?.close();
    if (!connection) return;
    const { db } = connection;
    try {
      await db.delete(deliveryAttempts).where(eq(deliveryAttempts.messagingConnectionId, connectionId));
      await db.delete(eventLogs).where(eq(eventLogs.lineId, lineId));
      await db.delete(automations).where(eq(automations.lineId, lineId));
      await db.delete(pilotGroupApprovals).where(eq(pilotGroupApprovals.groupId, groupId));
      await db.delete(groups).where(eq(groups.id, groupId));
      await db.delete(groups).where(eq(groups.id, otherGroupId));
      await db.delete(messagingConnections).where(eq(messagingConnections.id, connectionId));
      for (const id of [adminId, operatorId, outsiderId]) {
        await db.delete(sessions).where(eq(sessions.userId, id));
        await db.delete(users).where(eq(users.id, id));
      }
      await db.delete(lines).where(eq(lines.id, lineId));
      await db.delete(lines).where(eq(lines.id, otherLineId));
    } finally { await connection.close(); }
  });

  it("audita confirmación, aísla roles y destinos, deduplica y cierra los disparos reales", async () => {
    const { db } = connection;
    const start = Date.now();
    const payload = {
      requestId, deliveryMode: "REAL", activate: true, lineId, name: "Prueba piloto", type: "VENTA", groupIds: [groupId],
      triggers: [60_000, 120_000].map((offset, index) => ({ content: "Texto " + index, scheduledAt: new Date(start + offset).toISOString() })),
    };
    const schedule = (cookie: string, body = payload) => app.inject({
      method: "POST", url: "/api/v1/automations", headers: { cookie }, payload: body,
    });

    expect((await confirm(groupId, outsider)).statusCode).toBe(404);
    expect((await confirm(groupId, operator)).statusCode).toBe(403);
    expect((await confirm(otherGroupId, admin)).statusCode).toBe(404);
    expect((await schedule(operator)).statusCode).toBe(409);
    await db.update(groups).set({ active: false }).where(eq(groups.id, groupId));
    expect((await confirm(groupId, admin)).statusCode).toBe(409);
    await db.update(groups).set({ active: true }).where(eq(groups.id, groupId));
    await db.update(groups).set({ providerGroupUid: qaGroupUid.replace("@g.us", "") }).where(eq(groups.id, otherGroupId));
    expect((await confirm(groupId, admin)).statusCode).toBe(409);
    await db.update(groups).set({ providerGroupUid: null }).where(eq(groups.id, otherGroupId));
    expect((await confirm(groupId, admin)).statusCode).toBe(200);
    expect((await confirm(groupId, admin)).statusCode).toBe(200);
    const events = await db.select().from(eventLogs).where(and(eq(eventLogs.lineId, lineId), eq(eventLogs.event, "PILOT_GROUP_CONFIRMED")));
    expect(events.map(({ userId }) => userId)).toEqual([adminId]);
    expect(sdk.posts()).toHaveLength(0);
    expect((await schedule(outsider)).statusCode).toBe(404);
    expect((await schedule(operator, { ...payload, groupIds: [otherGroupId] })).statusCode).toBe(409);
    expect((await schedule(operator, { ...payload, groupIds: [groupId, otherGroupId] })).statusCode).toBe(400);
    expect((await schedule(operator, { ...payload, triggers: [payload.triggers[0], payload.triggers[0]] })).statusCode).toBe(400);

    const created = await Promise.all([schedule(operator), schedule(operator)]);
    expect(created.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    expect((await schedule(operator, { ...payload, name: "Distinto" })).statusCode).toBe(409);
    const automation = (await repository.getAutomation(requestId))!;
    expect(automation.triggers).toHaveLength(2);
    expect((await app.inject({ method: "PATCH", url: "/api/v1/automations/" + requestId, headers: { cookie: operator }, payload: { name: "Cambio" } })).statusCode).toBe(409);
    expect((await app.inject({ url: "/api/v1/automations/" + requestId, headers: { cookie: outsider } })).statusCode).toBe(404);
    const duplicate = await app.inject({ method: "POST", url: "/api/v1/automations/" + requestId + "/duplicate", headers: { cookie: operator } });
    expect(duplicate.statusCode).toBe(201);
    expect(duplicate.json<unknown>()).toMatchObject({ data: { pilotTarget: null, status: "DRAFT" } });
    const logger = { info() {}, error() {} };
    const mock = new PostgresWorkerRepository(db);
    const clock = (offset: number) => () => new Date(start + offset);
    expect(await new TriggerProcessor(mock, new MockMessagingProvider(), logger, clock(61_000)).runOnce(5))
      .toMatchObject({ claimed: 0 });
    const run = (offset: number) => createPilotProcessor(db, config, logger, () => sdk.client, clock(offset)).runOnce(5);
    expect(await createPilotProcessor(db, readPilotDelivery({}), logger, () => sdk.client, clock(61_000)).runOnce(5))
      .toMatchObject({ claimed: 0 });
    const pending = await Promise.all([run(61_000), run(61_000)]);
    expect(pending.reduce((sum, result) => sum + result.pending, 0)).toBe(1);
    expect((await repository.getAutomation(requestId))?.triggers[0]).toMatchObject({ status: "PROCESSING", delivery: { status: "ACCEPTED" } });
    await run(77_000);
    expect((await repository.getAutomation(requestId))?.triggers[0].delivery?.status).toBe("PENDING");
    await run(93_000);
    expect((await repository.getAutomation(requestId))?.triggers[0].status).toBe("SENT");
    await run(121_000);
    await run(137_000);
    expect((await repository.getAutomation(requestId))).toMatchObject({
      status: "ERROR", triggers: [
        { status: "SENT", delivery: { status: "COMPLETED" } },
        { status: "FAILED", delivery: { status: "FAILED", errorCode: "FUNNELCHAT_ACTION_FAILED" } },
      ],
    });
    await run(150_000);
    expect(sdk.posts()).toHaveLength(2);
  });
});
