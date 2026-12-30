import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { deliveryAttempts, groups } from "../src/db/schema.js";
import { PostgresWorkerRepository } from "../src/worker/postgres-worker-repository.js";
import { multiPilotFixture } from "./multi-pilot-fixture.js";

const url = process.env.MULTI_PILOT_TEST_DATABASE_URL;
it.skipIf(!url)("programa 2×2, aplica el límite por dispositivo, aísla línea y cancela pendientes tras éxito y fallo parcial", async () => {
  const start = Date.now();
  let now = start;
  const fixture = await multiPilotFixture(url!, () => new Date(now));
  const { app, stub, lineId, groupIds, otherGroupId, db, repository } = fixture;
  try {
    const login = async (email: string) => {
      const response = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email, password: fixture.password } });
      expect(response.statusCode).toBe(200);
      return String(response.headers["set-cookie"]).split(";")[0];
    };
    const operator = await login(fixture.operatorEmail);
    const outsider = await login(fixture.outsiderEmail);
    const requestId = randomUUID();
    const triggers = [60_000, 120_000].map((offset, index) => ({
      scheduledAt: new Date(start + offset).toISOString(), content: "Mensaje fixture " + index,
    }));
    const payload = { requestId, groupIds, triggers, lineId, type: "VENTA", name: "Piloto dos por dos", activate: true, deliveryMode: "REAL", pilotVersion: 2 };
    const schedule = (cookie: string, body = payload) => app.inject({
      method: "POST", url: "/api/v1/automations", headers: { cookie }, payload: body,
    });
    expect((await schedule(outsider)).statusCode).toBe(404);
    expect((await schedule(operator, { ...payload, groupIds: [groupIds[0], otherGroupId] })).statusCode).toBe(409);
    expect((await schedule(operator, { ...payload, groupIds: [groupIds[0], groupIds[0]] })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/lines/" + lineId + "/pilot/groups/" + groupIds[0] + "/confirm",
      headers: { cookie: operator }, payload: { confirmed: true } })).statusCode).toBe(403);
    await db.update(groups).set({ active: false }).where(eq(groups.id, groupIds[1]));
    expect((await schedule(operator)).statusCode).toBe(409);
    await db.update(groups).set({ active: true }).where(eq(groups.id, groupIds[1]));
    expect((await Promise.all([schedule(operator), schedule(operator)])).map((response) => response.statusCode)).toEqual([201, 201]);
    expect((await schedule(operator, { ...payload, triggers: [triggers[0], { ...triggers[1], content: "Cambio" }] })).statusCode).toBe(409);

    const read = async () => (await repository.getAutomation(requestId))!;
    expect((await read()).triggers.map((trigger) => trigger.deliveries?.length)).toEqual([2, 2]);
    now = start + 61_000;
    expect(await new PostgresWorkerRepository(db).claimDueTriggers(10, new Date(now))).toHaveLength(0);
    expect(await new PostgresWorkerRepository(db, undefined, true).claimDueTriggers(10, new Date(now))).toHaveLength(0);
    await Promise.all([fixture.worker().runOnce(10), fixture.worker().runOnce(10)]);
    expect(stub.posts).toHaveLength(1);
    expect((await read()).triggers[0].deliveries?.some(({ status }) => status === "ACCEPTED")).toBe(true);
    now += 14_999;
    await fixture.worker().runOnce(10);
    expect(stub.posts).toHaveLength(1);
    now += 1;
    await fixture.worker().runOnce(10);
    expect(stub.posts).toHaveLength(2);
    now += 15_000;
    await fixture.worker().runOnce(10);
    const first = (await read()).triggers[0];
    expect(first.status).toBe("FAILED");
    expect(first.deliveries?.map(({ status }) => status).sort()).toEqual(["COMPLETED", "FAILED"]);
    const cancel = await app.inject({ method: "POST", url: "/api/v1/automations/" + requestId + "/cancel", headers: { cookie: operator } });
    expect(cancel.statusCode).toBe(200);
    now = start + 200_000;
    await fixture.worker().runOnce(10);
    expect(stub.posts).toHaveLength(2);
    const finished = await read();
    expect(finished.status).toBe("CANCELLED");
    expect(finished.triggers[1].deliveries?.map(({ status }) => status)).toEqual(["CANCELLED", "CANCELLED"]);
    const attempts = await db.select().from(deliveryAttempts).where(and(eq(deliveryAttempts.triggerId, finished.triggers[0].id),
      eq(deliveryAttempts.provider, "FUNNELCHAT")));
    expect(new Set(attempts.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(2);
    expect(attempts.filter(({ providerJobId }) => providerJobId)).toHaveLength(2);

    const uncertaintyId = randomUUID();
    const later = start + 240_000;
    stub.submitFailures.set(3, "rate-limit");
    stub.submitFailures.set(4, "disconnect");
    expect((await schedule(operator, {
      ...payload, requestId: uncertaintyId,
      triggers: [{ scheduledAt: new Date(later).toISOString(), content: "Prueba de incertidumbre" }],
    })).statusCode).toBe(201);
    now = later + 100;
    await fixture.worker().runOnce(10);
    expect(stub.posts).toHaveLength(3);
    now += 34_999;
    await fixture.worker().runOnce(10);
    expect(stub.posts).toHaveLength(3);
    now += 1;
    await fixture.worker().runOnce(10);
    expect(stub.posts).toHaveLength(4);
    now += 400_000;
    await fixture.worker().runOnce(10);
    expect(stub.posts).toHaveLength(4);
    const uncertain = (await repository.getAutomation(uncertaintyId))!;
    expect(uncertain.status).toBe("ERROR");
    expect(uncertain.triggers[0].deliveries?.map(({ errorCode }) => errorCode).sort())
      .toEqual(["FUNNELCHAT_REQUEST_REJECTED", "FUNNELCHAT_SUBMISSION_OUTCOME_UNKNOWN"]);
  } finally { await app.close(); }
});
