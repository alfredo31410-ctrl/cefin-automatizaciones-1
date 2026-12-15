import "dotenv/config";
import { createInterface } from "node:readline/promises";
import { createDatabaseConnection } from "../db/client.js";
import { PostgresMessagingRepository } from "./postgres-messaging-repository.js";
import { parseProvisionArgs, provisionConnection, ProvisioningInputError, provisioningErrorCode } from "./connection-provisioning.js";

async function main(): Promise<number> {
  const { input, apply } = parseProvisionArgs(process.argv.slice(2));
  if (apply && (!process.stdin.isTTY || !process.stderr.isTTY)) {
    throw new ProvisioningInputError("INTERACTIVE_TERMINAL_REQUIRED");
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new ProvisioningInputError("DATABASE_URL_REQUIRED");
  const connection = createDatabaseConnection(databaseUrl);
  try {
    const result = await provisionConnection(input, apply, new PostgresMessagingRepository(connection.db), async (summary) => {
      console.error(JSON.stringify(summary, null, 2));
      const prompt = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
      const abort = new AbortController();
      prompt.once("close", () => abort.abort());
      prompt.once("SIGINT", () => abort.abort());
      try {
        return await prompt.question("Escribe PROVISION para confirmar: ", { signal: abort.signal }) === "PROVISION";
      } catch {
        return false;
      } finally {
        prompt.close();
      }
    });
    console.log(JSON.stringify(result, null, 2));
    return result.result === "CONFLICT" ? 2 : 0;
  } finally {
    await connection.close();
  }
}

const mode = process.argv.slice(2).includes("--apply") ? "APPLY" : "DRY_RUN";
main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
  const code = provisioningErrorCode(error);
  console.error(JSON.stringify({ mode, result: "ERROR", code, eventCreated: false }));
  process.exitCode = code === "PROVISIONING_FAILED" ? 1 : 2;
});
