import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { Funnelchat } from "@funnelchat-hq/sdk";
import { readPilotDelivery } from "../src/messaging/funnelchat/pilot-config.js";
import { buildApp } from "../src/app.js";
import { createDatabaseConnection } from "../src/db/client.js";
import { automations, deliveryAttempts, eventLogs, groups, lines, messagingConnections, operationalGroupAssignments, pilotGroupApprovals, triggers, userLines, users } from "../src/db/schema.js";
import type { GroupCatalog, RemoteGroup } from "../src/messaging/funnelchat/directory.js";
import { buildOperationalCatalog, operationalName } from "../src/messaging/operational-catalog.js";
import { OperationalCatalogService } from "../src/messaging/operational-catalog-service.js";
import { PilotRepository } from "../src/messaging/funnelchat/pilot-repository.js";
import { PostgresMessagingRepository } from "../src/messaging/postgres-messaging-repository.js";
import { PostgresAppRepository } from "../src/repositories/postgres-app-repository.js";

const device = "dev_fixture_celic";
const names = ["cefin", "cressara", "doclevel", "ebia"];
const businessLines = names.map((slug) => ({ id: randomUUID(), slug, name: slug, active: true }));
const connectionId = randomUUID();
const remote = (n: number, name: string, registered = true): RemoteGroup => ({
  uid: String(120363000000001000n + BigInt(n)), name, visibleFromConnection: true, queriedDeviceId: device,
  registrationStatus: registered ? "REGISTERED" : "VISIBLE_UNREGISTERED",
  registeredGroupId: registered ? "grp_fixture_" + n : null, registeredDeviceId: registered ? device : null,
  status: null, type: null,
});
const registered = names.map((slug, index) => remote(index, "Tema - Enero 2027 - Taller - G01 - " + slug.toUpperCase()));
const secondCefin = remote(8, "Segundo tema - Curso - G02 - CEFIN");
const historical = remote(4, "Grupo anterior");
const missing = remote(5, "Sin registrar", false);
const duplicate = remote(6, "Duplicado - Curso - G02 - EBIA");
const conflict = remote(7, "Tema - Reto - G03 - EBIA");
const catalog: GroupCatalog = {
  device: { id: device, alias: "CELIC", phoneLast4: "0123", connected: true, provider: null },
  deviceValidated: true, complete: true, warnings: [], pageCount: 1, registeredPageCount: 1,
  rawCount: 10, registeredTotal: 9, registeredNotVisible: [],
  groups: [...registered, historical, missing, duplicate, { ...duplicate, uid: duplicate.uid + "@g.us" }, conflict, secondCefin],
};
const allAdmins = new Set(businessLines.map(({ id }) => id));

it("separa la línea sugerida del dispositivo y exige TIPO en el formato F.1", () => {
  expect(operationalName("Tema - G01 - DOCLEVEL")).toBeNull();
  expect(operationalName("ABC del ECG - Clase Gratis - G01 - DOCLEVEL")).toMatchObject({ campaign: "ABC del ECG", eventType: "Clase Gratis", date: null });
  expect(operationalName("ABC del ECG - Clase Gratis - 2027-01-12 - G01 - DOCLEVEL")).toMatchObject({
    campaign: "ABC del ECG", eventType: "Clase Gratis", date: "2027-01-12", lineCode: "DOCLEVEL",
  });
  expect(operationalName("ABC del ECG - 2027-01-12 - G01 - DOCLEVEL")).toBeNull();
  expect(operationalName("ABC del ECG - Clase Gratis - 2027-02-29 - G01 - DOCLEVEL")).toBeNull();
  for (const label of ["Preventa", "Venta", "Retargeting", "Calentamiento"]) {
    expect(operationalName("ABC del ECG - " + label + " - G01 - DOCLEVEL")).toBeNull();
  }
  const results = buildOperationalCatalog(connectionId, catalog, businessLines, [], allAdmins);
  expect(results.slice(0, 4).map(({ suggestedLineId }) => suggestedLineId)).toEqual(businessLines.map(({ id }) => id));
  expect(results[0].parsed).toEqual({ campaign: "Tema - Enero 2027", eventType: "Taller", date: null, groupNumber: "01", lineCode: "CEFIN" });
  expect(results[4]).toMatchObject({ status: "UNASSIGNED", suggestedLineId: null, assigned: false });
  expect(results[4].targetLineIds).toHaveLength(4);
  expect(results[5].targetLineIds).toEqual([]);
  expect(results.slice(6, 8).map(({ status }) => status)).toEqual(["CONFLICT", "CONFLICT"]);
});

