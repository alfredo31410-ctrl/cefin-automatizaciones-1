import { randomUUID } from "node:crypto";
import { Funnelchat } from "@funnelchat-hq/sdk";
import { buildApp } from "../src/app.js";
import { createDatabaseConnection } from "../src/db/client.js";
import { groups, lines, messagingConnections, userLines, users } from "../src/db/schema.js";
import { readPilotDelivery } from "../src/messaging/funnelchat/pilot-config.js";
import { PilotRepository } from "../src/messaging/funnelchat/pilot-repository.js";
import { PostgresAppRepository } from "../src/repositories/postgres-app-repository.js";
import { createPilotProcessor } from "../src/worker/pilot-processor.js";
const qaDeviceId = "dev_browser_fixture", qaGroupUid = "120363000000000001@g.us";
const qaMetadataDeviceId = "12345", qaRegisteredGroupId = "grp_browser_fixture";

const url = process.env.PILOT_TEST_DATABASE_URL;
if (!url || !/^cefin_e1_[a-z0-9_]+$/u.test(new URL(url).pathname.slice(1)) || new URL(url).hostname !== "127.0.0.1") {
  throw new Error("Use exclusivamente PostgreSQL temporal local cefin_e1_*");
}
const connection = createDatabaseConnection(url);
const { db } = connection;
const { rows } = await connection.pool.query<{ database: string }>("select current_database() as database");
if (rows[0]?.database !== new URL(url).pathname.slice(1)) throw new Error("Base temporal no confirmada");
const lineId = randomUUID(), connectionId = randomUUID(), userId = randomUUID();
await db.insert(lines).values({ id: lineId, name: "CEFIN", slug: "cefin" });
await db.insert(users).values({ id: userId, email: "pilot-browser@example.invalid", name: "Piloto navegador", passwordHash: "fixture-browser-only" });
await db.insert(userLines).values({ userId, lineId, role: "ADMIN" });
await db.insert(messagingConnections).values({ id: connectionId, lineId, connectionType: "QR", externalDeviceId: qaDeviceId });
await db.insert(groups).values({
  lineId, name: "Grupo interno fixture", messagingConnectionId: connectionId, providerGroupId: qaRegisteredGroupId,
  providerGroupUid: qaGroupUid, providerDeviceId: qaDeviceId,
});

const config = readPilotDelivery({
  FUNNELCHAT_PILOT_DELIVERY_ENABLED: "true",
  FUNNELCHAT_PILOT_CONNECTIONS: JSON.stringify({
    [connectionId]: { lineId, deviceId: qaDeviceId, metadataDeviceId: qaMetadataDeviceId, apiKey: "browser-fixture" },
  }),
});
let checks = 0;
const client = new Funnelchat({
  apiKey: "browser-fixture", baseUrl: "https://fixture.invalid",
  fetch: async (input, init) => {
    if (typeof input !== "string") throw new Error("Expected request URL");
    const url = new URL(input);
    const path = decodeURIComponent(url.pathname);
    if (path.endsWith("/devices/" + qaDeviceId)) return Response.json({
      id: qaDeviceId, connection: "qr", connected: 1, normalized_number: "15550000123",
      capabilities: { messages: { text: true }, groups: { send: true } },
    });
    if (path.endsWith("/metadata") && url.searchParams.get("device_id") === qaMetadataDeviceId) {
      return Response.json({ verifiedAdmin: true, admins_numbers: ["15550000123"] });
    }
    if (path.endsWith("/" + qaGroupUid)) return Response.json({ id: qaRegisteredGroupId, uid: qaGroupUid, deviceId: qaDeviceId });
    if (path.endsWith("/" + qaGroupUid + "/messages") && init?.method === "POST") {
      return Response.json({ action_id: "action_browser_stub", status: "queued" }, { status: 202 });
    }
    if (path.endsWith("/actions/action_browser_stub")) {
      const status = ++checks === 1 ? "running" : "completed";
      return Response.json({ data: {
        action_id: "action_browser_stub", type: "send_message", device_id: qaDeviceId, group: { uid: qaGroupUid },
        status, result: status === "completed" ? { message: { uid: "message_browser_stub" } } : null,
      } });
    }
    throw new Error("Unexpected stub request");
  },
});
let ticks = 0;
// Advance the fixture clock so the demonstration can use future schedules without waiting a minute.
const worker = createPilotProcessor(db, config, { info() {}, error() {} }, () => client,
  () => new Date(Date.now() + ticks * 16_000));
const app = await buildApp({
  allowedOrigins: [], healthCheck: connection.healthCheck, onClose: connection.close,
  repository: new PostgresAppRepository(db),
  passwordHasher: { hash: async (password) => password, verify: async (hash, password) => hash === password },
  pilot: { repository: new PilotRepository(db), config, client: () => client },
});
let running = false;
const timer = setInterval(() => {
  if (running) return;
  running = true;
  ticks += 1;
  void worker.runOnce(2).catch(() => { process.exitCode = 1; }).finally(() => { running = false; });
}, 1000);
app.addHook("onClose", () => { clearInterval(timer); });
await app.listen({ host: "127.0.0.1", port: 31981 });
console.log("Browser fixture ready on 31981 - all Funnelchat calls stubbed");
