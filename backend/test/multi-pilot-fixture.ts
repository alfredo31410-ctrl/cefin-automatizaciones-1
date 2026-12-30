import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { createDatabaseConnection } from "../src/db/client.js";
import { groups, lines, messagingConnections, userLines, users } from "../src/db/schema.js";
import { readPilotDelivery } from "../src/messaging/funnelchat/pilot-config.js";
import { PilotRepository } from "../src/messaging/funnelchat/pilot-repository.js";
import { PostgresAppRepository } from "../src/repositories/postgres-app-repository.js";
import { createMultiPilotProcessor } from "../src/worker/multi-pilot-processor.js";
import { createMultiPilotStub, fixtureDevice, fixtureGroups, fixtureMetadata } from "./multi-pilot-stub.js";

export async function multiPilotFixture(url: string, clock: () => Date) {
  const address = new URL(url);
  if (address.hostname !== "127.0.0.1" || address.port === "5433" ||
      !/^\/cefin_e2_[a-z0-9_]+$/u.test(address.pathname)) throw new Error("E2_DISPOSABLE_DATABASE_REQUIRED");
  const connection = createDatabaseConnection(url);
  const { db } = connection;
  const { rows } = await connection.pool.query<{ name: string }>("select current_database() as name");
  if (rows[0]?.name !== address.pathname.slice(1)) throw new Error("E2_DATABASE_IDENTITY_MISMATCH");
  const lineId = randomUUID(), otherLineId = randomUUID(), connectionId = randomUUID(), operatorId = randomUUID();
  const adminId = randomUUID(), outsiderId = randomUUID();
  const operatorEmail = "operador-e2@example.invalid", adminEmail = "admin-e2@example.invalid", outsiderEmail = "otro-e2@example.invalid";
  const password = "fixture-e2-password";
  await db.insert(lines).values([{ id: lineId, name: "CEFIN", slug: "cefin" }, { id: otherLineId, name: "Otra", slug: "otra-e2" }]);
  await db.insert(users).values([
    { id: operatorId, name: "Operador E.2", email: operatorEmail, passwordHash: password },
    { id: adminId, name: "Admin E.2", email: adminEmail, passwordHash: password },
    { id: outsiderId, name: "Admin otra línea", email: outsiderEmail, passwordHash: password },
  ]);
  await db.insert(userLines).values([{ lineId, userId: operatorId, role: "OPERATOR" },
    { lineId, userId: adminId, role: "ADMIN" }, { lineId: otherLineId, userId: outsiderId, role: "ADMIN" }]);
  await db.insert(messagingConnections).values({ id: connectionId, lineId, connectionType: "QR", externalDeviceId: fixtureDevice });
  const groupRows = await db.insert(groups).values(fixtureGroups.map((group) => ({
    lineId, name: group.name, messagingConnectionId: connectionId, providerGroupId: group.registered,
    providerGroupUid: group.uid, providerDeviceId: fixtureDevice,
  }))).returning();
  const [{ id: otherGroupId }] = await db.insert(groups).values({ lineId: otherLineId, name: "Grupo ajeno" }).returning();
  const config = readPilotDelivery({
    FUNNELCHAT_PILOT_DELIVERY_ENABLED: "true",
    FUNNELCHAT_PILOT_CONNECTIONS: JSON.stringify({ [connectionId]: { lineId, deviceId: fixtureDevice, metadataDeviceId: fixtureMetadata, apiKey: "fixture-e2" } }),
  });
  const stub = createMultiPilotStub();
  const pilot = new PilotRepository(db);
  const repository = new PostgresAppRepository(db);
  const logger = { info() {}, error() {} };
  for (const group of groupRows) {
    await pilot.confirm({ ...await pilot.resolve(lineId, group.id), metadataDeviceId: fixtureMetadata }, adminId);
  }
  const app = await buildApp({
    repository, allowedOrigins: [], healthCheck: connection.healthCheck, onClose: connection.close,
    passwordHasher: { hash: async (value) => value, verify: async (hash, candidate) => hash === candidate },
    pilot: { repository: pilot, config, client: () => stub.client },
  });
  return { app, db, repository, stub, worker: () => createMultiPilotProcessor(db, config, logger, () => stub.client, clock),
    lineId, otherLineId, connectionId, groupIds: groupRows.map((group) => group.id), otherGroupId,
    operatorEmail, adminEmail, outsiderEmail, password, config };
}
