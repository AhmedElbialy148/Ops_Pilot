import type { Project, ProjectWithKey } from "@/server/projects/projects";
import { pool } from "@/server/db/privileged";
import { HOST, type Guest } from "../access/helpers";
import { visitorOf } from "../runs/helpers";

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://${HOST}/api/projects`, {
    method, headers: { host: HOST, origin: `https://${HOST}`, ...headers },
    ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });

/** The projects API, as this person's browser uses it. */
export function projectsOf(member: Pick<Guest, "browser">) {
  const act = <T>(work: () => Promise<T>) => visitorOf(member, work);
  const all = () => import("@/app/api/projects/route");
  const one = () => import("@/app/api/projects/[id]/route");
  const key = () => import("@/app/api/projects/[id]/key/route");
  return {
    list: () => act(async () => (await all()).GET()),
    create: (body: unknown, headers?: Record<string, string>) => act(async () => (await all()).POST(request("POST", body, headers))),
    change: (id: string, body: unknown, headers?: Record<string, string>) => act(async () => (await one()).PATCH(request("PATCH", body, headers), params(id))),
    remove: (id: string, body: unknown, headers?: Record<string, string>) => act(async () => (await one()).DELETE(request("DELETE", body, headers), params(id))),
    rotate: (id: string, headers?: Record<string, string>) => act(async () => (await key()).POST(request("POST", undefined, headers), params(id))),
    revoke: (id: string, headers?: Record<string, string>) => act(async () => (await key()).DELETE(request("DELETE", undefined, headers), params(id))),
  };
}

let count = 0;
export async function connected(member: Guest, settings: object = {}): Promise<ProjectWithKey> {
  const reply = await projectsOf(member).create({ name: `App ${++count}`, logRetentionDays: 14, ...settings });
  if (reply.status !== 201) throw new Error(`Not created: ${reply.status} ${await reply.text()}`);
  return reply.json();
}

export const readProject = async (member: Guest, id: string): Promise<Project> =>
  (await (await projectsOf(member).list()).json()).items.find((project: Project) => project.id === id);

/** What a connected app sends. A string is sent as it is. */
export async function ingest(key: string | null, body: unknown, kind: "logs" | "changes" = "logs", headers: Record<string, string> = {}): Promise<Response> {
  const { POST } = kind === "logs" ? await import("@/app/api/ingest/v1/logs/route") : await import("@/app/api/ingest/v1/changes/route");
  return POST(new Request(`https://${HOST}/api/ingest/v1/${kind}`, {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...(key !== null && { authorization: `Bearer ${key}` }), ...headers },
  }));
}

export const makeLogs = (count: number, changes: object = {}) =>
  Array.from({ length: count }, (_, n) => ({ timestamp: new Date().toISOString(), level: "error", service: "web", message: `Failed ${n}`, ...changes }));

/** Every table of the exposed schema that has the column, so that a table of a later migration is covered as well. */
export async function tablesWith(column: string): Promise<string[]> {
  const { rows } = await pool().query(
    `select c.relname as name from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attname = $1 and not a.attisdropped
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') order by 1`, [column]);
  return rows.map(({ name }) => name);
}
export const countIn = async (table: string, column: string, value: string): Promise<number> =>
  (await pool().query(`select count(*)::int as n from public."${table}" where "${column}" = $1`, [value])).rows[0].n;

/** Everything stored in a workspace. */
export async function contents(workspaceId: string): Promise<Record<string, unknown[]>> {
  const all: Record<string, unknown[]> = {};
  for (const table of await tablesWith("workspace_id")) {
    all[table] = (await pool().query(`select to_jsonb(t) as row from public."${table}" t where workspace_id = $1 order by 1`, [workspaceId])).rows.map(({ row }) => row);
  }
  return all;
}