const url = process.env.OPERATIONAL_TEST_DATABASE_URL;
it.skipIf(!url)("autoriza catálogo y vínculo selectivo sin cambiar envíos ni los intentos D.4/E.1/E.2", async () => {
  const localUrl = new URL(url!);
  if (localUrl.hostname !== "127.0.0.1" || localUrl.port === "5433" || !/^\/cefin_f1_[a-z0-9_]+$/u.test(localUrl.pathname)) {
    throw new Error("F1_DISPOSABLE_DATABASE_REQUIRED");
  }
  const connection = createDatabaseConnection(url!);
  const { db } = connection;
  const [cefin, cressara, doclevel, ebia] = businessLines;
  const adminId = randomUUID(), partialId = randomUUID(), foreignId = randomUUID(), operatorId = randomUUID();
  let readCount = 0;
  const directory = { readGroupCatalog: async (id: string | null) => {
    expect(id).toBe(device);
    readCount++;
    return catalog;
  } };
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const { rows: [identity] } = await connection.pool.query<{ name: string }>("select current_database() as name");
    expect(identity.name).toBe(localUrl.pathname.slice(1));
    await db.insert(lines).values(businessLines);
    const actors = [adminId, partialId, foreignId, operatorId];
    const email = (id: string) => id + "@example.invalid";
    await db.insert(users).values(actors.map((id) => ({ id, email: email(id), name: "Fixture", passwordHash: "fixture" })));
    await db.insert(userLines).values([
      ...businessLines.map(({ id }) => ({ lineId: id, userId: adminId, role: "ADMIN" as const })),
      { lineId: cefin.id, userId: partialId, role: "ADMIN" }, { lineId: ebia.id, userId: foreignId, role: "ADMIN" },
      { lineId: cefin.id, userId: operatorId, role: "OPERATOR" },
      { lineId: doclevel.id, userId: operatorId, role: "OPERATOR" },
    ]);
    await db.insert(messagingConnections).values({ id: connectionId, lineId: cefin.id, connectionType: "QR", externalDeviceId: device });
    const [old] = await db.insert(groups).values({
      lineId: cefin.id, name: "Fixture confirmado", messagingConnectionId: connectionId,
      providerGroupUid: conflict.uid, providerGroupId: conflict.registeredGroupId, providerDeviceId: device,
    }).returning();
    const target = { lineId: cefin.id, connectionId, deviceId: device, metadataDeviceId: "12345",
      groupId: old.id, groupUid: conflict.uid, registeredGroupId: conflict.registeredGroupId! };
    await db.insert(pilotGroupApprovals).values({
      lineId: cefin.id, groupId: old.id, canonicalUid: conflict.uid, target, confirmedBy: adminId,
    });
    for (const phase of ["D.4", "E.1", "E.2"]) {
      const [automation] = await db.insert(automations).values({
        lineId: cefin.id, name: phase, type: "VENTA", status: "COMPLETED",
        pilotTarget: phase === "E.1" ? target : null, multiPilot: phase === "E.2",
      }).returning();
      const [trigger] = await db.insert(triggers).values({
        automationId: automation.id, content: "Fixture", scheduledAt: new Date(), status: "SENT",
      }).returning();
      await db.insert(deliveryAttempts).values({
        triggerId: trigger.id, messagingConnectionId: connectionId, provider: "FUNNELCHAT", status: "COMPLETED",
        idempotencyKey: phase, groupId: phase === "E.2" ? old.id : null, target: phase === "E.2" ? target : null,
      });
    }
    const readHistory = async () => {
      const { rows } = await connection.pool.query<{ a: unknown; t: unknown; d: unknown }>(
        "select to_jsonb(a) as a,to_jsonb(t) as t,to_jsonb(d) as d from automations a join triggers t on t.automation_id=a.id join delivery_attempts d on d.trigger_id=t.id order by a.name",
      );
      return rows;
    };
    const before = await readHistory();
    expect(before).toHaveLength(3);

    const service = new OperationalCatalogService(db, directory, true);
    const repository = new PostgresAppRepository(db);
    const config = readPilotDelivery({ FUNNELCHAT_PILOT_CONNECTIONS: JSON.stringify({
      [connectionId]: { lineId: cefin.id, deviceId: device, metadataDeviceId: "12345", apiKey: "fixture" },
    }) });
    let renamed = false;
    const readOnlyClient = new Funnelchat({ apiKey: "fixture", baseUrl: "https://fixture.invalid", fetch: async (input, init) => {
      expect(init?.method).toBe("GET");
      if (typeof input !== "string") throw Error("Expected URL");
      const url = new URL(input);
      const last = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      if (last === device) return Response.json({ id: device, connection: "qr", connected: 1, normalized_number: "15550000123",
        capabilities: { messages: { text: true }, groups: { send: true } } });
      if (last === "metadata") return Response.json({ verifiedAdmin: true, admins_numbers: ["15550000123"] });
      const remoteGroup = catalog.groups.find(({ uid }) => uid === last);
      if (!remoteGroup) throw Error("Unexpected group");
      return Response.json({ id: remoteGroup.registeredGroupId, uid: last, deviceId: device,
        name: renamed && last === secondCefin.uid ? "Segundo tema - Curso - G02 - EBIA" : remoteGroup.name });
    } });
    app = await buildApp({
      repository, allowedOrigins: [], healthCheck: connection.healthCheck,
      passwordHasher: { hash: async (value) => value, verify: async (hash, value) => hash === value },
      funnelchat: { operationalCatalog: service },
      pilot: { repository: new PilotRepository(db), config: readPilotDelivery({}), confirmationConfig: config, client: () => readOnlyClient },
    });
    const login = async (id: string) => {
      const response = await app!.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: email(id), password: "fixture" } });
      expect(response.statusCode).toBe(200);
      return String(response.headers["set-cookie"]).split(";")[0];
    };
    const [admin, partial, foreign, operator] = await Promise.all(actors.map(login));
    for (const line of [cefin, doclevel, ebia]) {
      const list = await app.inject({ url: "/api/v1/lines/" + line.id + "/groups", headers: { cookie: operator } });
      expect(list.statusCode).toBe(line.id === ebia.id ? 404 : 200);
    }
    const path = "/api/v1/messaging/connections/" + connectionId + "/operational-catalog";
    const preview = (cookie: string, remoteAddress?: string) => app!.inject({ method: "POST", url: path + "/preview", headers: { cookie }, remoteAddress });
    expect((await preview(foreign, "127.0.0.2")).statusCode).toBe(404);
    expect((await preview(operator, "127.0.0.3")).statusCode).toBe(403);
    expect(readCount).toBe(0);
    const view = await preview(admin);
    expect(view.statusCode).toBe(200);
    expect(view.json<unknown>()).toMatchObject({ data: { complete: true, device: { alias: "CELIC" } } });
    expect((await preview(partial, "127.0.0.4")).json<{data:{lines:unknown[]}}>()).toMatchObject({
      data: { lines: [{ id: cefin.id, slug: "cefin" }] },
    });
    expect(await db.select().from(operationalGroupAssignments)).toHaveLength(0);

    const link = (group: RemoteGroup, lineId: string, cookie = admin) => app!.inject({
      method: "POST", url: path + "/link", headers: { cookie }, payload: { uid: group.uid, name: group.name, lineId, confirmed: true },
    });
    expect((await link(registered[1], cressara.id, partial)).statusCode).toBe(404);
    expect((await link(missing, cefin.id)).statusCode).toBe(409);
    expect((await link(duplicate, ebia.id)).statusCode).toBe(409);
    expect((await link(conflict, ebia.id)).statusCode).toBe(409);
    expect((await db.select().from(groups).where(eq(groups.id, old.id)))[0].lineId).toBe(cefin.id);
    expect((await db.select().from(pilotGroupApprovals).where(eq(pilotGroupApprovals.groupId, old.id)))[0].target).toEqual(target);
    const responses = await Promise.all([link(registered[2], doclevel.id), link(registered[2], doclevel.id)]);
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(responses.map((response) => response.json<{data:{result:string}}>().data.result).sort()).toEqual(["EXISTING", "LINKED"]);
    const principal = { id: adminId, email: email(adminId), name: "Fixture", lineAccess: businessLines.map(({ id }) => ({ lineId: id, role: "ADMIN" as const })) };
    await expect(new OperationalCatalogService(db, directory, false).link(principal, connectionId, {
      uid: historical.uid, name: historical.name!, lineId: cressara.id,
    })).rejects.toMatchObject({ code: "OPERATIONAL_LINK_DISABLED" });
    await expect(service.link(principal, connectionId, { uid: historical.uid, name: historical.name!, lineId: cressara.id }))
      .resolves.toMatchObject({ result: "LINKED" });
    await expect(service.link(principal, connectionId, { uid: historical.uid, name: historical.name!, lineId: ebia.id }))
      .rejects.toMatchObject({ code: "OPERATIONAL_GROUP_CONFLICT" });
    expect(await db.select().from(operationalGroupAssignments)).toHaveLength(2);
    expect(await db.select().from(eventLogs).where(eq(eventLogs.event, "OPERATIONAL_GROUP_CONFIRMED"))).toHaveLength(2);
    expect(await db.select().from(pilotGroupApprovals)).toHaveLength(1);
    const [mapped] = await db.select().from(groups).where(eq(groups.providerGroupUid, registered[2].uid));
    expect(mapped).toMatchObject({ lineId: doclevel.id, messagingConnectionId: connectionId, active: true });
    const operatorGroups = await app.inject({ url: "/api/v1/lines/" + doclevel.id + "/groups", headers: { cookie: operator } });
    expect(operatorGroups.json<{data:{id:string}[]}>().data.map(({ id }) => id)).toContain(mapped.id);
    await expect(new PilotRepository(db).approved(doclevel.id, mapped.id)).rejects.toMatchObject({ code: "PILOT_GROUP_NOT_CONFIRMED" });
    const messaging = new PostgresMessagingRepository(db);
    const physical = await messaging.getConnection(connectionId);
    if (!physical) throw new Error("Fixture connection missing");
    await expect(messaging.syncFunnelchatGroups(physical, [], new Date()))
      .rejects.toMatchObject({ code: "FUNNELCHAT_SYNC_OWNERSHIP_PROTECTED" });
    const batch = [registered[0], secondCefin].map(({ uid, name }) => ({ uid, name, lineId: cefin.id }));
    const bulk = (items: unknown[]) => app!.inject({ method: "POST", url: path + "/link-selected", headers: { cookie: admin },
      payload: { groups: items, confirmed: true } });
    expect((await bulk([...batch, { ...batch[0], uid: missing.uid, name: missing.name }])).statusCode).toBe(409);
    expect(await db.select().from(operationalGroupAssignments)).toHaveLength(2);
    const linked = await bulk(batch);
    expect(linked.statusCode).toBe(200);
    const ids = linked.json<{ data: { groupId: string }[] }>().data.map(({ groupId }) => groupId);
    expect((await bulk(batch)).json<{ data: { result: string }[] }>().data.map(({ result }) => result)).toEqual(["EXISTING", "EXISTING"]);
    expect(await db.select().from(pilotGroupApprovals)).toHaveLength(1);
    const confirm = (cookie: string) => app!.inject({ method: "POST", url: "/api/v1/lines/" + cefin.id + "/pilot/groups/confirm-selected",
      headers: { cookie }, payload: { groupIds: ids, confirmed: true } });
    expect((await confirm(operator)).statusCode).toBe(403);
    renamed = true;
    const partialApproval = await confirm(admin);
    expect(partialApproval.json<{ data: { ok: boolean; code?: string }[] }>().data.map(({ ok, code }) => [ok, code]))
      .toEqual([[true, undefined], [false, "PILOT_GROUP_OWNERSHIP_CONFLICT"]]);
    renamed = false;
    expect((await confirm(admin)).json<{ data: { ok: boolean }[] }>().data.map(({ ok }) => ok)).toEqual([true, true]);
    const eligible = await app.inject({ url: "/api/v1/lines/" + cefin.id + "/pilot/groups", headers: { cookie: operator } });
    const result = eligible.json<{ deliveryEnabled: boolean; data: { id: string; confirmed: boolean; ready: boolean }[] }>();
    expect(result.deliveryEnabled).toBe(false);
    expect(result.data.filter(({ id }) => ids.includes(id)).map(({ confirmed, ready }) => [confirmed, ready])).toEqual([[true, false], [true, false]]);
    const schedule = await app.inject({ method: "POST", url: "/api/v1/automations", headers: { cookie: operator }, payload: {
      name: "Programación V1", lineId: cefin.id, type: "VENTA", groupIds: ids, activate: true, deliveryMode: "REAL",
      pilotVersion: 2, requestId: randomUUID(), triggers: [{ content: "Texto simulado", scheduledAt: new Date(Date.now() + 60000).toISOString() }],
    } });
    expect(schedule.statusCode).toBe(409);
    const draft = await app.inject({ method: "POST", url: "/api/v1/automations", headers: { cookie: operator }, payload: {
      name: "Programación simulada V1", lineId: cefin.id, type: "VENTA", groupIds: ids, activate: false,
      triggers: [1, 2].map((index) => ({ content: "Texto simulado " + index, scheduledAt: new Date(Date.now() + index * 60000).toISOString() })),
    } });
    expect(draft.statusCode).toBe(201);
    expect(draft.json<unknown>()).toMatchObject({ data: { status: "DRAFT", groupIds: ids, multiPilot: false } });
    expect(await readHistory()).toEqual(before);

  } finally {
    await app?.close();
    await connection.close();
  }
});
