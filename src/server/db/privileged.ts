import "server-only";
import { createClient } from "@supabase/supabase-js";
import { Pool, type PoolClient } from "pg";
import { env } from "./env";

/** Auth administration and file storage. Bypasses row-level security. */
export function adminClient(timeoutMs?: number) {
  return createClient(env.supabaseUrl(), env.secretKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
    ...(timeoutMs && { global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) }) } }),
  });
}

const holder = globalThis as unknown as { opspilotPool?: Pool };

/**
 * Direct SQL. Bypasses row-level security, so every query must name its workspace.
 * Do not pass `name` to a query: named prepared statements fail behind Supabase's transaction pooler.
 */
export function pool(): Pool {
  if (!holder.opspilotPool) {
    holder.opspilotPool = new Pool({
      connectionString: env.databaseUrl(),
      max: 5,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 3_000,
      // Covers a database that accepts connections but has stopped answering.
      query_timeout: 10_000,
    });
    // An idle connection dropped by the database must not crash the server.
    holder.opspilotPool.on("error", () => {});
  }
  return holder.opspilotPool;
}

export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool().connect();
  // The pool only listens on idle clients. Without this, a connection lost here would crash the process;
  // the next query still rejects, so the caller sees the failure.
  const ignore = () => {};
  client.on("error", ignore);
  const release = (broken = false) => {
    client.off("error", ignore);
    client.release(broken);
  };
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    release();
    return result;
  } catch (error) {
    const broken = await client.query("rollback").then(
      () => false,
      () => true,
    );
    release(broken);
    throw error;
  }
}
