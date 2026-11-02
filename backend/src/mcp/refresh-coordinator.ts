import type { Pool } from "pg";
import type { McpRefreshCoordinator } from "./types.js";

export class InProcessRefreshCoordinator implements McpRefreshCoordinator {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(credentialReference: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(credentialReference) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => current);
    this.tails.set(credentialReference, tail);
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.tails.get(credentialReference) === tail) this.tails.delete(credentialReference);
    }
  }
}

export class PostgresRefreshCoordinator implements McpRefreshCoordinator {
  constructor(private readonly pool: Pool) {}

  async runExclusive<T>(credentialReference: string, task: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [credentialReference]);
        const result = await task();
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      }
    } finally {
      client.release();
    }
  }
}
