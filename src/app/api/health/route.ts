import type { QueryConfig } from "pg";
import { pool } from "@/server/db/privileged";
import { describe, problem } from "@/server/http/problem";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    // `query_timeout` is a node-postgres option that its type definitions leave out.
    const check: QueryConfig & { query_timeout: number } = { text: "select 1", query_timeout: 2_000 };
    await pool().query(check);
    return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "health_check_failed", error: describe(error) }));
    return problem("provider_unavailable", "The database is not reachable. Try again shortly.");
  }
}
