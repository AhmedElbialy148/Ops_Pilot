import "server-only";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import type { Pool, PoolClient } from "pg";
import type { Write } from "@/server/agent/store";
import { pool } from "@/server/db/privileged";

const OPTIONS = { schema: "langgraph" };

/**
 * Saves the graph's state between steps, but only through `write`. Otherwise a server that lost its lease just before
 * saving could put an older state on top of the newer one.
 */
export function checkpointer(write: Write): BaseCheckpointSaver {
  return new (class extends PostgresSaver {
    override put(...args: Parameters<PostgresSaver["put"]>) {
      return write((db) => saverOn(db).put(...args));
    }
    override putWrites(...args: Parameters<PostgresSaver["putWrites"]>) {
      return write((db) => saverOn(db).putWrites(...args));
    }
  })(pool(), undefined, OPTIONS);
}

/** A saver that works inside the open transaction of `db`, and leaves beginning and ending it to the owner. */
function saverOn(db: Pick<PoolClient, "query">): PostgresSaver {
  const query = async (text: unknown, values?: unknown[]) =>
    typeof text === "string" && /^(begin|commit|rollback)$/i.test(text) ? undefined : db.query(text as string, values);
  const client = { query, release: () => {} };
  return new PostgresSaver({ query, connect: async () => client } as unknown as Pool, undefined, OPTIONS);
}
