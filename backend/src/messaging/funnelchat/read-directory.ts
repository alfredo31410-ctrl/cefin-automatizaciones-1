import "dotenv/config";
import { AppError } from "../../domain/errors.js";
import { createFunnelchatGroupDiscovery } from "./api-client-factory.js";
import { directoryRetryAfter } from "./directory.js";

async function main() {
  const [command, deviceId, ...extra] = process.argv.slice(2);
  if (extra.length || (command === "devices" ? deviceId !== undefined : command !== "groups" || !deviceId?.trim())) {
    throw new AppError(400, "INVALID_COMMAND", "Usa devices o groups <deviceId>");
  }
  if (process.env.FUNNELCHAT_GROUP_SYNC_WRITE_ENABLED === "true") {
    throw new AppError(409, "WRITE_FLAG_ENABLED", "Deshabilita el flag de escritura antes de la prueba");
  }
  const discovery = createFunnelchatGroupDiscovery();
  if (command === "devices") {
    console.log(JSON.stringify({ devices: await discovery.listDevices() }, null, 2));
    return;
  }
  const {
    device, complete, pageCount, registeredPageCount, rawCount, registeredTotal, warnings, groups, registeredNotVisible,
  } = await discovery.readGroupCatalog(deviceId);
  const registeredVisible = groups.filter(({ registrationStatus }) => registrationStatus === "REGISTERED").length;
  console.log(JSON.stringify({
    queriedDeviceId: device.id, complete, pageCount, registeredPageCount, rawCount, registeredTotal, warnings,
    remoteVisibleTotal: groups.length,
    registeredVisible,
    visibleUnregistered: groups.length - registeredVisible,
    registeredNotVisible: registeredNotVisible.length,
  }, null, 2));
  if (!complete || warnings.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const retryAfter = directoryRetryAfter(error);
  console.error(JSON.stringify({
    code: error instanceof AppError ? error.code : "FUNNELCHAT_DIRECTORY_FAILED",
    ...(retryAfter === undefined ? {} : { retryAfter }),
  }));
  process.exitCode = 1;
});
