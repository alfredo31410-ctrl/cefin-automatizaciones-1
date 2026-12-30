import { randomUUID } from "node:crypto";
import { multiPilotFixture } from "./multi-pilot-fixture.js";

const url = process.env.MULTI_PILOT_TEST_DATABASE_URL;
if (!url) throw new Error("E2_DISPOSABLE_DATABASE_REQUIRED");
let virtual = Date.now();
const fixture = await multiPilotFixture(url, () => new Date(virtual));
// Extra controls exist only in this disposable browser fixture.
const control = randomUUID();
fixture.app.post("/fixture/" + control + "/tick", async (request) => {
  const { time } = request.body as { time: number };
  if (!Number.isSafeInteger(time) || time < virtual) throw new Error("Invalid test clock");
  virtual = time;
  await Promise.all([fixture.worker().runOnce(10), fixture.worker().runOnce(10)]);
  return { posts: fixture.stub.posts };
});
await fixture.app.listen({ host: "127.0.0.1", port: 32981 });
console.log(JSON.stringify({ browserFixture: "ready", control }));
