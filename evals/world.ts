import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pool } from "@/server/db/privileged";
import { storeBatch } from "@/server/intake/intake";
import { buildBatch, type Incident } from "./incidents";

export type Place = { workspaceId: string; projectId: string };

/**
 * Workspaces that this evaluation makes. Their IDs are in `file` before they exist, so that the next start can remove
 * what an interrupted one left. Nothing else is ever removed.
 */
export function workspaces(file: string) {
  const known = (): string[] => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : []);
  const write = (ids: string[]) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(ids));
  };

  async function remove(ids: string[]): Promise<number> {
    // Nobody is ever a member of these.
    const { rowCount } = await pool().query(
      `delete from public.workspaces w where id = any ($1) and kind = 'guest'
       and not exists (select 1 from public.memberships m where m.workspace_id = w.id)`, [ids]);
    // Saved states have no reference to the workspace, so they would stay. Last, because then no run can add another one.
    for (const table of ["checkpoints", "checkpoint_blobs", "checkpoint_writes"]) {
      await pool().query(`delete from langgraph.${table} where split_part(thread_id, '/', 1) = any ($1)`, [ids.map((id) => `ws:${id}`)]);
    }
    write(known().filter((id) => !ids.includes(id)));
    return rowCount ?? 0;
  }

  return {
    remove,
    removeAll: () => remove(known()),
    /** An empty demo project, whose causes come from the fixed lists. It expires, should nobody come back to remove it. */
    async add(): Promise<Place> {
      const workspaceId = randomUUID();
      write([...known(), workspaceId]);
      const { rows: [project] } = await pool().query(
        `with workspace as (
           insert into public.workspaces (id, kind, expires_at) values ($1, 'guest', now() + interval '1 day') returning id)
         insert into public.projects (workspace_id, name, kind) select id, 'Shop', 'demo' from workspace returning id`, [workspaceId]);
      return { workspaceId, projectId: project.id };
    },
  };
}
export type Workspaces = ReturnType<typeof workspaces>;

/** Sends the logs and changes through the intake, and returns the incident that they open. */
export async function openIncident({ workspaceId, projectId }: Place, incident: Incident): Promise<string> {
  for (const { title, text } of incident.documents ?? []) {
    await pool().query(
      `with document as (
         insert into public.documents (workspace_id, title, source_name, status) values ($1, $2, 'runbook.md', 'ready') returning id, workspace_id, title)
       insert into public.passages (document_id, workspace_id, position, document_title, locator, body, embedding, embedding_model)
       -- No search compares the numbers of another model, so it is found by its words.
       select id, workspace_id, 1, title, 'Summary', $3, array_fill(1, array[3072])::extensions.vector, 'none' from document`,
      [workspaceId, title, text]);
  }
  await storeBatch(pool(), projectId, { batchId: randomUUID(), ...buildBatch(incident, new Date()) });
  const { rows: [opened] } = await pool().query(
    "select id from public.incidents where workspace_id = $1 and project_id = $2 and service = $3", [workspaceId, projectId, incident.service]);
  if (!opened) throw new Error(`${incident.id} opened no incident.`);
  return opened.id;
}

/** Stands for the data of everyone else. */
export async function addNeighbour(made: Workspaces): Promise<Place> {
  const place = await made.add();
  await openIncident(place, {
    id: "neighbour", service: "vault",
    logs: [[Array.from({ length: 12 }, (_, n) => 20 + n * 9), "error", "vault", "Vault door # does not open"]],
    changes: [[5, "vault", "config", "v-1", "New lock"]], documents: [{ title: "Vault doors", text: "How a vault door is opened." }],
  });
  return place;
}
